"""OpenRouter 다중 LLM 챗봇 백엔드.

대화 기록은 브라우저(localStorage)에만 있고, 서버는 요청마다 전체 대화를 받아
OpenRouter로 중계한다. API 키는 서버 밖으로 나가지 않는다.
"""

import json
import logging
import mimetypes
import os
import time
from pathlib import Path
from typing import Annotated, Any, AsyncIterator, Literal

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# ── 설정 ────────────────────────────────────────────────────────────────

# 사용할 모델. OpenRouter 모델 ID를 추가하면 이름과 지원 옵션은 자동으로 조회된다.
MODEL_IDS = [
    "deepseek/deepseek-v4.1-flash-1214",
    "mistralai/mistral-5-flash",
]

# 로그인 없는 공개 앱이므로 요청 한 건이 쓸 수 있는 비용에 상한을 둔다.
MAX_OUTPUT_TOKENS = 8192
MAX_MESSAGES = 200
MAX_USER_CHARS = 20_000
MAX_TOTAL_CHARS = 60_000

OPENROUTER_URL = "https://openrouter.ai/api/v1"
TIMEOUT = httpx.Timeout(240, connect=10)
CATALOG_TTL = 3600
CATALOG_RETRY = 60

# 모델 정보를 조회하지 못했을 때 쓰는 값(2026-12-30 OpenRouter 기준).
FALLBACK_CATALOG: dict[str, dict[str, Any]] = {
    "deepseek/deepseek-v4.1-flash-1214": {
        "name": "DeepSeek: DeepSeek V4.1 Flash 1214",
        "supported_parameters": ["temperature", "top_k", "top_p", "max_tokens", "reasoning"],
        "top_provider": {"max_completion_tokens": 393216},
        "reasoning": {"mandatory": False},
    },
    "mistralai/mistral-5-flash": {
        "name": "Mistral: Mistral 5 Flash",
        "supported_parameters": ["top_p", "max_tokens", "reasoning"],
        "top_provider": {"max_completion_tokens": 262144},
        "reasoning": {"mandatory": True, "supported_efforts": ["max", "high", "low"]},
    },
}

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")  # 이미 설정된 환경 변수(Vercel)가 우선한다.
mimetypes.add_type("text/javascript", ".js")  # Windows 레지스트리 값에 좌우되지 않게 한다.

logger = logging.getLogger("uvicorn.error")
app = FastAPI(title="다중 LLM 챗봇", docs_url=None, redoc_url=None, openapi_url=None)


# ── 모델 목록 ───────────────────────────────────────────────────────────

_catalog: dict[str, dict[str, Any]] = {}
_catalog_expires = 0.0


async def get_catalog() -> dict[str, dict[str, Any]]:
    """MODEL_IDS의 이름과 지원 옵션. 공개 API라 키를 보내지 않는다."""
    global _catalog, _catalog_expires
    if _catalog and time.monotonic() < _catalog_expires:
        return _catalog

    found: dict[str, dict[str, Any]] = {}
    ttl = CATALOG_TTL
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.get(f"{OPENROUTER_URL}/models")
            response.raise_for_status()
            found = {m["id"]: m for m in response.json()["data"] if m["id"] in MODEL_IDS}
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        logger.warning("모델 정보 조회 실패: %s", type(exc).__name__)
        ttl = CATALOG_RETRY

    previous = _catalog
    _catalog = {
        model_id: found.get(model_id)
        or previous.get(model_id)
        or describe_fallback(model_id)
        for model_id in MODEL_IDS
    }
    _catalog_expires = time.monotonic() + ttl
    return _catalog


def describe_fallback(model_id: str) -> dict[str, Any]:
    return FALLBACK_CATALOG.get(model_id, {"name": model_id, "supported_parameters": []})


def max_tokens_param(model: dict[str, Any]) -> str | None:
    supported = model.get("supported_parameters") or []
    return next((p for p in ("max_tokens", "max_completion_tokens") if p in supported), None)


def output_limit(model: dict[str, Any]) -> int:
    limit = (model.get("top_provider") or {}).get("max_completion_tokens")
    return min(limit or MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS)


@app.get("/api/models")
async def list_models() -> dict[str, Any]:
    models = []
    for model_id, model in (await get_catalog()).items():
        supported = model.get("supported_parameters") or []
        models.append(
            {
                "id": model_id,
                "name": model.get("name") or model_id,
                "supports": {
                    "temperature": "temperature" in supported,
                    "top_k": "top_k" in supported,
                    "top_p": "top_p" in supported,
                    "max_tokens": max_tokens_param(model) is not None,
                },
                "max_output_tokens": output_limit(model),
            }
        )
    return {"models": models}


