import json
import logging
from contextlib import aclosing
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from . import llm
from .config import MODELS, PROMPT_VERSION, Settings, build_prompt, load_settings

HERE = Path(__file__).resolve().parent
LOOPBACK = {"127.0.0.1", "::1", "localhost"}
PROXY_HEADERS = ("forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via")
MAX_TOTAL_CHARS = 200_000
log = logging.getLogger("chatbot")


class Message(BaseModel):
    role: Literal["user", "assistant"]  # system은 서버만 추가한다
    content: str = Field(min_length=1, max_length=50_000)


class ChatIn(BaseModel):
    """모델과 웹 검색은 서버가 정하고 항상 스트리밍한다. 다른 값을 보내도 무시한다."""
    messages: list[Message] = Field(min_length=1, max_length=200)

    @field_validator("messages")
    @classmethod
    def check(cls, value):
        if value[-1].role != "user" or not value[-1].content.strip():
            raise ValueError("last message must be a question")
        if sum(len(m.content) for m in value) > MAX_TOTAL_CHARS:
            raise ValueError("conversation too long")
        return value


class CompareIn(BaseModel):
    model: str
    version: Literal["v1", "v2", "v3"] = PROMPT_VERSION
    question: str = Field(min_length=1, max_length=20_000, pattern=r"\S")

    @field_validator("model")
    @classmethod
    def allowed(cls, value):
        if value not in MODELS:
            raise ValueError("unknown model")
        return value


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

    async def complete(model: str, messages: list[dict], system: str):
        try:
            parts = [p async for p in generate(model, [{"role": "system", "content": system}, *messages], False)]
        except llm.LLMError as exc:
            return JSONResponse({"error": str(exc)}, 502)
        return {"text": "".join(parts)}

    @app.middleware("http")
    async def protect(request: Request, call_next):
        # 본문 검증보다 먼저 막아, 배포 환경에서는 경로의 존재도 드러나지 않게 한다.
        path = request.url.path
        if (path == "/local" or path.startswith(("/local/", "/api/local/"))) and not is_local(request, settings):
            response = JSONResponse({"detail": "Not Found"}, 404)
        else:
            response = await call_next(request)
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        # 글꼴은 파일이 여러 개이고 바뀌지 않으므로 매번 확인하지 않게 한다.
        font = path.endswith(".woff2") and response.status_code in (200, 206, 304)
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable" if font else "no-cache"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"error": "입력이 비었거나 너무 길어요. 대화가 길다면 새 대화를 시작해 주세요."}, 422)

    @app.get("/")
    async def chat_page():
        return FileResponse(HERE / "static" / "index.html")

    @app.get("/api/config")
    async def config(request: Request):
        local = is_local(request, settings)
        return {"mock": not settings.live, "compare": local} | (
            {"models": MODELS, "prompt_version": PROMPT_VERSION} if local else {})

    @app.post("/api/chat", dependencies=[Depends(same_origin)])
    async def chat(data: ChatIn):
        messages = [m.model_dump() for m in data.messages]

        async def events():
            def event(**payload):
                return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
            try:
                async with aclosing(generate(settings.chat_model, with_system(messages), True, True)) as chunks:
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
                yield event(type="error", message="서버에 문제가 생겼어요. 잠시 뒤 다시 보내 주세요.")

        return StreamingResponse(events(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    @app.get("/local/compare", dependencies=[Depends(local_only)])
    async def compare_page():
        return FileResponse(HERE / "local_pages" / "compare.html")

    @app.get("/local/{name}.js", dependencies=[Depends(local_only)])
    async def local_script(name: Literal["compare", "eval"]):
        return FileResponse(HERE / "local_pages" / f"{name}.js", media_type="text/javascript")

    @app.post("/api/local/compare", dependencies=[Depends(local_only), Depends(same_origin)])
    async def compare(data: CompareIn):
        # 질문 하나와 모델 하나만 받으므로 매번 이전 기록이 없는 새 대화다.
        system = build_prompt(settings.prompts_dir, data.version)
        if not system:
            raise HTTPException(409, f"{data.version} 프롬프트가 저장되어 있지 않습니다.")
        return await complete(data.model, [{"role": "user", "content": data.question}], system)

    if settings.local:  # 배포 환경에서는 평가 코드를 불러오지도, 경로를 만들지도 않는다
        from .evals import eval_router
        app.include_router(eval_router(settings, generate), dependencies=[Depends(local_only), Depends(same_origin)])

    app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")
    return app


app = create_app()
