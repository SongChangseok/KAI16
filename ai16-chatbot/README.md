# 다중 LLM 챗봇

OpenRouter 모델과 대화하는 웹 챗봇입니다. FastAPI가 화면과 API를 함께 제공하며, 프론트엔드는 빌드가 필요 없는 HTML·CSS·JavaScript입니다.

## 로컬 실행 (Windows PowerShell)

`.env`에 `OPENROUTER_API_KEY=` 값을 넣고 이 폴더에서 실행합니다.

```powershell
py -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m uvicorn main:app --reload --port 8000
```

<http://localhost:8000>을 엽니다. `.env`를 바꾸면 서버를 다시 시작합니다.

macOS·Linux에서는 `python3 -m venv .venv`로 만들고 `.venv/bin/python`을 사용합니다.

## Vercel 배포

1. GitHub 저장소를 Vercel로 가져오고 **Root Directory**를 `ai16-chatbot`으로 지정합니다. Framework Preset은 FastAPI입니다.
2. **Production** 환경 변수에 `OPENROUTER_API_KEY`를 등록합니다. `.env`는 올리지 않습니다.
3. 배포한 뒤 시크릿 창에서 Production 도메인이 로그인 없이 열리는지 확인합니다.

CLI를 쓴다면 이 폴더에서 `npx vercel`로 프로젝트를 연결하고, 환경 변수를 등록한 뒤 `npx vercel --prod`를 실행합니다.

## 모델 추가

`main.py`의 `MODEL_IDS`에 OpenRouter 모델 ID를 추가합니다. 이름과 지원 옵션은 OpenRouter에서 조회하며, 지원하지 않는 옵션은 화면에서 비활성화되고 요청에서도 빠집니다.

## 알아둘 점

- 대화는 각 브라우저의 localStorage에만 저장됩니다. 다른 기기와 동기화되지 않습니다.
- 공개 URL의 모든 이용자가 같은 키의 한도를 함께 씁니다. 앱에는 이용자별 호출 제한이 없으므로 OpenRouter에서 키의 Credit limit을 설정하세요.
- 요청당 상한(출력 8,192토큰, 대화 전체 60,000자 등)은 `main.py` 위쪽에서 바꿉니다.
- 추론을 끌 수 있는 모델은 끄고, 끌 수 없는 모델은 가능하면 가장 낮은 `low` 강도로 호출합니다. 추론 토큰이 최대 출력 토큰을 소모해 답변이 잘리는 일을 줄이기 위해서입니다.

## 테스트

```powershell
.\.venv\Scripts\python -m pip install -r requirements-dev.txt
.\.venv\Scripts\python -m pytest
```

OpenRouter를 가짜 응답으로 대체하므로 키와 비용이 들지 않습니다.