# ── 채팅 ────────────────────────────────────────────────────────────────


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: Annotated[str, Field(min_length=1, max_length=MAX_TOTAL_CHARS)]


class ChatRequest(BaseModel):
    model: str
    messages: Annotated[list[Message], Field(min_length=1)]
    stream: bool = True
    temperature: Annotated[float, Field(ge=0, le=2)] | None = None
    top_p: Annotated[float, Field(ge=0, le=1)] | None = None
    top_k: Annotated[int, Field(ge=0, le=1000)] | None = None
    max_tokens: Annotated[int, Field(ge=1)] | None = None


def check_limits(messages: list[Message]) -> None:
    if messages[-1].role != "user":
        raise HTTPException(400, "마지막 메시지는 사용자 메시지여야 합니다.")
    if any(m.role == "user" and len(m.content) > MAX_USER_CHARS for m in messages):
        raise HTTPException(400, f"메시지는 {MAX_USER_CHARS:,}자까지 보낼 수 있습니다.")
    if len(messages) > MAX_MESSAGES or sum(len(m.content) for m in messages) > MAX_TOTAL_CHARS:
        raise HTTPException(400, "대화가 너무 길어졌습니다. 새 대화를 시작해 주세요.")


def build_payload(request: ChatRequest, model: dict[str, Any]) -> dict[str, Any]:
    supported = model.get("supported_parameters") or []
    payload: dict[str, Any] = {
        "model": request.model,
        "messages": [m.model_dump() for m in request.messages],
        "stream": request.stream,
        # 보낸 옵션을 지원하지 않는 제공자가 그 값을 조용히 무시하는 일을 막는다.
        "provider": {"require_parameters": True},
    }
    if request.temperature is not None and "temperature" in supported:
        payload["temperature"] = request.temperature
    if request.top_p is not None and "top_p" in supported:
        payload["top_p"] = request.top_p
    # 0은 "제한 없음"이다. 보내지 않아야 Top-K 미지원 제공자도 후보에 남는다.
    if request.top_k and "top_k" in supported:
        payload["top_k"] = request.top_k
    if limit_param := max_tokens_param(model):
        limit = output_limit(model)
        payload[limit_param] = min(request.max_tokens or limit, limit)
    # 추론 토큰도 최대 출력 토큰을 소모해 답변이 비거나 잘릴 수 있으므로, 끌 수 있으면 끄고 아니면 낮춘다.
    reasoning = model.get("reasoning") or {}
    if "reasoning" in supported:
        if not reasoning.get("mandatory", True):
            payload["reasoning"] = {"enabled": False}
        elif "low" in (reasoning.get("supported_efforts") or []):
            payload["reasoning"] = {"effort": "low"}
    return payload


def describe_error(status: Any, message: Any = "") -> tuple[int, str]:
    """OpenRouter 오류를 (응답 상태 코드, 사용자용 문구)로 바꾼다. 원문은 로그에만 남긴다."""
    logger.warning("OpenRouter 오류 %s: %s", status, str(message)[:300])
    if status == 401:
        return 502, "서버의 OpenRouter API 키가 올바르지 않습니다."
    if status == 402 or (status == 403 and "limit" in str(message).lower()):
        return 402, "OpenRouter 사용 한도를 모두 썼습니다."
    if status == 403:
        return 502, "OpenRouter가 요청을 거부했습니다."
    if status == 404:
        return 502, "지금 설정으로 이 모델을 제공하는 곳이 없습니다. 옵션이나 모델을 바꿔 보세요."
    if status == 429:
        return 429, "요청이 많습니다. 잠시 후 다시 시도해 주세요."
    if status == 400:
        return 502, "모델이 요청을 처리하지 못했습니다. 옵션 값을 확인해 주세요."
    return 502, "모델 응답을 받지 못했습니다. 잠시 후 다시 시도해 주세요."


def error_from(data: Any) -> dict[str, Any] | None:
    """상태 코드가 200이어도 본문이나 choice에 오류가 담길 수 있다."""
    if not isinstance(data, dict):
        return {"message": "unexpected body"}
    choice = (data.get("choices") or [{}])[0]
    error = data.get("error") or choice.get("error")
    if not error and choice.get("finish_reason") == "error":
        error = {"message": "finish_reason=error"}
    if error and not isinstance(error, dict):
        error = {"message": str(error)}
    return error or None


