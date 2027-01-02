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

## 화면

디자인 기준은 [DESIGN.md](DESIGN.md)입니다. 색, 글자, 모서리, 움직임, 문구(해요체)를 바꿀 때 먼저 확인하세요.

- `app/static/style.css`: 공통 토큰과 버튼, 입력창, 요청문 카드, 메뉴, 대화상자. 색은 맨 위의 역할 이름으로만 씁니다.
- `app/static/chat.css`, `chat.js`: 시작 화면(`#/`)과 작업 화면(`#/w/<id>`). 작업 화면은 왼쪽이 대화, 오른쪽이 요청문 문서이고, 1023px 이하에서는 둘을 전환해서 봅니다.
- 답변 속 코드 블록은 요청문 버전으로 모읍니다. 언어가 붙은 블록(`js` 등)은 코드로 보고 대화에 그대로 둡니다.
- 마지막 답변의 번호 목록에서 물음표가 있는 항목마다 답 칸이 붙습니다.
- `app/static/compare.css`, `app/local_pages/`: 모델 비교 화면(로컬 전용). 빠른 비교는 왼쪽 설정과 오른쪽 결과, 평가는 왼쪽 단계 메뉴와 오른쪽 작업 공간으로 나뉩니다.
- `app/static/fonts/`: Pretendard 1.3.9(SIL OFL 1.1). Toss Product Sans는 이용 허락이 없어 쓰지 않습니다. CSP가 외부 자원을 막으므로 직접 제공합니다.
- 아이콘은 Lucide(ISC)이며 `common.js`의 `ICONS`에 있습니다.

## 설정

| 변수 | 값 | 설명 |
| --- | --- | --- |
| `LLM_MODE` | `mock`(기본), `live` | `live`일 때만 OpenRouter를 호출하며 비용이 발생합니다. |
| `CHAT_MODEL` | `deepseek/deepseek-v4-flash`(기본) | 대화 화면에서 쓸 모델. `app/config.py`의 `MODELS`에 있는 이름만 되며, 틀리면 서버가 시작하지 않습니다. 바꾼 뒤에는 서버를 다시 켜거나 다시 배포해야 합니다. |
| `APP_ENV` | `local` | 지정하지 않으면 배포 환경으로 보고 비교 화면과 API를 404로 막습니다. 배포할 때는 지정하지 마세요. |
| `OPENROUTER_API_KEY` | | `.env` 또는 서버 환경 변수. 서버에서 호출 직전에만 읽습니다. |

모의 모드에서 질문에 `[오류]`나 `[오류:mistral]`을 넣으면 오류 화면을 확인할 수 있습니다.

## 평가 (로컬 전용)

비교 화면의 **평가** 탭에서 문항을 저장하고, 모델과 프롬프트 버전을 골라 일괄 실행합니다.

- 평가셋은 여러 개 만들 수 있고, 만들기·복제·이름 변경·삭제는 평가셋 옆 `⋯` 메뉴에서 합니다. 평가셋을 삭제해도 실행 결과는 남습니다.
- 평가셋은 `local_data/datasets/`에 하나당 파일 하나로, 결과는 `local_data/runs/`에 저장되며 git과 배포에서 제외됩니다.
- 예전 `local_data/dataset.json`은 처음 한 번 '기본 평가셋'으로 복사되고, 그 뒤로는 쓰이지 않습니다.
- 기대 행동과 실패 기준은 모델에 보내지 않습니다. 판정은 직접 선택합니다.
- 결과마다 당시의 문항과 프롬프트를 함께 저장합니다. v2를 고치면 버전 옆 `#` 값이 달라집니다.
- 토큰과 비용은 OpenRouter 응답의 `usage`에서만 가져오고, 없으면 '확인 불가'로 표시합니다.
- 평가 화면에서 고칠 수 있는 것은 v2(`prompts/v2.txt`)뿐입니다. 대화 화면은 v3를 쓰며(`app/config.py`의 `PROMPT_VERSION`), v3는 `prompts/v3.txt`를 직접 고친 뒤 서버를 다시 켜야 대화에 적용됩니다.

## 웹 검색

대화 화면에서는 서버가 항상 `openrouter:web_search`를 붙이며, 검색할지는 모델이 정합니다. 비교와 평가에는 쓰지 않습니다.
엔진은 Exa로 고정했고 요청당 검색 결과는 최대 10건입니다(`app/llm.py`의 `WEB_SEARCH`). 검색 비용은 별도입니다.
답변 아래의 검색 여부는 API의 `usage.server_tool_use_details`, 출처는 `annotations`에서만 가져옵니다.
기록이 없으면 '확인 불가'로 표시합니다. 모의 모드에서는 질문에 `[기록없음]`을 넣어 확인할 수 있습니다.

시스템 프롬프트는 `prompts/v3.txt` 뒤에 공통 가이드 `prompts/guide.txt`를 이어 붙인 것입니다. 가이드는 대화, 빠른 비교, 평가에서 어느 버전을 쓰든 항상 붙고, 고친 뒤 대화 화면에 반영하려면 서버를 다시 켜야 합니다.
`v1.txt`와 `v2.txt`는 비교용으로 남겨 둡니다. v3는 v2에 수치 구체화 규칙과 질문 기준(개수 제한 없이, 답에 따라 결과가 크게 달라지고 추천값으로 대신하기 어려운 것만 묻기)을 더한 것입니다. 쓸 버전은 `app/config.py`의 `PROMPT_VERSION`에서 정합니다.

대화 기록은 사용자의 브라우저(localStorage)에만 저장됩니다.
