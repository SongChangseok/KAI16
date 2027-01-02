import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import llm
from app.config import DEFAULT_CHAT_MODEL, GUIDE_FILE, MODELS, ROOT, load_settings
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


def test_always_streams_multiturn():
    messages = [user("첫 질문"), {"role": "assistant", "content": "답"}, user("둘째")]
    body = {"messages": messages}
    got = events(client().post("/api/chat", json=body))
    assert len(got) > 5 and got[-1]["type"] == "done"
    text = "".join(e.get("text", "") for e in got)
    assert "2번째" in text and "첫 질문" in text
    assert events(client().post("/api/chat", json={**body, "stream": False})) == got  # 브라우저가 끌 수 없다


@pytest.mark.parametrize("body", [
    {"messages": []},
    {"messages": [user("  ")]},
    {"messages": [{"role": "system", "content": "x"}, user("a")]},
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

    async def fake(model, messages, stream, search=False):
        seen["messages"] = messages
        yield "ok"
    monkeypatch.setattr(llm, "mock", fake)
    c = client()
    res = c.post("/api/local/compare", json=COMPARE)
    assert [m["role"] for m in seen["messages"]] == ["system", "user"]
    assert "프롬프트 제작 도우미" in seen["messages"][0]["content"]
    pages = [c.get(p) for p in ("/", "/api/config", "/static/chat.js", "/local/compare")]
    assert all(KEY not in r.text and KEY not in str(r.headers) for r in [res, *pages])


def test_guide_is_always_appended(monkeypatch):
    seen = []

    async def fake(model, messages, stream, search=False):
        seen.append([m["content"] for m in messages if m["role"] == "system"])
        yield "ok"
    monkeypatch.setattr(llm, "mock", fake)
    v1, v2, v3, guide = ((ROOT / "prompts" / f).read_text("utf-8").strip() for f in ("v1.txt", "v2.txt", "v3.txt", GUIDE_FILE))
    c = client()
    c.post("/api/chat", json={"messages": [user("a")]})
    for version in ("v1", "v2", "v3"):
        c.post("/api/local/compare", json={**COMPARE, "version": version})
    assert seen == [[f"{v}\n\n{guide}"] for v in (v3, v1, v2, v3)]
    assert c.post("/api/local/compare", json={**COMPARE, "version": "other"}).status_code == 422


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


def test_server_decides_model_and_search(monkeypatch):
    seen = []

    async def fake(model, messages, stream, search=False):
        seen.append((model, search))
        yield "ok"
    monkeypatch.setattr(llm, "mock", fake)
    c, body = client({**LOCAL, "CHAT_MODEL": MODELS[1]}), {"messages": [user("a")]}
    c.post("/api/chat", json=body)
    c.post("/api/chat", json={**body, "model": MODELS[2], "search": False})  # 브라우저가 바꿀 수 없다
    c.post("/api/local/compare", json=COMPARE)
    client().post("/api/chat", json=body)
    assert seen == [(MODELS[1], True), (MODELS[1], True), (MODELS[0], False), (DEFAULT_CHAT_MODEL, True)]
    assert c.post("/api/local/compare", json={**COMPARE, "model": "other/model"}).status_code == 422


def test_wrong_chat_model_stops_startup():
    with pytest.raises(ValueError, match="CHAT_MODEL"):
        load_settings({"CHAT_MODEL": "other/model"})


def test_models_hidden_when_deployed():
    assert client({}).get("/api/config").json() == {"mock": True, "compare": False}
    assert client().get("/api/config").json()["models"] == list(MODELS)


def test_live_deployment_opens_without_login(monkeypatch):
    async def fake(model, messages, stream, search=False):
        yield "ok"
    monkeypatch.setattr(llm, "openrouter", fake)
    c = client({"VERCEL": "1", "LLM_MODE": "live"}, host="203.0.113.5", base="https://app.example")
    assert c.get("/").status_code == 200
    assert events(c.post("/api/chat", json={"messages": [user("a")]}))[0]["text"] == "ok"
    # 공개해도 비교와 평가는 계속 막고, 다른 사이트에서 온 요청도 받지 않는다
    for path in ("/local/compare", "/api/local/compare", "/api/local/eval"):
        assert c.get(path).status_code == 404
    evil = {"origin": "https://evil.example"}
    assert c.post("/api/chat", json={"messages": [user("a")]}, headers=evil).status_code == 403


def test_page_assets_are_self_hosted_and_fonts_cached():
    c = client()
    page = c.get("/").text
    for path in ("/static/fonts/pretendard.css", "/static/style.css", "/static/chat.css", "/static/chat.js", "/static/icon.svg"):
        assert path in page and c.get(path).status_code == 200
    font = "/static/fonts/woff2-dynamic-subset/PretendardVariable.subset.0.woff2"
    assert "immutable" in c.get(font).headers["cache-control"]
    assert c.get("/static/fonts/none.woff2").headers["cache-control"] == "no-cache"
    assert c.get("/static/chat.js").headers["cache-control"] == "no-cache"