def parse_json(body: bytes) -> Any:
    try:
        return json.loads(body)
    except ValueError:
        return None


def sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


async def iter_lines(response: httpx.Response) -> AsyncIterator[bytes]:
    # httpx의 aiter_lines는 U+2028 같은 문자에서도 줄을 나눠 JSON을 깨뜨리므로 쓰지 않는다.
    buffer = b""
    async for chunk in response.aiter_bytes():
        buffer += chunk
        *lines, buffer = buffer.split(b"\n")
        for line in lines:
            yield line.strip()
    if buffer.strip():
        yield buffer.strip()


async def relay(client: httpx.AsyncClient, response: httpx.Response) -> AsyncIterator[str]:
    """OpenRouter SSE를 delta / thinking / done / error 이벤트로 줄여서 전달한다."""
    finish_reason = None
    thinking = False
    try:
        async for line in iter_lines(response):
            if line.startswith(b":"):
                yield ": keep-alive\n\n"
                continue
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                finish_reason = finish_reason or "stop"
                break
            chunk = parse_json(data)
            if error := error_from(chunk):
                yield sse({"type": "error", "message": describe_error(error.get("code"), error.get("message"))[1]})
                return
            choice = (chunk.get("choices") or [{}])[0]
            delta = choice.get("delta") or {}
            if delta.get("content"):
                yield sse({"type": "delta", "text": delta["content"]})
            elif delta.get("reasoning") and not thinking:
                thinking = True
                yield sse({"type": "thinking"})
            finish_reason = choice.get("finish_reason") or finish_reason
        if finish_reason:
            yield sse({"type": "done", "finish_reason": finish_reason})
        else:
            yield sse({"type": "error", "message": "응답이 중간에 끊겼습니다."})
    except httpx.HTTPError as exc:
        logger.warning("스트림 중단: %s", type(exc).__name__)
        yield sse({"type": "error", "message": "응답이 중간에 끊겼습니다."})
    finally:
        # 브라우저가 중지하면 여기서 연결을 닫아 생성과 과금을 멈추게 한다.
        await response.aclose()
        await client.aclose()


@app.post("/api/chat")
async def chat(request: ChatRequest) -> Any:
    if request.model not in MODEL_IDS:
        raise HTTPException(400, "사용할 수 없는 모델입니다.")
    check_limits(request.messages)

    api_key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        raise HTTPException(503, "서버에 OPENROUTER_API_KEY가 설정되지 않았습니다.")

    payload = build_payload(request, (await get_catalog())[request.model])
    client = httpx.AsyncClient(timeout=TIMEOUT)
    handed_over = False
    try:
        response = await client.send(
            client.build_request(
                "POST",
                f"{OPENROUTER_URL}/chat/completions",
                headers={"Authorization": f"Bearer {api_key}"},
                json=payload,
            ),
            stream=True,
        )
        if response.status_code == 200 and request.stream:
            handed_over = True
            return StreamingResponse(
                relay(client, response),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
            )

        data = parse_json(await response.aread())
        error = error_from(data)
        if response.status_code != 200 or error:
            error = error or {}
            status = response.status_code if response.status_code != 200 else error.get("code")
            raise HTTPException(*describe_error(status, error.get("message")))
        choice = (data.get("choices") or [{}])[0]
        return {
            "content": (choice.get("message") or {}).get("content") or "",
            "finish_reason": choice.get("finish_reason"),
        }
    except httpx.TimeoutException:
        raise HTTPException(504, "모델 응답이 너무 오래 걸립니다. 다시 시도해 주세요.") from None
    except (httpx.HTTPError, httpx.InvalidURL, UnicodeError, ValueError) as exc:
        logger.warning("OpenRouter 연결 실패: %s", type(exc).__name__)
        raise HTTPException(502, "OpenRouter에 연결하지 못했습니다.") from None
    finally:
        if not handed_over:
            await client.aclose()


# ── 화면 ────────────────────────────────────────────────────────────────


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(
        BASE_DIR / "static" / "index.html",
        headers={
            # 모델이 만든 Markdown을 표시하므로 외부 스크립트와 이미지를 막는다.
            "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; object-src 'none'; "
            "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-cache",
        },
    )


app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")
