# Claude Code 구현 가이드

## AI Meeting Notes → Notion Editor

---

## 0. Claude Code 활용 전략

### 핵심 원칙

Claude Code는 터미널 기반 에이전틱 코딩 도구로, 파일 읽기/쓰기, 명령 실행, 반복적 빌드가 가능하다. 이 프로젝트처럼 여러 레이어가 얽힌 시스템을 구현할 때, 다음 전략이 효과적이다:

1. **한 번에 하나의 레이어/모듈만 구현하라** — "전체를 만들어줘"는 실패한다
2. **각 프롬프트는 명확한 입력/출력을 정의하라** — "~를 만들어줘"보다 "~를 입력받아 ~를 반환하는 ~를 만들어줘"
3. **작동하는 최소 단위를 먼저 만들고 확장하라** — PoC → MVP → 기능 추가 순서
4. **이전 단계의 결과물을 컨텍스트로 제공하라** — "방금 만든 X를 사용해서 Y를 만들어줘"
5. **테스트 가능한 중간 결과물을 요구하라** — "실행해서 확인할 수 있게 해줘"

### 프로젝트 구조 (모노레포)

```
meeting-notion/
├── packages/
│   ├── extension/          # Chrome Extension (Manifest V3)
│   │   ├── src/
│   │   │   ├── background/     # Service Worker
│   │   │   ├── sidepanel/      # Side Panel UI (React)
│   │   │   ├── content/        # Content Script
│   │   │   ├── offscreen/      # Offscreen Document (오디오)
│   │   │   └── shared/         # 확장 내 공유 타입/유틸
│   │   ├── manifest.json
│   │   └── vite.config.ts
│   ├── server/             # Backend (Node.js)
│   │   ├── src/
│   │   │   ├── routes/
│   │   │   ├── services/
│   │   │   │   ├── transcription/  # Deepgram 연동
│   │   │   │   ├── ai/            # Claude API Agent
│   │   │   │   ├── notion/        # Notion API 래퍼
│   │   │   │   └── queue/         # BullMQ 작업 큐
│   │   │   └── lib/
│   │   └── package.json
│   └── shared/             # 공유 타입, 상수
│       ├── src/
│       │   ├── types/
│       │   └── constants/
│       └── package.json
├── pnpm-workspace.yaml
├── tsconfig.json
└── package.json
```

### CLAUDE.md 작성 (프로젝트 컨텍스트 파일)

Claude Code는 프로젝트 루트의 `CLAUDE.md`를 자동으로 읽는다. 이 파일에 프로젝트 컨텍스트를 정의하면 모든 세션에서 일관된 결과를 얻을 수 있다.

```markdown
# CLAUDE.md

## 프로젝트 개요
AI 회의 녹음 → 실시간 전사 → Notion 자동 문서화 Chrome Extension + Backend

## 기술 스택
- 모노레포: pnpm workspace
- Extension: Manifest V3, React 19, Vite, TypeScript, Zustand, TailwindCSS 4
- Backend: Node.js 22, Hono, WebSocket (ws), BullMQ, Redis
- 외부 API: Deepgram Nova-3 (STT), Anthropic Claude API (AI), Notion API v2026-03-11
- 공통: TypeScript 5.x strict mode

## 코딩 컨벤션
- 함수형 스타일 선호, class 최소화
- 에러 처리: Result 패턴 (throw 대신 { ok, error } 반환)
- 환경변수: .env 파일, zod로 검증
- 로깅: pino
- 테스트: vitest

## Notion API 핵심
- Markdown API (POST /v1/pages에 markdown 필드)로 페이지 콘텐츠 생성
- REST API로 DB 레코드 CRUD
- Rate limit: 180 req/min → BullMQ로 큐잉
- Notion-Version: 2026-03-11

## Notion API 2026-03-11 Breaking Changes (중요)
- 블록 삽입: `after` 파라미터 → `position` 객체 (type: after_block/start/end)
- 삭제 상태: `archived` → `in_trash` (응답/요청 모두)
- 전사 블록: `transcription` → `meeting_notes` 블록 타입 (우리 제품 핵심)
- SDK 사용 시: @notionhq/client v5.12.0+, notionVersion: "2026-03-11"

## 디렉토리 구조
packages/extension - Chrome Extension
packages/server - Backend 서버
packages/shared - 공유 타입/상수
```

---

## Phase 0: 프로젝트 초기 설정 + 기술 검증

### 프롬프트 0-1: 모노레포 초기화

```
pnpm workspace 기반 TypeScript 모노레포를 초기화해줘.

구조:
- packages/extension: Chrome Extension (Manifest V3)
- packages/server: Node.js 백엔드
- packages/shared: 공유 타입

요구사항:
- pnpm-workspace.yaml 설정
- 루트 tsconfig.json (strict mode, paths alias)
- 각 패키지별 tsconfig.json (shared를 참조)
- 루트 package.json에 dev/build 스크립트
- .env.example 파일 (DEEPGRAM_API_KEY, ANTHROPIC_API_KEY, NOTION_CLIENT_ID, NOTION_CLIENT_SECRET, REDIS_URL)
- .gitignore

Extension은 아직 빈 프로젝트로 두고, server도 기본 "hello world" 수준으로.
shared에는 빈 types/index.ts만 만들어줘.
```

### 프롬프트 0-2: PoC — Deepgram 실시간 전사

