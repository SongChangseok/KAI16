"""모델 호출. 텍스트 조각(str)을 내보내고, 웹 검색을 허용했다면 마지막에 검색 기록(dict)을 내보낸다."""
import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator

import httpx

from .config import read_api_key

log = logging.getLogger("chatbot")
URL = "https://openrouter.ai/api/v1/chat/completions"
MAX_TOKENS = 4096
# 모델이 필요하다고 판단할 때만 검색한다. 네 모델의 조건과 비용을 맞추려고 엔진을 고정했다.
WEB_SEARCH = {
    "tools": [{
        "type": "openrouter:web_search",
        "parameters": {"engine": "exa", "max_results": 5, "max_total_results": 10},
    }],
    "stop_server_tools_when": [{"type": "step_count_is", "step_count": 5}],
}
TIMEOUT = httpx.Timeout(120, connect=10)

MESSAGES = {
    400: "요청을 처리하지 못했어요. 내용을 조금 바꿔서 다시 보내 주세요.",
    401: "서버의 API 키 설정을 확인해 주세요.",
    402: "OpenRouter 크레딧이 부족해요. 충전한 뒤 다시 보내 주세요.",
    403: "모델 제공사가 이 요청을 허용하지 않았어요. 내용을 바꿔서 보내 주세요.",
    404: "설정된 모델을 찾을 수 없어요. 서버의 모델 설정을 확인해 주세요.",
    408: "답변이 너무 오래 걸려서 멈췄어요. 다시 보내 주세요.",
    429: "지금 요청이 많아요. 잠시 뒤 다시 보내 주세요.",
}


class LLMError(Exception):
    """사용자에게 그대로 보여 줘도 안전한 문구만 담는다."""


def _error(code) -> LLMError:
    # 제공사 오류 본문은 기록하거나 전달하지 않고 코드만 남긴다.
    code = code if isinstance(code, int) else 0
    log.warning("OpenRouter error code=%s", code)
    return LLMError(MESSAGES.get(code, "답변을 받지 못했어요. 잠시 뒤 다시 보내 주세요."))


class ApiRecord:
    """API 응답에 실제로 들어 있던 값만 모은다. 기록이 없으면 None(확인 불가)이며 추정하지 않는다."""

    def __init__(self):
        self.count: int | None = None
        self.sources: dict[str, str] = {}
        self.input_tokens: int | None = None
        self.output_tokens: int | None = None
        self.cost: float | None = None  # OpenRouter가 청구한 금액(USD 크레딧)

    def read(self, data: dict):
        usage = data.get("usage")
        if isinstance(usage, dict):
            for name, key in (("input_tokens", "prompt_tokens"), ("output_tokens", "completion_tokens")):
                if type(usage.get(key)) is int:
                    setattr(self, name, usage[key])
            if type(usage.get("cost")) in (int, float):
                self.cost = usage["cost"]
        details = usage.get("server_tool_use_details") if isinstance(usage, dict) else None
        count = details.get("web_search_requests") if isinstance(details, dict) else None
        if type(count) is int and count >= 0:
            self.count = count
        for choice in data.get("choices") or []:
            for part in (choice.get("delta"), choice.get("message")):
                for note in (part or {}).get("annotations") or []:
                    if isinstance(note, dict) and note.get("type") == "url_citation":
                        cite = note.get("url_citation")
                        cite = cite if isinstance(cite, dict) else note
                        url, title = cite.get("url"), cite.get("title")
                        if isinstance(url, str) and url.startswith(("https://", "http://")):
                            self.sources.setdefault(url, title if isinstance(title, str) and title else url)

    def result(self) -> dict:
        return {"count": self.count, "sources": [{"url": u, "title": t} for u, t in self.sources.items()]}


def _parse(raw: str, record: ApiRecord) -> tuple[str, str | None]:
    try:
        data = json.loads(raw)
    except ValueError:
        raise _error(0) from None
    if not isinstance(data, dict):
        raise _error(0)
    record.read(data)
    if data.get("error"):
        err = data["error"]
        raise _error(err.get("code") if isinstance(err, dict) else 0)
    if not data.get("choices"):
        return "", None
    choice = data["choices"][0]
    if choice.get("error") or choice.get("finish_reason") == "error":
        err = choice.get("error")
        raise _error(err.get("code") if isinstance(err, dict) else 0)
    part = choice.get("delta") or choice.get("message") or {}
    return part.get("content") or "", choice.get("finish_reason")


