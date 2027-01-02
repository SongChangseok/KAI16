# 프롬프트 제작기

막연한 요청을 Claude Code에 붙여 넣을 요청문으로 다듬는 챗봇입니다. (FastAPI + OpenRouter)

## 로컬 실행

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
APP_ENV=local LLM_MODE=mock .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

- 대화 화면: http://127.0.0.1:8000/
- 비교 화면(로컬 전용): http://127.0.0.1:8000/local/compare
- 테스트: `.venv/bin/python -m pytest`

## 설정

| 변수 | 값 | 설명 |
| --- | --- | --- |
| `LLM_MODE` | `mock`(기본), `live` | `live`일 때만 OpenRouter를 호출하며 비용이 발생합니다. |
| `APP_ENV` | `local` | 지정하지 않으면 배포 환경으로 보고 비교 화면과 API를 404로 막습니다. 배포할 때는 지정하지 마세요. |
| `OPENROUTER_API_KEY` | | `.env` 또는 서버 환경 변수. 서버에서 호출 직전에만 읽습니다. |
| `APP_PASSWORD` | 16자 이상 | 배포 환경의 `live` 모드에 필수입니다. 없으면 503으로 막습니다. 접속할 때 사용자 이름은 아무 값이나 됩니다. |

모의 모드에서 질문에 `[오류]`나 `[오류:mistral]`을 넣으면 오류 화면을 확인할 수 있습니다.

## 웹 검색

대화마다 기본값은 꺼짐입니다. 켠 요청에만 서버가 `openrouter:web_search`를 붙이며, 검색할지는 모델이 정합니다.
엔진은 Exa로 고정했고 요청당 검색 결과는 최대 10건입니다(`app/llm.py`의 `WEB_SEARCH`). 검색 비용은 별도입니다.
답변 아래의 검색 여부는 API의 `usage.server_tool_use_details`, 출처는 `annotations`에서만 가져옵니다.
기록이 없으면 '확인 불가'로 표시합니다. 모의 모드에서는 질문에 `[기록없음]`을 넣어 확인할 수 있습니다.

시스템 프롬프트는 `prompts/v1.txt`에 있습니다. 바꿀 때는 `v2.txt`를 추가하고 `app/config.py`의 `PROMPT_VERSION`을 수정합니다.

대화 기록은 사용자의 브라우저(localStorage)에만 저장됩니다.
