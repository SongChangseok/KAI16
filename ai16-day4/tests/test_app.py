import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import llm
from app.config import MODELS, load_settings
from app.main import create_app

KEY = "test-secret-key"
LOCAL = {"APP_ENV": "local"}
COMPARE = {"model": MODELS[0], "question": "질문"}


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", KEY)  # .env의 실제 키를 읽지 않게 한다

    async def blocked(*args, **kwargs):
        raise AssertionError("실제 네트워크 요청 시도")
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", blocked)


def client(env=LOCAL, host="127.0.0.1", base="http://127.0.0.1:8000"):
    return TestClient(create_app(load_settings(env)), client=(host, 5000), base_url=base)


def user(text):
    return {"role": "user", "content": text}


def events(res):
    return [json.loads(e[6:]) for e in res.text.strip().split("\n\n")]


def test_stream_and_plain_multiturn():
    messages = [user("첫 질문"), {"role": "assistant", "content": "답"}, user("둘째")]
    body = {"model": MODELS[1], "messages": messages}
    got = events(client().post("/api/chat", json=body))
    assert len(got) > 5 and got[-1]["type"] == "done"
    text = "".join(e.get("text", "") for e in got)
    assert "2번째" in text and "첫 질문" in text
    assert client().post("/api/chat", json={**body, "stream": False}).json()["text"] == text


@pytest.mark.parametrize("body", [
    {"model": "other/model", "messages": [user("a")]},
    {"model": MODELS[0], "messages": []},
    {"model": MODELS[0], "messages": [user("  ")]},
    {"model": MODELS[0], "messages": [{"role": "system", "content": "x"}, user("a")]},
])
def test_rejects_bad_input(body):
    assert client().post("/api/chat", json=body).status_code == 422


def test_compare_is_independent_and_errors_are_isolated():
    c = client()
    for _ in range(2):
        assert "1번째" in c.post("/api/local/compare", json=COMPARE).json()["text"]
    q = "질문 [오류:mistral]"
    codes = [c.post("/api/local/compare", json={"model": m, "question": q}).status_code for m in MODELS]
    assert codes == [200, 200, 200, 502]


@pytest.mark.parametrize("kwargs,headers", [
    ({"env": {}}, {}),
    ({"env": {"APP_ENV": "production"}}, {}),
    ({"env": {"APP_ENV": "local", "VERCEL": "1"}}, {}),
    ({"host": "192.168.0.9"}, {}),
    ({"base": "http://evil.example"}, {}),
    ({}, {"x-forwarded-for": "1.2.3.4"}),
])
def test_compare_blocked_outside_local(kwargs, headers):
    c = client(**kwargs)
    assert c.get("/", headers=headers).status_code == 200
    assert c.get("/api/config", headers=headers).json()["compare"] is False
    for path in ("/local/compare", "/local/compare.js", "/api/local/compare"):
        assert c.get(path, headers=headers).status_code == 404
    assert c.post("/api/local/compare", json=COMPARE, headers=headers).status_code == 404
    assert c.post("/api/local/compare", json={}, headers=headers).status_code == 404
    assert c.get("/static/compare.js", headers=headers).status_code == 404


def test_cross_origin_post_blocked():
    res = client().post("/api/local/compare", json=COMPARE, headers={"origin": "https://evil.example"})
    assert res.status_code == 403


def call(handler, stream=True, search=False):
    async def go():
        transport = httpx.MockTransport(handler)
        return [t async for t in llm.openrouter(MODELS[0], [user("hi")], stream, search, transport)]
    return asyncio.run(go())


def test_openrouter_stream_format():
    def handler(req):
        assert req.headers["authorization"] == f"Bearer {KEY}"
        assert json.loads(req.content)["stream"] is True
        chunks = [{"choices": [{"delta": {"content": t}}]} for t in "안녕"]
        sse = ": OPENROUTER PROCESSING\n\n" + "".join(f"data: {json.dumps(c)}\n\n" for c in chunks)
        return httpx.Response(200, text=sse + "data: [DONE]\n\n")
    assert call(handler) == ["안", "녕"]


def test_openrouter_plain():
    reply = {"choices": [{"message": {"content": "답"}, "finish_reason": "stop"}]}
    assert call(lambda r: httpx.Response(200, json=reply), False) == ["답"]