```
packages/server에 Deepgram 실시간 전사 PoC를 만들어줘.

구현할 것:
1. 간단한 WebSocket 서버 (ws 라이브러리, 포트 3001)
2. 클라이언트가 WebSocket으로 연결하면:
   - Deepgram WebSocket에도 연결 (wss://api.deepgram.com/v1/listen)
   - 설정: model=nova-3, language=ko, punctuate=true, diarize=true, encoding=linear16, sample_rate=16000
3. 클라이언트에서 오디오 청크가 오면 → Deepgram으로 전달
4. Deepgram에서 전사 결과가 오면 → 클라이언트로 전달
5. 연결 종료 시 정리

테스트용으로 Node.js 스크립트도 만들어줘:
- 마이크에서 오디오를 캡처해서 WebSocket으로 보내는 테스트 클라이언트
- (node-record-lpcm16 또는 sox 사용)
- 전사 결과를 콘솔에 출력

환경변수: DEEPGRAM_API_KEY

실행해서 마이크로 한국어를 말하면 전사가 출력되는지 확인해줘.
```

### 프롬프트 0-3: PoC — Notion Markdown API 페이지 생성

```
packages/server에 Notion API PoC를 만들어줘.

구현할 것:
1. src/services/notion/client.ts
   - Notion API 클라이언트 (fetch 기반, 직접 구현 — SDK 없이)
   - 공통 헤더 설정 (Authorization, Notion-Version: 2026-03-11, Content-Type)
   - rate limit 재시도 (429 응답 시 Retry-After 헤더 존중)

2. src/services/notion/pages.ts
   - createPageWithMarkdown(parentPageId, title, markdown): 마크다운으로 페이지 생성
   - updatePageMarkdown(pageId, search, newContent): 검색-치환으로 콘텐츠 업데이트
   - replacePageMarkdown(pageId, markdown): 전체 콘텐츠 교체

3. src/services/notion/databases.ts
   - queryDatabase(databaseId, filter): DB 쿼리
   - createDatabaseItem(databaseId, properties): 새 레코드 생성
   - updateDatabaseItem(pageId, properties): 레코드 속성 업데이트

4. 테스트 스크립트 (scripts/test-notion.ts):
   - 지정한 부모 페이지 아래에 "테스트 회의록 - {날짜}" 페이지를 마크다운으로 생성
   - 마크다운 내용: 제목, 참석자 목록, 논의사항, 액션 아이템 테이블
   - 생성 후 해당 페이지에 새 섹션을 추가 (update_content)
   - 콘솔에 생성된 페이지 URL 출력

환경변수: NOTION_API_KEY, NOTION_TEST_PAGE_ID

주의: Notion Markdown API는 2025-09-03 버전부터 지원.
POST /v1/pages에 children 대신 markdown 필드 사용.
PATCH /v1/pages/:id/markdown로 업데이트.
요청 본문의 마크다운에서 줄바꿈은 실제 \n 문자로 인코딩해야 함.

2026-03-11 Breaking Changes 반드시 반영:
- 블록 삽입 시 `after` 대신 `position` 객체 사용: { "position": { "type": "end" } }
- 응답에서 `archived` 대신 `in_trash` 필드 사용
- `transcription` 블록 타입은 `meeting_notes`로 변경됨 — 회의 전사 블록에 활용
- 페이지 삭제(휴지통) 시: { "in_trash": true } (archived 아님)
```

### 프롬프트 0-4: PoC — Claude API Tool Use로 전사→구조화

```
packages/server에 Claude API를 활용한 회의 전사 구조화 PoC를 만들어줘.

구현할 것:
1. src/services/ai/agent.ts
   - Anthropic SDK (@anthropic-ai/sdk) 사용
   - 모델: claude-sonnet-4-20250514

2. Tool 정의 (3개):
   a) create_meeting_note: 회의록 페이지 생성
      - 입력: title, attendees[], summary, sections[{heading, content_markdown}]
   b) update_kanban_status: 칸반보드 상태 변경
      - 입력: item_title, old_status, new_status, assignee
   c) add_action_item: 액션 아이템 등록
      - 입력: title, assignee, due_date, priority

3. 시스템 프롬프트:
   - "너는 스타트업 주간회의의 AI 비서다"
   - "전사 텍스트를 분석하여 적절한 도구를 호출하라"
   - "한국어 전사 텍스트를 처리한다"
   - 워크스페이스 매핑 정보 포함 (DB 이름, 필드 구조 등)

4. 테스트 스크립트 (scripts/test-ai-agent.ts):
   - 아래 샘플 전사 텍스트를 입력으로 제공
   - Claude가 어떤 tool을 호출하는지 출력
   - tool 호출 결과를 예쁘게 포맷팅해서 콘솔에 표시

샘플 전사 텍스트:
"""
김철수: 안녕하세요, 오늘 주간 회의 시작하겠습니다. 참석자는 저 김철수, 이영희, 박민수입니다.
이영희: 네, 안녕하세요.
박민수: 안녕하세요.
김철수: 먼저 스프린트 3 진행상황부터 봐볼까요. 이영희님, 대시보드 어떻게 되고 있나요?
이영희: 대시보드 와이어프레임은 확정했고요, 지금 차트 컴포넌트 개발 중입니다. 이번 주 금요일까지는 완료할 수 있을 것 같아요.
김철수: 좋습니다. 저는 로그인 기능 기본 구현 완료했고, OAuth 소셜 로그인만 남았습니다. 수요일까지 끝내겠습니다.
박민수: QA 쪽은 테스트 시나리오 작성 중인데, 목요일까지 완료하겠습니다.
김철수: 네, 그러면 릴리즈 일정은 3월 28일 목표로 하고, QA 기간은 24일부터 27일로 잡겠습니다.
이영희: 아, 그리고 유저 인터뷰 공유드릴게요. 지금까지 5명 완료했고 3명 더 남았어요. 주요 피드백은 온보딩 플로우를 좀 더 단순화해달라는 거였어요.
"""

환경변수: ANTHROPIC_API_KEY

이 테스트에서는 실제 Notion API를 호출하지 않고, tool 호출 내용만 확인한다.
```

