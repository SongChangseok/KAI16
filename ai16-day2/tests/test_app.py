"""OpenRouter를 가짜 응답으로 대체한다. 실제 API와 실제 키는 쓰지 않는다."""

import json
import os
import sys
from functools import partial
from pathlib import Path

os.environ["OPENROUTER_API_KEY"] = "test-key"  # .env보다 우선한다.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
import pytest
from fastapi.testclient import TestClient

import main

FULL = "deepseek/deepseek-v4.1-flash-1214"
MISTRAL = "mistralai/mistral-5-flash"
LIMITED = "test/limited"
CATALOG = {
    "data": [
        {**main.FALLBACK_CATALOG[FULL], "id": FULL},
        {"id": LIMITED, "name": "Limited", "supported_parameters": ["max_completion_tokens"],
         "top_provider": {"max_completion_tokens": 1000}},
    ]
}


@pytest.fixture
def upstream(monkeypatch):
    state = {"sent": [], "reply": httpx.Response(200, json={}), "catalog": httpx.Response(200, json=CATALOG)}

    def handler(request):
        if request.url.path.endswith("/models"):
            assert "authorization" not in request.headers
            return state["catalog"]
        assert request.headers["authorization"] == "Bearer test-key"
        state["sent"].append(json.loads(request.content))
        if isinstance(state["reply"], Exception):
            raise state["reply"]
        return state["reply"]

    monkeypatch.setattr(main, "MODEL_IDS", [FULL, LIMITED])
    monkeypatch.setattr(main, "_catalog", {})
    monkeypatch.setattr(main.httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(handler)))
    return state


client = TestClient(main.app)


def ask(**extra):
    body = {"model": FULL, "stream": False, "messages": [{"role": "user", "content": "안녕"}], **extra}
    return client.post("/api/chat", json=body)


def events(response):
    return [json.loads(p[5:]) for p in response.text.split("\n\n") if p.startswith("data:")]


def completion(text="네"):
    return httpx.Response(200, json={"choices": [{"message": {"content": text}, "finish_reason": "stop"}]})


def test_models_report_support(upstream):
    full, limited = client.get("/api/models").json()["models"]
    assert all(full["supports"].values()) and full["max_output_tokens"] == main.MAX_OUTPUT_TOKENS
    assert limited["supports"] == {"temperature": False, "top_k": False, "top_p": False, "max_tokens": True}
    assert limited["max_output_tokens"] == 1000


def test_models_survive_catalog_outage(upstream):
    upstream["catalog"] = httpx.Response(500)
    full, limited = client.get("/api/models").json()["models"]
    assert all(full["supports"].values())
    assert not any(limited["supports"].values())


def test_non_stream_sends_history_and_options(upstream):
    upstream["reply"] = completion()
    history = [{"role": "user", "content": "1"}, {"role": "assistant", "content": "2"}, {"role": "user", "content": "3"}]
    response = ask(messages=history, temperature=0, top_p=0.5, top_k=40, max_tokens=99999)
    assert response.json() == {"content": "네", "finish_reason": "stop"}
    sent = upstream["sent"][0]
    assert sent["messages"] == history and sent["stream"] is False
    assert (sent["temperature"], sent["top_p"], sent["top_k"]) == (0, 0.5, 40)
    assert sent["max_tokens"] == main.MAX_OUTPUT_TOKENS
    assert sent["reasoning"] == {"enabled": False}


def test_unsupported_options_are_not_sent(upstream):
    upstream["reply"] = completion()
    ask(model=LIMITED, temperature=1, top_p=1, top_k=5, max_tokens=50)
    assert set(upstream["sent"][0]) == {"model", "messages", "stream", "provider", "max_completion_tokens"}


def test_mistral_uses_low_reasoning_and_supported_options(upstream, monkeypatch):
    monkeypatch.setattr(main, "MODEL_IDS", [MISTRAL])  # 카탈로그에 없으므로 내장 정보를 쓴다.
    upstream["reply"] = completion()
    assert client.get("/api/models").json()["models"][0]["supports"] == {
        "temperature": False, "top_k": False, "top_p": True, "max_tokens": True}
    assert ask(model=MISTRAL, temperature=1, top_p=0.9, top_k=5, max_tokens=50).status_code == 200
    sent = upstream["sent"][0]
    assert sent["reasoning"] == {"effort": "low"} and sent["top_p"] == 0.9 and sent["max_tokens"] == 50
    assert "temperature" not in sent and "top_k" not in sent


def test_top_k_zero_is_omitted(upstream):
    upstream["reply"] = completion()
    ask(top_k=0)
    assert "top_k" not in upstream["sent"][0]


def test_stream(upstream):
    line_separator = json.dumps({"choices": [{"delta": {"content": "가\u2028나"}}]}, ensure_ascii=False)
    upstream["reply"] = httpx.Response(200, content=(
        ': OPENROUTER PROCESSING\n\ndata: {"choices":[{"delta":{"reasoning":"음"}}]}\n\n'
        f"data: {line_separator}\n\n"
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: {"choices":[],"usage":{}}\n\ndata: [DONE]\n\n'
    ).encode())
    response = ask(stream=True)
    assert response.headers["content-type"].startswith("text/event-stream")
    assert events(response) == [
        {"type": "thinking"}, {"type": "delta", "text": "가\u2028나"}, {"type": "done", "finish_reason": "length"}]


@pytest.mark.parametrize("tail", [
    b'data: {"error":{"code":500,"message":"secret"},"choices":[{"delta":{},"finish_reason":"error"}]}\n\n', b""])
def test_stream_failure_is_reported(upstream, tail):
    upstream["reply"] = httpx.Response(200, content=b'data: {"choices":[{"delta":{"content":"a"}}]}\n\n' + tail)
    result = events(ask(stream=True))
    assert [e["type"] for e in result] == ["delta", "error"] and "secret" not in str(result)


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("status,expected", [(401, 502), (402, 402), (404, 502), (429, 429), (500, 502)])
def test_upstream_errors(upstream, stream, status, expected):
    upstream["reply"] = httpx.Response(status, json={"error": {"code": status, "message": "secret"}})
    response = ask(stream=stream)
    assert response.status_code == expected and "secret" not in response.text


def test_error_inside_200_and_network_failures(upstream):
    upstream["reply"] = httpx.Response(200, json={"error": {"code": 429, "message": "x"}})
    assert ask().status_code == 429
    upstream["reply"] = httpx.ReadTimeout("x")
    assert ask().status_code == 504
    upstream["reply"] = httpx.ConnectError("x")
    assert ask().status_code == 502


@pytest.mark.parametrize("extra", [
    {"model": "other/expensive"},
    {"messages": [{"role": "user", "content": "x" * (main.MAX_USER_CHARS + 1)}]},
    {"messages": [{"role": "user", "content": "x"}] * (main.MAX_MESSAGES + 1)},
    {"messages": [{"role": "user", "content": "x"}, {"role": "assistant", "content": "y"}]},
    {"messages": [{"role": "system", "content": "x"}]},
    {"temperature": 3},
])
def test_bad_requests_never_reach_openrouter(upstream, extra):
    assert ask(**extra).status_code in (400, 422)
    assert upstream["sent"] == []


def test_missing_key(upstream, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "")
    assert ask().status_code == 503


def test_page_and_assets():
    assert "script" in client.get("/").text
    assert client.get("/static/app.js").headers["content-type"].startswith("text/javascript")
    assert client.get("/.env").status_code == client.get("/static/../.env").status_code == 404