@pytest.mark.parametrize("response", [
    httpx.Response(401, json={"error": {"message": KEY}}),
    httpx.Response(200, text='data: {"error": {"code": 429, "message": "%s"}}\n\n' % KEY),
    httpx.Response(200, text='data: {"choices": [{"delta": {"content": "a"}}]}\n\n'),
    httpx.Response(200, text="data: [DONE]\n\n"),
])
def test_openrouter_errors_are_safe(response, caplog):
    with pytest.raises(llm.LLMError) as err:
        call(lambda r: response)
    assert KEY not in str(err.value) and KEY not in caplog.text


def test_system_prompt_added_by_server_and_key_not_exposed(monkeypatch):
    seen = {}

    async def fake(model, messages, stream, search):
        seen["messages"] = messages
        yield "ok"
    monkeypatch.setattr(llm, "mock", fake)
    c = client()
    res = c.post("/api/local/compare", json=COMPARE)
    assert [m["role"] for m in seen["messages"]] == ["system", "user"]
    assert "프롬프트 제작 도우미" in seen["messages"][0]["content"]
    pages = [c.get(p) for p in ("/", "/api/config", "/static/chat.js", "/local/compare")]
    assert all(KEY not in r.text and KEY not in str(r.headers) for r in [res, *pages])


CITE = {"type": "url_citation", "url_citation": {"url": "https://a.example/x", "title": "A"}}
BAD = {"type": "url_citation", "url_citation": {"url": "javascript:alert(1)", "title": "B"}}
USED = {"server_tool_use_details": {"web_search_requests": 2}}


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("usage,count", [
    (USED, 2), ({"server_tool_use_details": {"web_search_requests": 0}}, 0), ({}, None), (None, None),
])
def test_search_record_comes_from_api(stream, usage, count):
    def handler(req):
        body = json.loads(req.content)
        assert body["tools"][0]["type"] == "openrouter:web_search"
        part = {"content": "답", "annotations": [CITE, CITE, BAD] if count else []}
        if not stream:
            return httpx.Response(200, json={"choices": [{"message": part}], "usage": usage})
        chunks = [{"choices": [{"delta": part}]}, {"choices": [], "usage": usage}]
        return httpx.Response(200, text="".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n")
    sources = [{"url": "https://a.example/x", "title": "A"}] if count else []
    assert call(handler, stream, True) == ["답", {"count": count, "sources": sources}]


def test_search_tool_absent_when_off():
    def handler(req):
        assert not {"tools", "plugins", "stop_server_tools_when"} & json.loads(req.content).keys()
        return httpx.Response(200, json={"choices": [{"message": {"content": "답"}}], "usage": USED})
    assert call(handler, False) == ["답"]


@pytest.mark.parametrize("stream", [True, False])
def test_search_is_opt_in_per_request(monkeypatch, stream):
    seen = []

    async def fake(model, messages, stream, search):
        seen.append(search)
        yield "ok"
    monkeypatch.setattr(llm, "mock", fake)
    c, body = client(), {"model": MODELS[0], "messages": [user("a")], "stream": stream}
    c.post("/api/chat", json=body)
    c.post("/api/chat", json={**body, "search": True})
    c.post("/api/local/compare", json=COMPARE)
    assert seen == [False, True, False]
    assert c.post("/api/chat", json={**body, "search": "yes"}).status_code == 422


def test_live_deployment_requires_password(monkeypatch):
    async def fake(model, messages, stream, search):
        yield "ok"
    monkeypatch.setattr(llm, "openrouter", fake)
    password = "correct-horse-battery"
    body = {"model": MODELS[0], "messages": [user("a")], "stream": False}
    live = {"VERCEL": "1", "LLM_MODE": "live"}
    for env in (live, {**live, "APP_PASSWORD": "short"}):
        assert client(env).get("/").status_code == 503
        assert client(env).post("/api/chat", json=body, auth=("a", "short")).status_code == 503
    c = client({**live, "APP_PASSWORD": password})
    for auth in (None, ("a", "wrong"), ("a", "")):
        assert c.get("/", auth=auth).status_code == 401
        assert c.post("/api/chat", json=body, auth=auth).status_code == 401
    assert c.get("/", headers={"authorization": "Basic !!"}).status_code == 401
    assert c.post("/api/chat", json=body, auth=("any", password)).json()["text"] == "ok"
    assert c.get("/local/compare", auth=("any", password)).status_code == 404
    assert client({**LOCAL, "LLM_MODE": "live"}).get("/").status_code == 200