### 프롬프트 0-5: PoC 통합 테스트

```
지금까지 만든 3개 PoC (Deepgram 전사, Notion API, Claude AI Agent)를 
연결하는 통합 테스트 스크립트를 만들어줘.

scripts/test-integration.ts:

흐름:
1. 하드코딩된 샘플 전사 텍스트를 Claude AI Agent에 전달
2. Claude가 반환한 tool 호출들을 순서대로 실행:
   - create_meeting_note → Notion 페이지 생성 (마크다운 API)
   - update_kanban_status → Notion DB 쿼리 + 상태 업데이트
   - add_action_item → Notion DB에 레코드 추가
3. 각 단계의 결과를 콘솔에 출력
4. 최종 생성된 Notion 페이지 URL 출력

환경변수 필요:
- ANTHROPIC_API_KEY
- NOTION_API_KEY
- NOTION_PARENT_PAGE_ID (회의록이 생성될 부모 페이지)
- NOTION_KANBAN_DB_ID (스프린트 보드 DB)
- NOTION_ACTION_ITEMS_DB_ID (액션 아이템 DB)

에러 핸들링:
- 각 단계에서 실패해도 다음 단계를 시도
- 모든 에러를 수집해서 마지막에 요약 출력

이 스크립트가 성공적으로 실행되면 Phase 0 기술 검증 완료.
```

---

## Phase 1: MVP — Chrome Extension + 회의 후 일괄 처리

### 프롬프트 1-1: Chrome Extension 기본 구조

```
packages/extension에 Chrome Extension Manifest V3 프로젝트를 설정해줘.

빌드: Vite + @crxjs/vite-plugin (또는 WXT)
UI: React 19 + TailwindCSS 4
상태: Zustand

구조:
1. manifest.json:
   - name: "Meeting Notes for Notion"
   - permissions: ["sidePanel", "offscreen", "storage", "identity"]
   - host_permissions: ["https://api.notion.com/*"]
   - side_panel: { default_path: "sidepanel.html" }
   - background: { service_worker: "src/background/index.ts" }
   - content_scripts: [{ matches: ["*://*.notion.so/*"], js: ["src/content/index.ts"] }]

2. src/background/index.ts (Service Worker):
   - Side Panel 열기/닫기 토글
   - 메시지 라우팅 허브 (content script ↔ side panel ↔ offscreen)
   - chrome.runtime.onMessage 핸들러

3. src/sidepanel/App.tsx:
   - 기본 레이아웃만: 상단 녹음 버튼, 하단 빈 전사 영역
   - "녹음 시작" 버튼 클릭 시 콘솔에 로그만 출력
   - TailwindCSS로 기본 스타일링

4. src/content/index.ts:
   - 현재 Notion 페이지 URL에서 page_id 추출
   - 추출한 page_id를 background로 전달

빌드 후 chrome://extensions에서 로드해서
Side Panel이 열리고 Notion 페이지에서 page_id가 추출되는지 확인해줘.

주의: WXT를 사용할 경우 wxt.dev 문서를 참조.
Vite 빌드가 manifest.json을 올바르게 처리하는지 확인.
```

### 프롬프트 1-2: Offscreen Document 오디오 캡처

```
packages/extension에 Offscreen Document를 추가해서
마이크 오디오를 캡처하고 WebSocket으로 서버에 전송하는 기능을 만들어줘.

구현:
1. src/offscreen/offscreen.html + offscreen.ts:
   - chrome.runtime.onMessage로 "start-recording" / "stop-recording" 수신
   - start 시:
     a) navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 16000, channelCount: 1 } })
     b) AudioContext + AudioWorkletNode로 PCM linear16 인코딩
        (또는 ScriptProcessorNode — AudioWorklet이 Offscreen에서 안 되면)
     c) WebSocket 연결 (서버 ws://localhost:3001)
     d) 250ms 간격으로 오디오 청크를 WebSocket으로 전송
   - stop 시:
     a) MediaStream 정지
     b) WebSocket 닫기

2. src/background/index.ts 수정:
   - "start-recording" 메시지 수신 시:
     a) chrome.offscreen.createDocument()로 offscreen 생성
     b) offscreen에 "start-recording" 메시지 전달
   - "stop-recording" 메시지 수신 시:
     a) offscreen에 "stop-recording" 전달
     b) offscreen document 닫기

3. src/sidepanel/App.tsx 수정:
   - "녹음 시작" 버튼 → background에 "start-recording" 메시지
   - "녹음 중지" 버튼 → background에 "stop-recording" 메시지
   - 녹음 중 경과 시간 표시 (타이머)

4. AudioWorklet Processor (src/offscreen/audio-processor.ts):
   - Float32 → Int16 PCM 변환
   - 버퍼링 후 일정 크기마다 메인 스레드로 전달

테스트: Extension을 로드하고 녹음 시작 → 서버의 WebSocket에 오디오 데이터가 도착하는지 확인.
서버 쪽은 Phase 0에서 만든 Deepgram 프록시 서버를 사용.

주의사항:
- Offscreen Document에서 AudioWorklet이 지원되지 않을 수 있음. 
  안 되면 ScriptProcessorNode (deprecated지만 동작함)으로 폴백.
- chrome.offscreen.createDocument의 reasons에 AUDIO_PLAYBACK 사용
- Offscreen Document는 한 번에 하나만 존재 가능
```

### 프롬프트 1-3: 실시간 전사 UI

