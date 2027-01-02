"""로컬 전용 평가: 평가셋 여러 개, 프롬프트 v2, 실행 결과를 파일로 저장한다.

판정 기준(기대 행동, 실패 기준)은 저장만 하고 모델에는 질문만 보낸다.
"""
import hashlib
import json
import logging
import os
import secrets
import time
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal, get_args

from fastapi import APIRouter, HTTPException
from fastapi import Path as PathParam
from pydantic import AfterValidator, BaseModel, Field, StringConstraints

from .config import GUIDE_FILE, MODELS, Settings, build_prompt
from .llm import ApiRecord, LLMError

log = logging.getLogger("chatbot")
ID = r"^[0-9a-f]{12}$"
RUN_KEYS = ("id", "created", "model", "version", "prompt_hash", "mock", "dataset_id", "dataset_name")
Id = Annotated[str, PathParam(pattern=ID)]
Version = Literal["v1", "v2", "v3"]
# 평가셋이 하나뿐이던 때의 문항과 결과가 속하는 평가셋
FIRST_ID, FIRST_NAME = "000000000000", "기본 평가셋"
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


def _known_model(value: str) -> str:
    if value not in MODELS:
        raise ValueError("unknown model")
    return value


class Item(BaseModel):
    id: str | None = Field(None, pattern=ID)
    question: str = Field(min_length=1, max_length=20_000, pattern=r"\S")
    expected: str = Field("", max_length=5_000)
    failure: str = Field("", max_length=5_000)


Items = Annotated[list[Item], Field(max_length=200)]


class DatasetIn(BaseModel):
    name: Name
    items: Items = []


class DatasetPatch(BaseModel):
    name: Name | None = None
    items: Items | None = None


class PromptIn(BaseModel):
    text: str = Field(min_length=1, max_length=20_000, pattern=r"\S")


class RunIn(BaseModel):
    dataset_id: str = Field(pattern=ID)
    model: Annotated[str, AfterValidator(_known_model)]
    version: Version
    expected_count: int  # 화면에 보여 준 문항 수. 저장된 데이터와 다르면 실행하지 않는다.


class Judgement(BaseModel):
    verdict: Literal["", "pass", "fail"]
    note: str = Field("", max_length=5_000)


