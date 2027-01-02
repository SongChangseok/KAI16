import json
import shutil
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from app import llm
from app.config import GUIDE_FILE, MODELS, ROOT, load_settings
from app.evals import FIRST_ID
from app.main import create_app
from tests.test_app import KEY, LOCAL, no_network  # noqa: F401

API = "/api/local/eval"
GUIDE = (ROOT / "prompts" / GUIDE_FILE).read_text("utf-8").strip()
ITEMS = [
    {"question": "첫 문항", "expected": "기대-비밀", "failure": "실패-비밀"},
    {"question": "둘째 [오류]", "expected": "", "failure": ""},
    {"question": "셋째 [기록없음]", "expected": "", "failure": ""},
]


@pytest.fixture
def make(tmp_path):
    (tmp_path / "prompts").mkdir()
    for name in ("v1.txt", GUIDE_FILE):
        shutil.copy(ROOT / "prompts" / name, tmp_path / "prompts")

    def build(env=LOCAL):
        settings = replace(load_settings(env), prompts_dir=tmp_path / "prompts", data_dir=tmp_path / "data")
        return TestClient(create_app(settings), client=("127.0.0.1", 1), base_url="http://127.0.0.1:8000")
    return build


def start(c, version="v1", items=ITEMS):
    first = c.get(API).json()["datasets"][0]["id"]
    assert c.patch(f"{API}/datasets/{first}", json={"items": items}).status_code == 200
    return c.post(f"{API}/runs", json={"dataset_id": first, "model": MODELS[0], "version": version, "expected_count": len(items)}).json()


def test_batch_is_saved_and_never_recalled(make):
    c = make()
    run = start(c)
    for item in run["items"]:
        assert c.post(f"{API}/runs/{run['id']}/items/{item['id']}").status_code == 200
        assert c.post(f"{API}/runs/{run['id']}/items/{item['id']}").status_code == 409
    saved = make().get(f"{API}/runs/{run['id']}").json()  # 서버를 다시 켜도 남아 있다
    ok, error, unknown = saved["items"]
    assert ok["status"] == "ok" and ok["latency_ms"] > 0 and ok["input_tokens"] and ok["cost"] == 0
    assert error["status"] == "error" and error["error"] and error["cost"] is None and error["latency_ms"]
    assert unknown["status"] == "ok" and unknown["input_tokens"] is unknown["cost"] is None
    assert saved["mock"] and all(r["verdict"] == "" for r in saved["items"])


def test_criteria_are_not_sent(make, monkeypatch):
    seen = []

    async def spy(model, messages, stream, search=False, record=None):
        seen.append(messages)
        yield "ok"
    monkeypatch.setattr(llm, "mock", spy)
    c = make()
    run = start(c)
    assert seen == []  # 기록 생성만으로는 호출하지 않는다
    c.post(f"{API}/runs/{run['id']}/items/{run['items'][0]['id']}")
    assert [m["role"] for m in seen[0]] == ["system", "user"] and seen[0][1]["content"] == "첫 문항"
    assert "비밀" not in json.dumps(seen, ensure_ascii=False)


def test_v2_saved_and_old_run_keeps_its_prompt(make, tmp_path):
    c, v1 = make(), (ROOT / "prompts" / "v1.txt").read_bytes()
    assert c.post(f"{API}/runs", json={"dataset_id": FIRST_ID, "model": MODELS[0], "version": "v2", "expected_count": 0}).status_code == 409
    c.put(f"{API}/prompts/v2", json={"text": "수정본 A"})
    run = start(c, "v2")
    c.put(f"{API}/prompts/v2", json={"text": "수정본 B"})
    assert c.get(f"{API}/runs/{run['id']}").json()["prompt"] == f"수정본 A\n\n{GUIDE}"
    assert c.get(API).json()["prompts"]["v2"] == "수정본 B"  # 화면에서 고치는 원문에는 가이드가 섞이지 않는다
    assert start(c, "v1")["prompt"].endswith(GUIDE)
    assert start(c, "v2")["prompt_hash"] != run["prompt_hash"]
    assert c.put(f"{API}/prompts/v1", json={"text": "x"}).status_code in (404, 405)
    assert (tmp_path / "prompts" / "v1.txt").read_bytes() == v1


def test_judgement_delete_and_validation(make):
    c = make()
    run = start(c)
    url = f"{API}/runs/{run['id']}"
    c.patch(f"{url}/items/{run['items'][0]['id']}", json={"verdict": "fail", "note": "메모"})
    assert c.get(url).json()["items"][0]["verdict"] == "fail"
    assert c.post(f"{API}/runs", json={"dataset_id": FIRST_ID, "model": MODELS[0], "version": "v1", "expected_count": 9}).status_code == 409
    assert c.post(f"{API}/runs", json={"dataset_id": FIRST_ID, "model": "x/y", "version": "v1", "expected_count": 3}).status_code == 422
    assert c.post(f"{API}/datasets", json={"name": "x"}, headers={"origin": "https://evil.example"}).status_code == 403
    assert c.get(f"{API}/runs/..%2f..%2fdataset").status_code in (404, 422)
    c.delete(url)
    assert c.get(url).status_code == 404 and c.get(API).json()["runs"] == []