```
Side Panel에 실시간 전사 텍스트를 표시하는 UI를 만들어줘.

수정할 파일들:

1. packages/server의 WebSocket 서버 수정:
   - Deepgram에서 받은 전사 결과를 클라이언트로 전달할 때 포맷:
     {
       type: "transcript",
       is_final: boolean,
       speaker: number,
       text: string,
       timestamp: number,
       confidence: number
     }

2. packages/shared/src/types/transcript.ts:
   - TranscriptSegment 타입 정의
   - WebSocketMessage 유니온 타입 (transcript | status | error)

3. packages/extension/src/offscreen/offscreen.ts 수정:
   - 서버에서 전사 결과가 오면 chrome.runtime.sendMessage로 background에 전달
   - background가 side panel로 릴레이

4. packages/extension/src/sidepanel/App.tsx:
   - Zustand store (useTranscriptStore):
     - segments: TranscriptSegment[]
     - isRecording: boolean
     - elapsed: number
     - addSegment / updateLastSegment (is_final 여부에 따라)
   
   - UI:
     - 상단: 녹음 상태 표시 (빨간 점 + 경과 시간), 일시정지/종료 버튼
     - 중앙: 전사 텍스트 스크롤 영역
       - 각 세그먼트: 화자 색상 뱃지 + 타임스탬프 + 텍스트
       - is_final=false인 중간 결과는 회색 이탤릭으로 표시
       - 새 세그먼트 추가 시 자동 스크롤
     - 하단: "회의 종료 & 노션에 저장" 버튼 (녹음 중지 + AI 처리 트리거)

디자인:
- 깔끔하고 미니멀한 UI, Notion의 디자인 언어 참고
- 화자별 색상: Speaker 0 = blue, Speaker 1 = green, Speaker 2 = purple, ...
- 다크모드 지원 (prefers-color-scheme)
- Side Panel 너비(~360px)에 최적화

빌드 후 Extension에서 녹음 시작 → 한국어로 말하면 
Side Panel에 실시간으로 전사가 표시되는지 확인해줘.
```

### 프롬프트 1-4: 회의 종료 후 일괄 처리

```
"회의 종료" 버튼을 누르면 축적된 전사 텍스트를 서버로 보내고,
서버가 Claude AI로 구조화한 후 Notion에 회의록을 생성하는 흐름을 구현해줘.

1. packages/extension/src/sidepanel/App.tsx:
   - "회의 종료 & 노션에 저장" 버튼 클릭 시:
     a) 녹음 중지
     b) 전체 전사 텍스트를 HTTP POST로 서버에 전송
        POST /api/meetings/process
        body: { transcriptSegments, notionPageId, workspaceConfig }
     c) 로딩 UI 표시 ("AI가 회의록을 생성하고 있습니다...")
     d) 서버 응답 수신 후 결과 표시 (생성된 페이지 링크)

2. packages/server/src/routes/meetings.ts:
   - POST /api/meetings/process
   - 흐름:
     a) 전사 세그먼트들을 하나의 텍스트로 합침 (화자 라벨 포함)
     b) Claude AI Agent에 전달 (Phase 0에서 만든 agent.ts 활용)
     c) Claude가 반환한 tool 호출들을 순서대로 실행
     d) 각 tool 호출을 Notion API로 변환:
        - create_meeting_note → createPageWithMarkdown()
        - update_kanban_status → queryDatabase() + updateDatabaseItem()
        - add_action_item → createDatabaseItem()
     e) 결과 반환: { pageUrl, actions: [{type, status, detail}] }

3. packages/server/src/services/ai/agent.ts 수정:
   - processTranscript(transcript, config) 함수
   - config에 워크스페이스 매핑 정보 포함:
     { parentPageId, kanbanDbId, actionItemsDbId, teamMembers }
   - tool 호출 실행 로직을 별도 함수로 분리
   - 여러 tool 호출이 있을 때 순차 실행

4. packages/server/src/services/notion/executor.ts:
   - executeNotionAction(action, config): tool 호출 → Notion API 매핑
   - 에러 시 retry (최대 3회, 지수 백오프)

이 단계가 완료되면 MVP의 핵심 루프가 완성:
녹음 시작 → 실시간 전사 표시 → 회의 종료 → AI 구조화 → Notion 페이지 생성

통합 테스트:
1. Extension에서 녹음 시작
2. 샘플 회의 대화를 마이크로 읽음
3. 회의 종료 버튼 클릭
4. Notion에 회의록 페이지가 생성되었는지 확인
```

### 프롬프트 1-5: Notion OAuth 인증

```
유저가 Extension에서 Notion 계정을 연결하는 OAuth 2.0 흐름을 구현해줘.

1. Notion Integration 설정 (수동):
   - notion.so/profile/integrations에서 Public Integration 생성
   - Redirect URI: https://{서버도메인}/auth/notion/callback
   - 필요한 Capabilities: Read content, Update content, Insert content

2. packages/server/src/routes/auth.ts:
   a) GET /auth/notion/start
      - state 토큰 생성 (CSRF 방지)
      - Notion OAuth URL로 리다이렉트:
        https://api.notion.com/v1/oauth/authorize?
        client_id={}&redirect_uri={}&response_type=code&state={}&owner=user
   
   b) GET /auth/notion/callback
      - code와 state 검증
      - POST https://api.notion.com/v1/oauth/token으로 access_token 교환
      - access_token을 DB에 저장 (userId와 매핑)
      - Extension으로 리다이렉트 (chrome-extension://{id}/auth-success.html)
   
   c) GET /auth/notion/status
      - JWT 기반 인증 확인
      - Notion 연결 상태 반환

3. packages/extension:
   a) src/sidepanel/components/NotionConnect.tsx:
      - "Notion 연결" 버튼
      - 클릭 시 chrome.identity.launchWebAuthFlow 또는 새 탭 열기
      - 연결 완료 후 연결된 워크스페이스 이름 표시
   
   b) auth-success.html:
      - OAuth 콜백 후 돌아오는 페이지
      - 자동으로 Side Panel에 성공 메시지 전달

4. packages/server/src/middleware/auth.ts:
   - JWT 검증 미들웨어
   - 요청에서 userId 추출 → DB에서 Notion access_token 조회

개발 중에는 간단하게: 
- 서버 .env에 NOTION_API_KEY를 직접 넣고 사용
- OAuth는 별도 플래그(USE_OAUTH=true)로 토글
```