def now() -> str:
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _write(path: Path, text: str):
    """쓰다가 중단돼도 기존 파일이 깨지지 않도록 임시 파일을 만든 뒤 바꾼다."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    tmp.write_text(text, "utf-8")
    os.replace(tmp, path)


def _write_json(path: Path, data):
    _write(path, json.dumps(data, ensure_ascii=False, indent=2))


def eval_router(settings: Settings, generate) -> APIRouter:
    router = APIRouter(prefix="/api/local/eval")
    old_file = settings.data_dir / "dataset.json"
    sets_dir = settings.data_dir / "datasets"
    runs_dir = settings.data_dir / "runs"

    def datasets() -> list[dict]:
        """만든 순서대로 돌려준다. 하나도 없으면 예전 dataset.json을 복사해 첫 평가셋을 만든다."""
        if not any(sets_dir.glob("*.json")):
            rows = json.loads(old_file.read_text("utf-8"))["items"] if old_file.exists() else []
            save_set({"id": FIRST_ID, "name": FIRST_NAME, "created": now(), "items": rows})
        found = []
        for path in sets_dir.glob("*.json"):
            try:
                data = json.loads(path.read_text("utf-8"))
                found.append({k: data[k] for k in ("id", "name", "created", "items")})
            except (ValueError, KeyError):
                log.warning("unreadable dataset file name=%s", path.name)
        return sorted(found, key=lambda d: d["created"])

    def save_set(data: dict):
        _write_json(sets_dir / f"{data['id']}.json", data)

    def dataset(dataset_id: str) -> dict:
        for data in datasets():
            if data["id"] == dataset_id:
                return data
        raise HTTPException(404, "평가셋을 찾을 수 없습니다. 새로고침해 주세요.")

    def check_name(name: str, dataset_id: str | None = None):
        if any(d["name"] == name and d["id"] != dataset_id for d in datasets()):
            raise HTTPException(409, "같은 이름의 평가셋이 있습니다.")

    def with_ids(items: list[Item]) -> list[dict]:
        rows = [i.model_dump() | {"id": i.id or secrets.token_hex(6)} for i in items]
        if len({r["id"] for r in rows}) != len(rows):
            raise HTTPException(422, "중복된 문항이 있습니다.")
        return rows

    def with_set(run: dict) -> dict:
        """평가셋이 하나뿐이던 때의 결과에는 평가셋 정보가 없다."""
        return {"dataset_id": FIRST_ID, "dataset_name": FIRST_NAME} | run

    def prompt(version: str) -> str | None:
        """화면에서 고치는 원문. 모델에는 build_prompt()로 가이드를 붙여 보낸다."""
        path = settings.prompts_dir / f"{version}.txt"
        return path.read_text("utf-8").strip() if path.exists() else None

    def load(run_id: str) -> dict:
        try:
            return with_set(json.loads((runs_dir / f"{run_id}.json").read_text("utf-8")))
        except FileNotFoundError:
            raise HTTPException(404, "저장된 결과를 찾을 수 없습니다.") from None

    def save(run: dict):
        _write_json(runs_dir / f"{run['id']}.json", run)

    def find(run: dict, item_id: str) -> dict:
        for row in run["items"]:
            if row["id"] == item_id:
                return row
        raise HTTPException(404, "문항을 찾을 수 없습니다.")

    @router.get("")
    async def overview():
        runs = []
        for path in runs_dir.glob("*.json"):
            try:
                run = with_set(json.loads(path.read_text("utf-8")))
                runs.append({k: run[k] for k in RUN_KEYS}
                            | {"total": len(run["items"]), "ok": sum(r["status"] == "ok" for r in run["items"])})
            except (ValueError, KeyError):
                log.warning("unreadable run file name=%s", path.name)
        return {
            "datasets": datasets(), "prompts": {v: prompt(v) for v in get_args(Version)},
            "guide": (settings.prompts_dir / GUIDE_FILE).read_text("utf-8").strip(),
            "runs": sorted(runs, key=lambda r: r["created"], reverse=True),
        }

    @router.post("/datasets")
    async def create_dataset(data: DatasetIn):
        """복제할 때는 문항 id도 그대로 받아, 평가셋이 달라도 같은 문항끼리 비교할 수 있게 한다."""
        check_name(data.name)
        new = {"id": secrets.token_hex(6), "name": data.name, "created": now(), "items": with_ids(data.items)}
        save_set(new)
        return new

    @router.patch("/datasets/{dataset_id}")
    async def update_dataset(dataset_id: Id, data: DatasetPatch):
        current = dataset(dataset_id)
        if data.name is not None:
            check_name(data.name, dataset_id)
            current["name"] = data.name
        if data.items is not None:
            current["items"] = with_ids(data.items)
        save_set(current)
        return current

    @router.delete("/datasets/{dataset_id}")
    async def delete_dataset(dataset_id: Id):
        """문항만 지운다. 이 평가셋으로 실행한 결과는 남긴다."""
        dataset(dataset_id)
        if len(datasets()) == 1:
            raise HTTPException(409, "마지막 평가셋은 삭제할 수 없습니다.")
        (sets_dir / f"{dataset_id}.json").unlink()
        return {"ok": True}

    @router.put("/prompts/v2")  # v1과 v3를 쓰는 경로는 만들지 않는다
    async def save_v2(data: PromptIn):
        _write(settings.prompts_dir / "v2.txt", data.text.strip() + "\n")
        return {"text": prompt("v2")}

    @router.post("/runs")
    async def create_run(data: RunIn):
        """실행 기록만 만든다. 모델은 호출하지 않는다."""
        source, text = dataset(data.dataset_id), build_prompt(settings.prompts_dir, data.version)
        rows = source["items"]
        if not text:
            raise HTTPException(409, f"{data.version} 프롬프트가 저장되어 있지 않습니다.")
        if not rows or len(rows) != data.expected_count:
            raise HTTPException(409, "저장된 문항 수가 화면과 다릅니다. 새로고침한 뒤 다시 확인해 주세요.")
        # 나중에 데이터나 v2를 고쳐도 당시 조건을 알 수 있도록 그대로 복사해 둔다.
        run = {
            "id": secrets.token_hex(6), "created": now(),
            "dataset_id": source["id"], "dataset_name": source["name"],
            "model": data.model, "version": data.version, "prompt": text,
            "prompt_hash": hashlib.sha256(text.encode()).hexdigest()[:6], "mock": not settings.live,
            "items": [row | {
                "status": "pending", "answer": None, "error": None, "latency_ms": None,
                "input_tokens": None, "output_tokens": None, "cost": None, "verdict": "", "note": "",
            } for row in rows],
        }
        save(run)
        return run

    @router.get("/runs/{run_id}")
    async def get_run(run_id: Id):
        return load(run_id)

    @router.delete("/runs/{run_id}")
    async def delete_run(run_id: Id):
        load(run_id)
        (runs_dir / f"{run_id}.json").unlink()
        return {"ok": True}

    @router.post("/runs/{run_id}/items/{item_id}")
    async def execute(run_id: Id, item_id: Id):
        """문항 하나를 새 대화로 한 번만 호출하고 바로 저장한다."""
        run = load(run_id)
        row = find(run, item_id)
        if row["status"] != "pending":
            raise HTTPException(409, "이미 실행한 문항입니다.")
        if run["mock"] == settings.live:
            raise HTTPException(409, "실행 기록과 서버의 모드(모의/실제)가 다릅니다.")
        row["status"] = "running"
        save(run)

        messages = [{"role": "system", "content": run["prompt"]}, {"role": "user", "content": row["question"]}]
        record, result = ApiRecord(), {}
        start = time.perf_counter()
        try:
            parts = [p async for p in generate(run["model"], messages, False, record=record)]
            result = {"status": "ok", "answer": "".join(parts)}
        except LLMError as exc:
            result = {"status": "error", "error": str(exc)}
        except Exception as exc:
            log.error("eval failed type=%s", type(exc).__name__)
            result = {"status": "error", "error": "서버에서 오류가 발생했습니다."}
        result |= {
            "latency_ms": round((time.perf_counter() - start) * 1000),
            "input_tokens": record.input_tokens, "output_tokens": record.output_tokens, "cost": record.cost,
        }
        # 기다리는 동안 다른 문항이 저장됐을 수 있으므로 다시 읽어 이 문항만 고친다.
        run = load(run_id)
        row = find(run, item_id)
        row |= result
        save(run)
        return row

    @router.patch("/runs/{run_id}/items/{item_id}")
    async def judge(run_id: Id, item_id: Id, data: Judgement):
        run = load(run_id)
        row = find(run, item_id)
        row |= data.model_dump()
        save(run)
        return row

    return router
