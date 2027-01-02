"""실행 설정. 아무것도 지정하지 않으면 '배포 환경 + 모의 응답'으로 동작한다."""
import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parent.parent
PROMPT_VERSION = "v3"
GUIDE_FILE = "guide.txt"  # 어느 버전이든 항상 뒤에 붙는다
DEFAULT_CHAT_MODEL = "deepseek/deepseek-v4-flash"  # CHAT_MODEL로 바꿀 수 있다

MODELS = (
    "openai/gpt-6-luna",
    "anthropic/claude-haiku-5.5",
    "deepseek/deepseek-v4-flash",
    "mistralai/mistral-5-flash",
)

# 호스팅 서비스가 자동으로 넣는 변수. 하나라도 있으면 로컬로 보지 않는다.
HOSTING_MARKERS = (
    "VERCEL", "RENDER", "RAILWAY_ENVIRONMENT", "FLY_APP_NAME", "K_SERVICE",
    "DYNO", "AWS_LAMBDA_FUNCTION_NAME", "WEBSITE_SITE_NAME", "KUBERNETES_SERVICE_HOST",
)


@dataclass(frozen=True)
class Settings:
    local: bool
    live: bool
    system_prompt: str
    chat_model: str = DEFAULT_CHAT_MODEL
    prompts_dir: Path = ROOT / "prompts"
    data_dir: Path = ROOT / "local_data"


def build_prompt(prompts_dir: Path, version: str) -> str | None:
    """버전 프롬프트와 공통 가이드를 이어 시스템 메시지 하나로 만든다. 저장되지 않은 버전이면 None.

    가이드 파일이 없으면 빠진 채로 동작하지 않도록 오류를 낸다.
    """
    path = prompts_dir / f"{version}.txt"
    text = path.read_text("utf-8").strip() if path.exists() else ""
    return f"{text}\n\n{(prompts_dir / GUIDE_FILE).read_text('utf-8').strip()}" if text else None


def load_settings(env=None) -> Settings:
    env = os.environ if env is None else env
    chat_model = env.get("CHAT_MODEL", "").strip() or DEFAULT_CHAT_MODEL
    if chat_model not in MODELS:  # 오타를 조용히 넘기면 다른 모델로 비용이 나간다
        raise ValueError(f"CHAT_MODEL은 다음 중 하나여야 합니다: {', '.join(MODELS)}")
    system_prompt = build_prompt(ROOT / "prompts", PROMPT_VERSION)
    if not system_prompt:
        raise ValueError(f"{PROMPT_VERSION} 프롬프트가 없습니다.")
    return Settings(
        local=env.get("APP_ENV") == "local" and not any(env.get(m) for m in HOSTING_MARKERS),
        live=env.get("LLM_MODE") == "live",
        system_prompt=system_prompt,
        chat_model=chat_model,
    )


def read_api_key() -> str | None:
    """실제 호출 직전에만 읽는다. 반환값을 로그나 응답에 넣지 말 것."""
    return os.environ.get("OPENROUTER_API_KEY") or dotenv_values(ROOT / ".env").get("OPENROUTER_API_KEY")