### 프롬프트 1-6: 워크스페이스 매핑 설정 UI

```
유저가 자신의 Notion 워크스페이스 구조를 Extension에 매핑하는 설정 UI를 만들어줘.

1. packages/server/src/routes/workspace.ts:
   a) GET /api/workspace/scan
      - 유저의 Notion 워크스페이스를 스캔
      - Notion Search API로 주요 페이지와 DB 목록 조회
      - 각 DB의 속성(properties) 스키마 조회
      - 결과: { pages: [...], databases: [...] }
   
   b) POST /api/workspace/config
      - 유저의 매핑 설정 저장
      - body: {
          meetingNotesParentId: string,     // 회의록 상위 페이지
          kanbanDbId: string | null,        // 칸반보드 DB (선택)
          actionItemsDbId: string | null,   // 액션아이템 DB (선택)
          teamMembers: {name, notionUserId}[] // 팀원 매핑 (선택)
        }
   
   c) GET /api/workspace/config
      - 저장된 매핑 설정 조회

2. packages/extension/src/sidepanel/pages/Settings.tsx:
   - 라우팅: 메인 화면(녹음) ↔ 설정 화면 전환 (Zustand 또는 간단한 상태)
   
   - 설정 UI:
     a) "워크스페이스 스캔" 버튼 → 로딩 → 결과 표시
     b) 드롭다운 선택:
        - "회의록 저장 위치": 페이지 목록에서 선택
        - "스프린트 보드 (선택)": DB 목록에서 선택 → 선택 시 속성 미리보기
        - "액션 아이템 DB (선택)": DB 목록에서 선택
     c) 팀원 매핑:
        - Notion 워크스페이스의 유저 목록 조회
        - 이름 매칭 (전사에서 나오는 이름 ↔ Notion 유저)
     d) "저장" 버튼

   - 디자인: 카드 기반 레이아웃, 각 설정 항목이 카드 하나
   - Side Panel 너비(~360px)에 맞는 컴팩트한 디자인

3. packages/shared/src/types/workspace.ts:
   - WorkspaceConfig 타입
   - NotionPage, NotionDatabase, NotionDatabaseProperty 타입
```

---

## Phase 2: 실시간 처리

### 프롬프트 2-1: 전사 버퍼 + 실시간 분류기

```
회의 중 실시간으로 전사를 분석하는 2단계 AI 처리 파이프라인을 구현해줘.

1. packages/server/src/services/ai/classifier.ts (Stage 1 - 실시간 분류기):
   - 모델: claude-haiku-4-5-20251001 (빠르고 저렴)
   - 5초마다 최근 전사 청크를 분석
   - 이벤트 타입 분류:
     enum MeetingEventType {
       STATUS_UPDATE,    // "~ 완료했습니다", "~ 진행 중입니다"
       ACTION_ITEM,      // "~까지 ~하겠습니다", "~ 해주세요"
       SCHEDULE,         // 날짜/기한 언급
       ATTENDEE,         // 참석자 언급
       DISCUSSION,       // 일반 논의
       REFERENCE,        // 다른 문서/DB 참조
       NO_ACTION         // 무관한 발화
     }
   - 출력: { type, confidence, extractedData, rawText }
   - confidence가 0.7 미만이면 DISCUSSION으로 분류

2. packages/server/src/services/ai/structurer.ts (Stage 2 - 구조화 에이전트):
   - 모델: claude-sonnet-4-20250514
   - 2분마다 축적된 이벤트를 배치 처리
   - 입력: 분류된 이벤트 목록 + 워크스페이스 구성 + 현재 회의록 상태
   - Tool Use로 Notion 작업 생성 (기존 agent.ts의 tool 정의 활용)
   - 출력: Notion API 작업 목록

3. packages/server/src/services/transcription/buffer.ts:
   - TranscriptBuffer 클래스:
     - 전사 세그먼트 축적
     - 최근 N초(30초) 컨텍스트 윈도우 유지
     - 5초마다 classifier에 최신 청크 전달
     - 2분마다 structurer에 축적된 이벤트 전달
     - flush(): 회의 종료 시 남은 이벤트 모두 처리

4. 기존 WebSocket 서버 수정:
   - 세션별 TranscriptBuffer 인스턴스 관리
   - Deepgram 전사 결과 → 버퍼에 축적 + 클라이언트에 전달 (병렬)
   - 분류기 이벤트 감지 시 클라이언트에도 전달 (UI 표시용)

테스트: 녹음 중에 "다음주 수요일까지 API 문서 작성해주세요"라고 말하면,
5초 이내에 ACTION_ITEM 이벤트가 감지되고 클라이언트에 전달되는지 확인.
```

### 프롬프트 2-2: 감지된 항목 확인 UI