async def openrouter(model: str, messages: list[dict], stream: bool, search: bool = False, transport=None,
                     record: ApiRecord | None = None) -> AsyncIterator[str | dict]:
    key = read_api_key()
    if not key:
        raise _error(401)
    body = {"model": model, "messages": messages, "stream": stream, "max_tokens": MAX_TOKENS}
    if search:
        body |= WEB_SEARCH
    record = record or ApiRecord()
    got_text, finish = False, None
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, transport=transport) as client:
            async with client.stream("POST", URL, json=body, headers={"Authorization": f"Bearer {key}"}) as res:
                if res.status_code != 200:
                    raise _error(res.status_code)
                if stream:
                    done = False
                    async for line in res.aiter_lines():
                        if not line.startswith("data:"):
                            continue  # ': OPENROUTER PROCESSING' 같은 주석
                        raw = line[5:].strip()
                        if raw == "[DONE]":
                            done = True
                            break
                        text, reason = _parse(raw, record)
                        finish = reason or finish
                        if text:
                            got_text = True
                            yield text
                    if not done and not finish:
                        raise LLMError("답변이 중간에 끊겼어요. 다시 보내 주세요.")
                else:
                    text, finish = _parse((await res.aread()).decode("utf-8", "replace"), record)
                    if text:
                        got_text = True
                        yield text
    except httpx.TimeoutException:
        raise _error(408) from None
    except httpx.HTTPError as exc:
        log.warning("OpenRouter connection error type=%s", type(exc).__name__)
        raise LLMError("모델 서버에 연결하지 못했어요. 잠시 뒤 다시 보내 주세요.") from None
    if not got_text:
        raise LLMError("빈 답변이 왔어요. 다시 보내 주세요.")
    if finish == "length":
        yield "\n\n(답변이 길어서 여기까지만 받았어요.)"
    if search:
        yield record.result()


async def mock(model: str, messages: list[dict], stream: bool, search: bool = False,
               record: ApiRecord | None = None) -> AsyncIterator[str | dict]:
    """네트워크를 쓰지 않는다. '[오류]', '[오류:모델명 일부]', '[기록없음]'으로 해당 상황을 흉내 낸다."""
    question = messages[-1]["content"]
    turn = sum(m["role"] == "user" for m in messages)
    await asyncio.sleep(0.4)
    hit = re.search(r"\[오류(?::([^\]]+))?\]", question)
    if hit and (not hit[1] or hit[1].strip() in model):
        raise LLMError("연습용 오류예요. 실제 요청은 보내지 않았어요.")
    topic = " ".join(question.split())[:80]
    if turn == 1:
        text = (
            f"**[모의 응답 · {turn}번째 질문]**\n\n"
            f"목적을 이렇게 이해했어요: {topic}\n\n"
            "결과를 바꿀 만한 세 가지만 확인할게요.\n\n"
            "1. 가장 불편한 점은 무엇인가요? 예: 입력 칸이 작음\n"
            "2. 꼭 **유지할 부분**이 있나요? 예: 현재 색상과 로고\n"
            "3. 주로 어떤 기기에서 쓰나요? 추천: 휴대폰과 PC 모두"
        )
    else:
        first = next(m["content"] for m in messages if m["role"] == "user")
        text = (
            f"**[모의 응답 · {turn}번째 질문]**\n\n지금까지의 내용을 요청문으로 정리했어요.\n\n"
            f"```text\n목표\n- {' '.join(first.split())[:80]}\n\n바꿀 부분\n- {topic}\n\n"
            "유지할 부분\n- 기존 기능과 데이터 (가정)\n\n완료 확인 방법\n"
            "- 먼저 관련 파일을 확인하고, 수정 후 화면에서 동작을 확인해 주세요.\n```"
        )
    if record and "[기록없음]" not in question:  # 화면 확인용 모의 값
        record.input_tokens = sum(len(m["content"]) for m in messages)
        record.output_tokens, record.cost = len(text), 0
    step = 6 if stream else len(text)
    for i in range(0, len(text), step):
        yield text[i:i + step]
        if stream:
            await asyncio.sleep(0.03)
    if search:
        found = "[기록없음]" not in question
        yield {
            "count": 1 if found else None,
            "sources": [{"url": "https://example.com/", "title": "모의 출처 (실제 검색 아님)"}] if found else [],
        }
