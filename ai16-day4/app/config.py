"""실행 설정. 아무것도 지정하지 않으면 '배포 환경 + 모의 응답'으로 동작한다."""
import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parent.parent
PROMPT_VERSION = "v1"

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
    password: str = field(default="", repr=False)


def load_settings(env=None) -> Settings:
    env = os.environ if env is None else env
    return Settings(
        local=env.get("APP_ENV") == "local" and not any(env.get(m) for m in HOSTING_MARKERS),
        live=env.get("LLM_MODE") == "live",
        system_prompt=(ROOT / "prompts" / f"{PROMPT_VERSION}.txt").read_text("utf-8").strip(),
        password=env.get("APP_PASSWORD", "").strip(),
    )


def read_api_key() -> str | None:
    """실제 호출 직전에만 읽는다. 반환값을 로그나 응답에 넣지 말 것."""
    return os.environ.get("OPENROUTER_API_KEY") or dotenv_values(ROOT / ".env").get("OPENROUTER_API_KEY")