```
AI가 실시간으로 감지한 항목(액션아이템, 상태변경 등)을 
Side Panel에 표시하고, 유저가 확인/수정/무시할 수 있는 UI를 만들어줘.

1. packages/shared/src/types/events.ts:
   - MeetingEvent 타입 (classifier 출력 형태)
   - EventAction: 'confirm' | 'edit' | 'dismiss'

2. packages/extension/src/sidepanel/components/EventCard.tsx:
   - 감지된 이벤트를 카드 형태로 표시
   - 이벤트 타입별 아이콘과 색상:
     - ACTION_ITEM: ✅ 초록색 — "액션: {제목}" / "담당: {이름} | 기한: {날짜}"
     - STATUS_UPDATE: 📊 파란색 — "상태변경: {항목}" / "{이전} → {이후}"
     - SCHEDULE: 📅 보라색 — "일정: {내용}" / "{날짜}"
   - 3개 버튼: [확인] [수정] [무시]
   - [수정] 클릭 시 인라인 편집 모드 (텍스트 필드로 전환)

3. packages/extension/src/sidepanel/App.tsx 수정:
   - 전사 영역과 이벤트 영역을 탭 또는 분할로 표시
   - 레이아웃 옵션 A: 상단 전사 (60%) + 하단 이벤트 (40%)
   - 레이아웃 옵션 B: 탭 전환 [전사] [감지 항목]
   - → A를 기본으로 구현, 접을 수 있게

4. packages/extension/src/sidepanel/stores/eventStore.ts:
   - pendingEvents: MeetingEvent[] (확인 대기 중)
   - confirmedEvents: MeetingEvent[] (확인됨)
   - dismissedEvents: MeetingEvent[] (무시됨)
   - confirmEvent(id) / editEvent(id, data) / dismissEvent(id)

5. 서버→클라이언트 이벤트 전달:
   - WebSocket 메시지 타입 추가: { type: "meeting_event", event: MeetingEvent }
   - Offscreen → Background → SidePanel 릴레이

6. 자동 모드 토글:
   - 설정에서 "자동 모드" ON/OFF
   - ON: 감지된 항목을 자동으로 Notion에 반영 (확인 건너뜀)
   - OFF: 모든 항목을 유저가 확인해야 반영 (기본값)

디자인: 이벤트 카드는 작고 컴팩트하게. 
알림처럼 아래에서 위로 쌓이는 느낌.
확인되면 체크마크와 함께 페이드아웃.
```

### 프롬프트 2-3: Notion 실시간 업데이트 + 작업 큐

```
확인된 이벤트를 실시간으로 Notion에 반영하는 시스템을 구현해줘.

1. packages/server/src/services/queue/notionQueue.ts:
   - BullMQ 기반 작업 큐
   - Redis 연결 (환경변수 REDIS_URL)
   - 큐 이름: "notion-updates"
   - 작업 타입:
     a) create-page: 마크다운으로 페이지 생성
     b) update-page: 마크다운 업데이트 (search & replace)
     c) create-db-item: DB 레코드 생성
     d) update-db-item: DB 레코드 업데이트
   - 설정:
     - concurrency: 2 (동시 2개까지)
     - rate limit: { max: 3, duration: 1000 } (초당 3개 = Notion 제한)
     - 실패 시 재시도: 3회, 지수 백오프
     - 완료/실패 이벤트를 WebSocket으로 클라이언트에 전달

2. packages/server/src/services/queue/worker.ts:
   - BullMQ Worker
   - 각 작업 타입별 핸들러:
     - create-page → notion/pages.ts의 createPageWithMarkdown
     - update-page → notion/pages.ts의 updatePageMarkdown
     - create-db-item → notion/databases.ts의 createDatabaseItem
     - update-db-item → notion/databases.ts의 updateDatabaseItem
   - 429 (rate limit) 응답 시 Retry-After만큼 대기 후 재시도

3. packages/server/src/services/notion/executor.ts 수정:
   - 직접 실행 대신 큐에 작업 추가
   - 작업 우선순위: 페이지 생성 > 콘텐츠 업데이트 > DB 업데이트

4. 회의 진행 중 실시간 회의록 업데이트:
   - 회의 시작 시 빈 회의록 페이지 생성 (제목 + 기본 템플릿)
   - 2분마다 structurer가 생성한 콘텐츠로 회의록 업데이트
   - 마크다운 update_content API의 search & replace 활용
   - 회의록 섹션별로 업데이트:
     "## 📋 요약" → 점진적으로 내용 추가
     "## ✅ 액션 아이템" → 새 항목 추가
     "## 🔄 진행상황 업데이트" → 진행상황 갱신

5. 클라이언트에 작업 상태 전달:
   - WebSocket 메시지: { type: "notion_update", status, action, detail }
   - Side Panel에 "Notion 업데이트" 인디케이터 표시
   - 성공: ✅ "회의록 업데이트됨"
   - 실패: ❌ "Notion 업데이트 실패 (재시도 중)"

테스트: Redis 로컬 실행 후, 회의 녹음 중 이벤트 확인 → 
Notion에 실시간으로 반영되는지 확인.
```

### 프롬프트 2-4: 회의 종료 + 최종 정리

```
회의 종료 시 최종 회의록을 정리하고 마무리하는 흐름을 구현해줘.

1. "회의 종료" 버튼 클릭 시 흐름:
   a) 녹음 중지
   b) TranscriptBuffer.flush() — 남은 이벤트 모두 처리
   c) 전체 전사 텍스트를 Claude Sonnet에 전달하여 최종 회의록 생성
      - 실시간 처리와 별도로, 전체 맥락을 보고 최종 정리
      - 빠진 내용 보완, 논의사항 재구성
   d) 최종 회의록으로 Notion 페이지 전체 교체 (replace_content)
   e) 큐의 모든 작업 완료 대기
   f) 결과 요약 표시

2. packages/server/src/routes/meetings.ts 수정:
   - POST /api/meetings/finalize
   - body: { sessionId, fullTranscript, workspaceConfig }
   - 응답: { pageUrl, summary, actions[] }

3. packages/extension/src/sidepanel/pages/Summary.tsx:
   - 회의 종료 후 요약 화면
   - 표시 내용:
     - 회의 시간, 참석자
     - 생성된 회의록 링크 (클릭하면 Notion으로 이동)
     - 수행된 작업 목록:
       "✅ 회의록 페이지 생성됨"
       "✅ 3개 액션 아이템 등록됨"
       "✅ 칸반보드 2개 항목 업데이트됨"
       "❌ 1개 업데이트 실패 (수동 확인 필요)"
   - "새 회의 시작" 버튼

4. 에러 복구:
   - 회의 종료 중 서버 에러 시: 전사 텍스트를 로컬에 저장
   - "다시 시도" 버튼으로 재처리 가능
   - chrome.storage.local에 마지막 세션 백업
```

