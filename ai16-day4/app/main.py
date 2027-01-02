import base64
import json
import logging
import secrets
from contextlib import aclosing
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StrictBool, field_validator

from . import llm
from .config import MODELS, PROMPT_VERSION, Settings, load_settings

HERE = Path(__file__).resolve().parent
LOOPBACK = {"127.0.0.1", "::1", "localhost"}
PROXY_HEADERS = ("forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via")
MAX_TOTAL_CHARS = 200_000
MIN_PASSWORD = 16
log = logging.getLogger("chatbot")


class Message(BaseModel):
    role: Literal["user", "assistant"]  # system은 서버만 추가한다
    content: str = Field(min_length=1, max_length=50_000)


class ModelChoice(BaseModel):
    model: str

    @field_validator("model")
    @classmethod
    def allowed(cls, value):
        if value not in MODELS:
            raise ValueError("unknown model")
        return value


class ChatIn(ModelChoice):
    messages: list[Message] = Field(min_length=1, max_length=200)
    stream: bool = True
    search: StrictBool = False  # 사용자가 켠 요청에만 웹 검색 도구를 붙인다

    @field_validator("messages")
    @classmethod
    def check(cls, value):
        if value[-1].role != "user" or not value[-1].content.strip():
            raise ValueError("last message must be a question")
        if sum(len(m.content) for m in value) > MAX_TOTAL_CHARS:
            raise ValueError("conversation too long")
        return value


class CompareIn(ModelChoice):
    question: str = Field(min_length=1, max_length=20_000, pattern=r"\S")


def is_local(request: Request, settings: Settings) -> bool:
    """명시적 로컬 실행 + 이 컴퓨터에서 직접 온 요청일 때만 참."""
    try:
        host = urlsplit(f"//{request.headers.get('host', '')}").hostname
    except ValueError:
        return False
    return (
        settings.local
        and request.client is not None
        and request.client.host in LOOPBACK
        and host in LOOPBACK
        and not any(h in request.headers for h in PROXY_HEADERS)
    )


def password_ok(request: Request, password: str) -> bool:
    """HTTP Basic 인증. 사용자 이름은 무엇이든 되고 비밀번호만 확인한다."""
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "basic":
        return False
    try:
        given = base64.b64decode(token, validate=True).partition(b":")[2]
    except ValueError:
        return False
    return secrets.compare_digest(given, password.encode())


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    generate = llm.openrouter if settings.live else llm.mock
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def local_only(request: Request):
        if not is_local(request, settings):
            raise HTTPException(404, "Not Found")

    def same_origin(request: Request):
        origin = request.headers.get("origin")
        if origin and urlsplit(origin).netloc != request.headers.get("host"):
            raise HTTPException(403, "허용되지 않은 요청입니다.")

    def with_system(messages: list[dict]) -> list[dict]:
        return [{"role": "system", "content": settings.system_prompt}, *messages]

    async def complete(model: str, messages: list[dict], search: bool = False):
        try:
            parts = [p async for p in generate(model, with_system(messages), False, search)]
        except llm.LLMError as exc:
            return JSONResponse({"error": str(exc)}, 502)
        return {
            "text": "".join(p for p in parts if isinstance(p, str)),
            "search": next((p for p in parts if isinstance(p, dict)), None),
        }

    @app.middleware("http")
    async def protect(request: Request, call_next):
        # 본문 검증보다 먼저 막아, 배포 환경에서는 경로의 존재도 드러나지 않게 한다.
        path = request.url.path
        if (path == "/local" or path.startswith(("/local/", "/api/local/"))) and not is_local(request, settings):
            response = JSONResponse({"detail": "Not Found"}, 404)
        elif settings.live and not is_local(request, settings) and len(settings.password) < MIN_PASSWORD:
            # 비용이 드는 모드를 비밀번호 없이 공개하지 않는다.
            response = JSONResponse({"error": "서버에 접속 비밀번호가 설정되지 않았습니다."}, 503)
        elif settings.live and not is_local(request, settings) and not password_ok(request, settings.password):
            response = JSONResponse({"error": "접속 비밀번호가 필요합니다."}, 401)
            response.headers["WWW-Authenticate"] = 'Basic realm="Prompt Maker", charset="UTF-8"'
        else:
            response = await call_next(request)
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cache-Control"] = "no-cache"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"error": "입력이 비었거나 너무 깁니다. 대화가 길면 새 대화를 시작해 주세요."}, 422)

    @app.get("/")
    async def chat_page():
        return FileResponse(HERE / "static" / "index.html")

    @app.get("/api/config")
    async def config(request: Request):
        return {
            "models": MODELS, "mock": not settings.live,
            "prompt_version": PROMPT_VERSION, "compare": is_local(request, settings),
        }

    @app.post("/api/chat", dependencies=[Depends(same_origin)])
    async def chat(data: ChatIn):
        messages = [m.model_dump() for m in data.messages]
        if not data.stream:
            return await complete(data.model, messages, data.search)

        async def events():
            def event(**payload):
                return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
            try:
                async with aclosing(generate(data.model, with_system(messages), True, data.search)) as chunks:
                    async for part in chunks:
                        if isinstance(part, str):
                            yield event(type="delta", text=part)
                        else:
                            yield event(type="search", search=part)
                yield event(type="done")
            except llm.LLMError as exc:
                yield event(type="error", message=str(exc))
            except Exception as exc:
                log.error("stream failed type=%s", type(exc).__name__)
                yield event(type="error", message="서버에서 오류가 발생했습니다.")

        return StreamingResponse(events(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    @app.get("/local/compare", dependencies=[Depends(local_only)])
    async def compare_page():
        return FileResponse(HERE / "local_pages" / "compare.html")

    @app.get("/local/compare.js", dependencies=[Depends(local_only)])
    async def compare_script():
        return FileResponse(HERE / "local_pages" / "compare.js", media_type="text/javascript")

    @app.post("/api/local/compare", dependencies=[Depends(local_only), Depends(same_origin)])
    async def compare(data: CompareIn):
        # 질문 하나와 모델 하나만 받으므로 매번 이전 기록이 없는 새 대화다.
        return await complete(data.model, [{"role": "user", "content": data.question}])

    app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")
    return app


app = create_app()