@pytest.mark.parametrize("env", [{}, {"APP_ENV": "local", "VERCEL": "1"}])
def test_blocked_when_deployed(make, env):
    c = make(env)
    for method, path in [("GET", ""), ("POST", "/datasets"), ("PATCH", f"/datasets/{FIRST_ID}"), ("DELETE", f"/datasets/{FIRST_ID}"), ("PUT", "/prompts/v2"), ("POST", "/runs")]:
        assert c.request(method, API + path, json={}).status_code == 404
    assert c.get("/local/eval.js").status_code == 404
    assert not any("eval" in getattr(r, "path", "") for r in c.app.routes)


def test_usage_read_from_openrouter(make, monkeypatch):
    usage = {"prompt_tokens": 12, "completion_tokens": 3, "cost": 0.00042}
    real = llm.openrouter

    def handler(req):
        assert KEY in req.headers["authorization"]
        return httpx.Response(200, json={"choices": [{"message": {"content": "답"}}], "usage": usage})
    monkeypatch.setattr(llm, "openrouter", lambda *a, **k: real(*a, transport=httpx.MockTransport(handler), **k))
    c = make({**LOCAL, "LLM_MODE": "live"})
    run = start(c)
    row = c.post(f"{API}/runs/{run['id']}/items/{run['items'][0]['id']}").json()
    assert (row["input_tokens"], row["output_tokens"], row["cost"]) == (12, 3, 0.00042)
    # 실제 기록을 모의 서버에서 이어 실행해 섞이지 않게 한다
    assert make().post(f"{API}/runs/{run['id']}/items/{run['items'][1]['id']}").status_code == 409


def test_old_single_dataset_and_runs_are_kept(make, tmp_path):
    rows = [{"id": "a" * 12, "question": "예전 문항", "expected": "", "failure": ""}]
    old_run = {"id": "b" * 12, "created": "2027-01-02T11:00:00+09:00", "model": MODELS[0], "version": "v1",
               "prompt": "p", "prompt_hash": "123456", "mock": True, "items": [rows[0] | {"status": "ok", "verdict": "", "note": ""}]}
    (tmp_path / "data" / "runs").mkdir(parents=True)
    old = tmp_path / "data" / "dataset.json"
    old.write_text(json.dumps({"items": rows}), "utf-8")
    (tmp_path / "data" / "runs" / f"{'b' * 12}.json").write_text(json.dumps(old_run), "utf-8")
    before, c = old.read_bytes(), make()
    data = c.get(API).json()
    assert [d["items"] for d in data["datasets"]] == [rows]
    assert data["runs"][0]["dataset_id"] == data["datasets"][0]["id"] == FIRST_ID
    c.patch(f"{API}/datasets/{FIRST_ID}", json={"items": []})
    assert make().get(API).json()["datasets"][0]["items"] == []  # 다시 켜도 예전 파일로 되돌아가지 않는다
    assert old.read_bytes() == before


def test_many_datasets_are_independent(make):
    c = make()
    run = start(c)
    first = c.get(API).json()["datasets"][0]
    copy = c.post(f"{API}/datasets", json={"name": " 사본 ", "items": first["items"]}).json()
    assert copy["name"] == "사본" and copy["items"] == first["items"]
    url = f"{API}/datasets/{copy['id']}"
    c.patch(url, json={"items": [{"question": "새 문항"}]})
    c.patch(url, json={"name": "둘째"})  # 이름만 바꾸면 문항은 그대로다
    one, two = c.get(API).json()["datasets"]
    assert one == first and two["name"] == "둘째" and [i["question"] for i in two["items"]] == ["새 문항"]
    body = {"dataset_id": copy["id"], "model": MODELS[0], "version": "v1", "expected_count": 1}
    made = c.post(f"{API}/runs", json=body).json()
    assert made["dataset_name"] == "둘째" and [i["question"] for i in made["items"]] == ["새 문항"]
    assert c.post(f"{API}/datasets", json={"name": "둘째"}).status_code == 409
    assert c.patch(f"{API}/datasets/{FIRST_ID}", json={"name": "둘째"}).status_code == 409
    assert c.post(f"{API}/datasets", json={"name": "  "}).status_code == 422
    assert c.delete(url).status_code == 200
    assert c.post(f"{API}/runs", json=body).status_code == c.delete(url).status_code == 404
    assert {r["id"] for r in c.get(API).json()["runs"]} == {run["id"], made["id"]}  # 결과는 남는다
    assert c.delete(f"{API}/datasets/{FIRST_ID}").status_code == 409  # 마지막 하나는 지우지 않는다