---

## Phase 3: 고도화 (주요 프롬프트만)

### 프롬프트 3-1: 탭 오디오 캡처 (화상 회의)

```
화상 회의(Google Meet, Zoom Web 등) 시 탭 오디오도 캡처하도록 확장해줘.

구현:
1. manifest.json에 "tabCapture" 권한 추가

2. src/background/index.ts:
   - chrome.tabCapture.getMediaStreamId() 호출
   - 결과 streamId를 offscreen에 전달

3. src/offscreen/offscreen.ts:
   - 탭 오디오 스트림과 마이크 스트림을 AudioContext로 믹싱
   - 두 소스를 각각 GainNode에 연결 → destination으로 합침
   - 믹싱된 스트림을 기존 WebSocket으로 전송

4. Side Panel UI:
   - 오디오 소스 선택 옵션:
     [마이크만] [탭 오디오만] [마이크 + 탭 오디오]
   - 기본값: "마이크 + 탭 오디오" (화상 회의에 최적)

주의: tabCapture는 Service Worker에서만 호출 가능.
streamId를 offscreen에 전달 후, offscreen에서 
navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } } })
로 스트림 획득.
```

### 프롬프트 3-2: 화자 분리 + 팀원 매칭

```
Deepgram의 화자 분리(diarization) 결과를 
설정에서 매핑한 팀원과 연결하는 기능을 만들어줘.

1. 화자 자동 매칭 로직:
   - 회의 시작 후 첫 1분간 각 화자(speaker 0, 1, 2...)의 발화를 수집
   - Claude Haiku에게 발화 패턴과 팀원 목록을 제공하여 매칭 추론
   - "안녕하세요, 김철수입니다" 같은 자기소개를 감지하면 즉시 매핑
   - 매칭 confidence가 낮으면 Side Panel에서 유저에게 확인 요청

2. Side Panel 화자 매핑 UI:
   - 화자별로 최근 발화 샘플 표시
   - "Speaker 0" 옆에 드롭다운: 팀원 목록에서 선택
   - 자동 매칭 결과를 기본값으로 설정, 유저가 수정 가능

3. 전사 텍스트에 실명 반영:
   - 매핑 완료 후 전사에 "Speaker 0" 대신 "김철수" 표시
   - AI Agent에 전달할 때도 실명으로 치환
```

### 프롬프트 3-3: 커스텀 회의록 템플릿

```
유저가 회의록 템플릿을 커스터마이즈할 수 있게 해줘.

1. 기본 제공 템플릿 3종:
   a) 주간 회의: 참석자, 진행상황, 액션아이템, 논의사항
   b) 유저 인터뷰: 인터뷰 대상, 주요 발견, 인사이트, 후속 작업
   c) 브레인스토밍: 주제, 아이디어 목록, 투표 결과, 다음 단계

2. 템플릿 편집 UI:
   - 섹션 추가/삭제/순서변경 (드래그앤드롭)
   - 각 섹션의 마크다운 템플릿 편집
   - 변수: {{date}}, {{attendees}}, {{duration}} 등
   - 미리보기 기능

3. AI Agent 시스템 프롬프트에 선택된 템플릿 구조 반영
```

---

## 실전 팁: Claude Code 사용 시 주의사항

### 1. 프롬프트 작성 팁

```
❌ 나쁜 프롬프트:
"Chrome Extension 만들어줘"

✅ 좋은 프롬프트:
"packages/extension에 Manifest V3 Chrome Extension을 만들어줘.
Side Panel UI는 React 19 + TailwindCSS 4로 구성하고,
manifest.json에 sidePanel, offscreen 권한을 포함해.
빌드는 Vite를 사용하고, 빌드 후 dist/ 폴더에 Extension이 생성되어야 해.
빌드 결과물을 chrome://extensions에서 Load unpacked로 로드했을 때
Side Panel이 열리는지까지 확인해줘."
```

### 2. 에러 발생 시

```
Claude Code가 에러를 만났을 때:
"방금 발생한 에러를 분석해줘. 
에러 메시지를 읽고, 원인을 파악한 후 수정해줘.
수정 후 다시 실행해서 동작하는지 확인해줘."

→ Claude Code는 에러를 보고 자동으로 수정-실행-확인 루프를 돈다.
이 자가 수정 능력이 Claude Code의 가장 큰 강점.
```

### 3. 컨텍스트 유지

```
새 세션에서 이전 작업을 이어갈 때:
"CLAUDE.md를 읽고 현재 프로젝트 상태를 파악해줘.
packages/server/src/services/ 디렉토리 구조를 확인하고,
어떤 서비스들이 구현되어 있는지 요약해줘.
그 다음 [다음 작업]을 진행해줘."
```

### 4. 리팩토링 요청

```
기능 구현 후 리팩토링:
"packages/server/src/services/ai/ 디렉토리의 코드를 리뷰해줘.
- 중복 코드 제거
- 타입 안전성 강화
- 에러 처리 누락된 곳 보완
- 각 함수에 JSDoc 주석 추가
수정 후 기존 테스트가 통과하는지 확인해줘."
```

### 5. 디버깅

```
특정 문제 디버깅:
"Offscreen Document에서 AudioWorklet이 동작하지 않는 문제가 있어.
콘솔에 'AudioWorklet is not defined' 에러가 뜸.
1. 먼저 Offscreen Document에서 AudioWorklet 지원 여부를 확인해줘
2. 지원되지 않으면 ScriptProcessorNode로 폴백 구현해줘
3. 두 경우 모두 동작하는 오디오 처리 코드를 만들어줘"
```

### 6. 점진적 복잡도 증가

```
복잡한 기능은 단계적으로:

Step 1: "WebSocket으로 서버에 연결만 되는 코드를 만들어줘."
Step 2: "연결된 WebSocket으로 오디오 데이터를 전송해줘."
Step 3: "서버에서 받은 오디오를 Deepgram으로 전달해줘."
Step 4: "Deepgram의 전사 결과를 클라이언트로 돌려보내줘."

한 번에 4단계를 모두 구현하라고 하면 실패 확률이 높다.
```

---

## 세션별 예상 소요 시간

| Phase | 세션 수 | 예상 시간 | 설명 |
|-------|---------|----------|------|
| 0-1: 모노레포 설정 | 1 | 30분 | 기본 세팅 |
| 0-2: Deepgram PoC | 1-2 | 1-2시간 | STT 연동 |
| 0-3: Notion PoC | 1 | 1시간 | API 연동 |
| 0-4: Claude AI PoC | 1 | 1시간 | Tool Use |
| 0-5: 통합 테스트 | 1 | 1시간 | 연결 |
| 1-1: Extension 기본 | 1-2 | 2시간 | 프로젝트 세팅이 까다로움 |
| 1-2: 오디오 캡처 | 2-3 | 3-4시간 | 가장 기술적으로 어려움 |
| 1-3: 전사 UI | 1-2 | 2시간 | React UI |
| 1-4: 일괄 처리 | 1-2 | 2-3시간 | 핵심 통합 |
| 1-5: OAuth | 1-2 | 2시간 | 인증 흐름 |
| 1-6: 워크스페이스 매핑 | 1 | 1-2시간 | 설정 UI |
| 2-1: 실시간 분류기 | 2-3 | 3-4시간 | AI 파이프라인 |
| 2-2: 이벤트 확인 UI | 1-2 | 2시간 | React UI |
| 2-3: 실시간 Notion 업데이트 | 2-3 | 3-4시간 | 큐 + Notion |
| 2-4: 회의 종료 정리 | 1 | 1-2시간 | 마무리 |

**총 예상: ~20-30 Claude Code 세션, 25-40시간**

---

## 병렬 가능한 작업

일부 작업은 독립적이므로 순서를 바꾸거나 병렬 진행 가능:

```
Phase 0: 순차 진행 (각 PoC가 다음 단계의 기반)
         0-1 → 0-2 ─┐
                     ├→ 0-5 (통합)
         0-1 → 0-3 ─┤
                     │
         0-1 → 0-4 ─┘

Phase 1: 부분 병렬 가능
         1-1 → 1-2 → 1-3 (Extension 핵심 — 순차)
         1-5 → 1-6 (인증 + 설정 — 순차, 하지만 Extension과 병렬)
         1-4는 1-3과 1-5 이후

Phase 2: 서버/클라이언트 분리
         2-1 → 2-3 (서버 쪽 — 순차)
         2-2 (클라이언트 쪽 — 2-1과 병렬 가능)
         2-4는 모든 것 이후
```

---

## 예상되는 어려운 부분과 대처법

### 1. Offscreen Document 오디오 처리

Chrome Manifest V3에서 가장 까다로운 부분. AudioWorklet이 
Offscreen Document에서 지원되지 않을 수 있다.

```
Claude Code에게:
"Offscreen Document에서 AudioWorklet이 안 되면 
ScriptProcessorNode를 사용하는 방식으로 구현해줘. 
둘 다 시도해보고, 동작하는 쪽으로 가줘.
최종적으로 16kHz, mono, linear16 PCM 데이터가 나와야 해."
```

### 2. Notion API Markdown 호환성

Notion Markdown API가 모든 마크다운 문법을 지원하지는 않는다.

```
Claude Code에게:
"Notion에서 지원하는 마크다운 문법만 사용해서 회의록을 생성해줘.
특히 테이블, 체크리스트, 콜아웃은 Notion 마크다운에서 동작하는지
테스트 스크립트로 먼저 확인해줘. 안 되는 것은 대체 방법을 찾아줘."
```

### 3. WebSocket 연결 유지

긴 회의(1시간+) 동안 WebSocket 연결이 끊길 수 있다.

```
Claude Code에게:
"WebSocket 연결 끊김 시 자동 재연결 로직을 구현해줘.
- heartbeat ping/pong (30초마다)
- 끊김 감지 시 exponential backoff로 재연결 (최대 5회)
- 재연결 성공 시 마지막 전사 타임스탬프부터 이어서 처리
- 재연결 실패 시 UI에 경고 표시 + 수동 재연결 버튼"
```

### 4. Service Worker 수명

Manifest V3의 Service Worker는 30초 후 비활성화된다.

```
Claude Code에게:
"Chrome Service Worker가 30초 후 비활성화되는 문제를 해결해줘.
방법:
1. chrome.alarms API로 25초마다 keep-alive 알람 설정
2. 녹음 중에는 Offscreen Document가 실제 작업을 하므로 
   Service Worker가 죽어도 녹음은 계속됨
3. Service Worker가 다시 깨어날 때 상태 복구 로직
4. chrome.storage.session에 현재 상태 저장"
```
