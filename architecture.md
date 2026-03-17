# AI Meeting Notes → Notion Editor

## 제품 아키텍처 설계 문서

---

## 1. 제품 정의

### 핵심 가치

회의 중 발생하는 모든 정보를 **실시간으로 포착**하여, 유저가 이미 사용 중인 **Notion 워크스페이스의 구조에 맞게** 자동으로 구조화·분배하는 크롬 확장 프로그램.

### 핵심 유저 시나리오

스타트업 주간 회의를 예로 들면:

1. 유저가 Notion 페이지를 열고 확장 프로그램을 활성화한다
2. 회의가 시작되면 실시간 녹음·전사가 시작된다
3. AI가 전사 텍스트를 분석하며, 다음을 자동 수행한다:
   - **오늘의 회의록 페이지** 자동 생성 (발언 요약, 핵심 논의사항)
   - **참석자 명단** 테이블 생성 및 상태 업데이트
   - **칸반보드 백로그** 진행상태 업데이트
   - **스프린트 타임라인** 신규 일정 생성
   - **액션 아이템 DB**에 담당자/기한 포함 등록
   - **유저 인터뷰 진행상황 표** 회의록에 임베드
4. 회의 종료 시 최종 정리된 회의록이 Notion에 완성되어 있다

---

## 2. 제품 형태 분석

### Option A: Chrome Extension (권장)

Notion을 브라우저에서 사용하는 유저를 직접 타겟. 가장 자연스러운 UX.

| 장점 | 단점 |
|------|------|
| Notion 웹앱과 같은 브라우저 컨텍스트 | Manifest V3 제약 (Service Worker 수명) |
| 마이크 접근 + 탭 오디오 캡처 가능 | 크롬 웹스토어 심사 필요 |
| Side Panel UI로 Notion 옆에 상시 표시 | 브라우저 종속 |
| 설치 허들 낮음 | |

### Option B: Electron 데스크톱 앱

| 장점 | 단점 |
|------|------|
| 브라우저 제약 없음 | 설치 허들 높음 |
| 시스템 오디오 캡처 용이 | Notion과 별도 창 |
| 백그라운드 상시 실행 | 배포·업데이트 관리 복잡 |

### Option C: 웹 앱 (SaaS)

| 장점 | 단점 |
|------|------|
| 크로스 플랫폼 | 마이크만 가능 (시스템 오디오 X) |
| 배포 용이 | Notion과 별도 탭 |
| 서버 사이드 처리 가능 | UX 분리 |

**결론: Chrome Extension을 1차 MVP로, 이후 Electron 앱으로 확장하는 전략이 최적.**

이유: (1) Notion 웹 유저가 대부분이고, (2) Chrome의 `chrome.tabCapture` API로 시스템 오디오와 마이크를 동시에 캡처할 수 있으며, (3) Side Panel을 활용하면 Notion 페이지 옆에 컨트롤 패널을 상시 표시할 수 있다.

---

## 3. 시스템 아키텍처

### 3.1 전체 구조 (4-Layer)

```
┌─────────────────────────────────────────────────────────┐
│  Layer 1: CAPTURE (Chrome Extension - Client)           │
│  ┌──────────┐  ┌──────────────┐  ┌───────────────────┐ │
│  │ Mic Audio│  │Tab Audio     │  │ Side Panel UI     │ │
│  │ (WebRTC) │  │(tabCapture)  │  │ (React + Controls)│ │
│  └────┬─────┘  └──────┬───────┘  └───────────────────┘ │
│       └──────┬─────────┘                                │
│         Audio Mixer / MediaRecorder                     │
└──────────────────┬──────────────────────────────────────┘
                   │ WebSocket (audio stream)
┌──────────────────▼──────────────────────────────────────┐
│  Layer 2: TRANSCRIPTION (Backend / External API)        │
│  ┌──────────────────────────────────────────┐           │
│  │ STT Engine (Deepgram / AssemblyAI)       │           │
│  │ - Real-time streaming transcription      │           │
│  │ - Speaker diarization                    │           │
│  │ - Punctuation & formatting               │           │
│  └──────────────────┬───────────────────────┘           │
└──────────────────────┬──────────────────────────────────┘
                       │ Transcript chunks (WebSocket/SSE)
┌──────────────────────▼──────────────────────────────────┐
│  Layer 3: AI PROCESSING (Backend)                       │
│  ┌──────────────────────────────────────────┐           │
│  │ LLM Agent (Claude / GPT-4o)              │           │
│  │ - 회의 컨텍스트 이해                        │           │
│  │ - 실시간 의도 분류 (업데이트/생성/참조)        │           │
│  │ - Notion 작업 계획 수립                     │           │
│  │ - 마크다운/블록 구조 생성                    │           │
│  └──────────────────┬───────────────────────┘           │
└──────────────────────┬──────────────────────────────────┘
                       │ Notion API calls
┌──────────────────────▼──────────────────────────────────┐
│  Layer 4: NOTION INTEGRATION                            │
│  ┌─────────────┐  ┌─────────────┐  ┌────────────────┐  │
│  │ Notion REST │  │ Notion MCP  │  │ Markdown API   │  │
│  │ API (v2026) │  │ Server      │  │ (Notion-flavor)│  │
│  └─────────────┘  └─────────────┘  └────────────────┘  │
└─────────────────────────────────────────────────────────┘
```

### 3.2 데이터 흐름 상세

```
[마이크/탭 오디오]
      │
      ▼
[Audio Chunk Buffer] ──16kHz PCM/Opus──▶ [STT API WebSocket]
      │                                          │
      │                                          ▼
      │                              [Transcript Segment]
      │                              speaker: "김철수"
      │                              text: "이번 스프린트에서
      │                                     로그인 기능 완료했고..."
      │                              timestamp: 00:03:42
      │                                          │
      │                                          ▼
      │                              [Transcript Buffer]
      │                              (최근 N분 분량 축적)
      │                                          │
      │                              ┌───────────┤
      │                              ▼           ▼
      │                      [실시간 처리]   [배치 처리]
      │                      (5초 단위)    (2분 단위)
      │                              │           │
      │                              ▼           ▼
      │                      키워드 감지     전체 맥락 분석
      │                      - "액션아이템"   - 회의록 갱신
      │                      - "담당자 지정"  - DB 업데이트
      │                      - "일정 변경"    - 구조 재편
      │                              │           │
      │                              └─────┬─────┘
      │                                    ▼
      │                          [Notion 작업 큐]
      │                          - createPage
      │                          - updatePage
      │                          - appendBlocks
      │                          - updateDatabase
      │                                    │
      │                                    ▼
      │                            [Notion API / MCP]
      │                                    │
      │                                    ▼
      │                          [Notion 워크스페이스]
      ▼
[로컬 오디오 녹음 저장 (선택)]
```

---

## 4. 기술 스택 상세

### 4.1 Chrome Extension (Client)

**Manifest V3 구조:**

| 구성요소 | 역할 | 기술 |
|----------|------|------|
| Service Worker | 확장 프로그램 생명주기 관리, 메시지 허브 | TypeScript |
| Side Panel | 메인 UI (녹음 컨트롤, 실시간 전사, 상태 표시) | React + TailwindCSS |
| Content Script | Notion 페이지 DOM에서 현재 페이지 정보 추출 | TypeScript |
| Offscreen Document | 오디오 캡처·처리 (Service Worker에서 불가) | Web Audio API |

**오디오 캡처 구현:**

Chrome Extension에서 오디오를 캡처하는 두 가지 경로가 있다.

**경로 1 — 마이크 (대면 회의용)**
- `navigator.mediaDevices.getUserMedia({ audio: true })`로 마이크 스트림 획득
- Offscreen Document에서 MediaRecorder 또는 AudioWorklet으로 PCM 인코딩

**경로 2 — 탭 오디오 (화상 회의용)**
- `chrome.tabCapture.getMediaStreamId()`로 현재 탭의 오디오 스트림 ID 획득
- Offscreen Document에서 해당 스트림을 `getUserMedia()`에 전달
- Google Meet / Zoom Web 등 화상 회의의 모든 참가자 음성 캡처

**두 경로를 AudioContext에서 믹싱하여 단일 스트림으로 STT에 전달하면, 자신의 목소리 + 상대방 목소리가 모두 전사된다.**

```
[마이크 스트림] ──▶ ┌────────────────────┐
                    │ AudioContext        │
                    │ (Offscreen Document)│ ──▶ [STT로 전송]
[탭 오디오 스트림] ──▶ │ GainNode로 믹싱     │
                    └────────────────────┘
```

**핵심 라이브러리:**
- React 19 + Vite (Side Panel 빌드)
- Zustand (상태 관리 — Redux보다 가볍고 Extension 환경에 적합)
- WXT (Web Extension Tooling — Manifest V3 보일러플레이트 자동화)

### 4.2 Backend Server

**역할:** STT 프록시 + AI 처리 + Notion API 호출 중계

| 컴포넌트 | 기술 | 이유 |
|----------|------|------|
| API Server | Node.js + Hono (또는 Fastify) | WebSocket 네이티브 지원, 경량 |
| WebSocket 서버 | ws 또는 Socket.IO | 클라이언트↔서버 양방향 스트리밍 |
| 작업 큐 | BullMQ + Redis | Notion API rate limit (180 req/min) 준수를 위한 요청 큐잉 |
| 인증 | Notion OAuth 2.0 + JWT | 유저별 Notion 워크스페이스 접근 |
| DB | PostgreSQL (Supabase) | 유저 정보, 세션 기록, 워크스페이스 설정 |
| 캐시 | Redis | 전사 버퍼, 세션 상태, rate limit 카운터 |
| 배포 | Railway 또는 Fly.io | WebSocket persistent connection 지원, 저렴 |

**왜 Backend이 필요한가 (클라이언트 직접 호출이 아닌 이유):**

1. **API 키 보안**: STT API 키와 LLM API 키를 클라이언트에 노출할 수 없다
2. **Rate Limiting**: Notion API의 180 req/min 제한을 서버 측 큐로 관리해야 한다
3. **전사 버퍼링**: 여러 전사 청크를 모아 의미 있는 단위로 AI에 전달해야 한다
4. **복잡한 Orchestration**: 하나의 발화가 여러 Notion 작업(페이지 생성 + DB 업데이트 + 블록 추가)을 트리거할 때 서버에서 조율한다

### 4.3 STT (Speech-to-Text) 엔진

**1차 선택: Deepgram Nova-3**

| 항목 | Deepgram Nova-3 | OpenAI Whisper API | AssemblyAI |
|------|----------------|-------------------|------------|
| 실시간 스트리밍 | ✅ WebSocket 네이티브 | ❌ 배치 전용* | ✅ WebSocket |
| 레이턴시 | ~200-300ms | 1-3초 (배치) | ~300-500ms |
| 가격 (1000분) | $4.30 | $6.00 | $3.70** |
| 화자 분리 | ✅ 기본 포함 | ❌ | ✅ |
| 한국어 지원 | ✅ | ✅ (우수) | ✅ |
| WER (정확도) | ~5-7% | ~8-9% | 경쟁적 |

*Whisper는 네이티브 스트리밍이 없어 chunked 처리가 필요하며 레이턴시가 높다.
**AssemblyAI는 세션 기반 과금으로 실제 비용이 높아질 수 있다.

**전략:**
- 1차: Deepgram (실시간 스트리밍 + 낮은 레이턴시가 핵심이므로)
- 한국어 정확도가 부족할 경우 AssemblyAI로 대체
- Whisper는 회의 종료 후 전체 오디오 재처리(post-processing)용으로 활용

**Deepgram 연동 흐름:**
```
[Backend WebSocket Server]
     │
     ▼
[Deepgram WebSocket] ◀──── 오디오 청크 (linear16, 16kHz)
     │
     ▼
{
  "channel": {
    "alternatives": [{
      "transcript": "이번 스프린트에서 로그인 기능 완료했습니다",
      "confidence": 0.95,
      "words": [
        { "word": "이번", "start": 3.42, "end": 3.68, "speaker": 0 },
        { "word": "스프린트에서", "start": 3.68, "end": 4.12, "speaker": 0 },
        ...
      ]
    }]
  },
  "is_final": true
}
```

### 4.4 AI Processing (LLM Agent)

**역할:** 전사 텍스트를 분석하고, Notion 작업으로 변환

**모델 선택: Claude Sonnet (Anthropic API)**

이유:
- 긴 컨텍스트 윈도우 (200K tokens) — 1시간 회의 전사가 ~15K tokens이므로 여유
- 한국어 이해력 우수
- Tool Use(Function Calling) 지원 — Notion 작업을 도구로 정의 가능
- 비용 효율적 (Sonnet 4가 GPT-4o 대비 저렴하면서 성능 충분)

**AI Agent 설계 — 2단계 처리:**

```
┌──────────────────────────────────────────┐
│  Stage 1: 실시간 분류기 (5초 단위)         │
│                                          │
│  입력: 최근 전사 청크 + 컨텍스트 요약       │
│  출력: 이벤트 타입 분류                    │
│                                          │
│  이벤트 타입:                              │
│  - STATUS_UPDATE: "로그인 기능 완료"        │
│  - ACTION_ITEM: "다음주까지 API 문서 작성"   │
│  - SCHEDULE: "수요일에 디자인 리뷰"         │
│  - ATTENDEE: "오늘 철수, 영희, 민수 참석"    │
│  - DISCUSSION: 일반 논의 내용              │
│  - REFERENCE: "지난 인터뷰에서 나온 것처럼"  │
│  - NO_ACTION: 잡담, 무의미한 발화           │
│                                          │
│  ※ 이 단계는 가벼운 모델(Haiku)로 비용 절약 │
└──────────────┬───────────────────────────┘
               │
               ▼
┌──────────────────────────────────────────┐
│  Stage 2: 구조화 에이전트 (2분 단위 배치)   │
│                                          │
│  입력:                                    │
│  - 축적된 이벤트 목록                      │
│  - 현재 Notion 워크스페이스 구조            │
│  - 유저가 설정한 매핑 규칙                  │
│                                          │
│  처리:                                    │
│  1. 이벤트들을 Notion 작업으로 매핑          │
│  2. 작업 간 의존성/순서 결정                │
│  3. Notion API 호출 계획 수립               │
│  4. 마크다운/블록 구조 생성                 │
│                                          │
│  출력: Notion API 작업 큐                  │
│                                          │
│  ※ Sonnet 4 사용 (복잡한 추론 필요)        │
└──────────────────────────────────────────┘
```

**Tool Use 정의 예시:**

```json
{
  "tools": [
    {
      "name": "create_meeting_note",
      "description": "오늘의 회의록 페이지를 생성한다",
      "input_schema": {
        "type": "object",
        "properties": {
          "title": { "type": "string" },
          "parent_page_id": { "type": "string" },
          "attendees": { "type": "array", "items": { "type": "string" } },
          "summary": { "type": "string" },
          "sections": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "heading": { "type": "string" },
                "content_markdown": { "type": "string" }
              }
            }
          }
        }
      }
    },
    {
      "name": "update_kanban_item",
      "description": "칸반보드 아이템의 상태를 업데이트한다",
      "input_schema": {
        "type": "object",
        "properties": {
          "database_id": { "type": "string" },
          "item_title": { "type": "string" },
          "new_status": { "type": "string" },
          "assignee": { "type": "string" }
        }
      }
    },
    {
      "name": "add_action_item",
      "description": "액션 아이템 DB에 새 항목을 추가한다",
      "input_schema": {
        "type": "object",
        "properties": {
          "database_id": { "type": "string" },
          "title": { "type": "string" },
          "assignee": { "type": "string" },
          "due_date": { "type": "string" },
          "priority": { "type": "string", "enum": ["High", "Medium", "Low"] }
        }
      }
    },
    {
      "name": "append_meeting_notes_block",
      "description": "회의록 페이지에 meeting_notes 블록을 추가한다 (Notion 2026-03-11 전용 블록 타입)",
      "input_schema": {
        "type": "object",
        "properties": {
          "page_id": { "type": "string" },
          "transcript_text": { "type": "string" },
          "position": { "type": "string", "enum": ["start", "end"], "default": "end" }
        }
      }
    }
  ]
}
```

### 4.5 Notion Integration Layer

**세 가지 API 인터페이스를 상황에 따라 사용:**

#### (1) Notion REST API (v2026-03-11)

가장 세밀한 제어가 가능한 기본 API.

**⚠️ 2026-03-11 버전 Breaking Changes (이전 버전 코드 참고 시 주의):**

| 변경사항 | 이전 (2025-09-03) | 이후 (2026-03-11) |
|----------|-------------------|-------------------|
| 블록 삽입 위치 | `after` 문자열 파라미터 | `position` 객체 (`after_block`, `start`, `end`) |
| 삭제 상태 필드 | `archived` | `in_trash` |
| 전사 블록 타입 | `transcription` | `meeting_notes` ★ |

**★ `meeting_notes` 블록 타입 — 우리 제품의 핵심 활용 포인트:**

Notion이 회의 전사/노트 전용 블록 타입을 공식 지원한다. 일반 paragraph 대신 `meeting_notes` 블록을 사용하면 Notion UI에서 전용 렌더링을 받을 수 있다.

```json
// meeting_notes 블록 생성 (Append block children)
{
  "position": { "type": "end" },
  "children": [{
    "type": "meeting_notes",
    "meeting_notes": {
      "rich_text": [
        { "text": { "content": "회의 전사 내용..." } }
      ]
    }
  }]
}
```

**블록 삽입 시 `position` 객체 사용법 (2026-03-11 필수):**

```json
// 특정 블록 뒤에 삽입
{ "position": { "type": "after_block", "after_block": { "id": "block_id" } } }

// 부모의 맨 앞에 삽입
{ "position": { "type": "start" } }

// 부모의 맨 뒤에 삽입 (position 생략 시 기본값)
{ "position": { "type": "end" } }
```

**응답 처리 시 주의:** 모든 API 응답에서 `archived` 필드가 `in_trash`로 변경됨. 페이지/블록/DB 객체의 삭제 여부를 확인할 때 `in_trash` 필드를 사용해야 한다.

**주요 엔드포인트:**

| 엔드포인트 | 용도 |
|-----------|------|
| `POST /v1/pages` | 회의록 페이지 생성 |
| `PATCH /v1/pages/:id` | 페이지 속성 업데이트 |
| `PATCH /v1/blocks/:id/children` | 페이지에 블록 추가 (`position` 객체 필수) |
| `POST /v1/databases` | 새 DB(액션아이템 등) 생성 |
| `POST /v1/pages` (with DB parent) | DB에 새 레코드 추가 |
| `PATCH /v1/pages/:id` (DB item) | DB 레코드 속성 업데이트 |
| `POST /v1/databases/:id/query` | DB 쿼리 (기존 항목 검색) |

**인증 흐름:**
```
[유저] ──▶ [확장 프로그램 "Notion 연결" 버튼]
              │
              ▼
[Notion OAuth 페이지] ──▶ 유저가 워크스페이스 접근 허용
              │
              ▼
[Redirect URI] ──▶ [Backend] ──▶ access_token 저장
              │
              ▼
[확장 프로그램] ◀── JWT 발급 (Notion token은 서버에만 보관)
```

#### (2) Notion Markdown API (신규, 추천)

2025-09-03 버전부터 지원되는 마크다운 기반 콘텐츠 API. LLM이 생성하는 출력이 마크다운이므로 가장 자연스러운 연결.

```
# 페이지 생성 (마크다운으로)
POST /v1/pages
{
  "parent": { "page_id": "..." },
  "properties": { "title": [{ "text": { "content": "2026-03-17 주간회의" } }] },
  "markdown": "# 참석자\n- 김철수\n- 이영희\n\n# 논의사항\n## 로그인 기능\n완료..."
}

# 페이지 콘텐츠 업데이트 (검색-치환)
PATCH /v1/pages/:id/markdown
{
  "type": "update_content",
  "update_content": {
    "search": "## 액션 아이템",
    "content": "## 액션 아이템\n- [ ] API 문서 작성 (@김철수, ~3/20)\n- [ ] 디자인 리뷰 (@이영희, ~3/19)"
  }
}

# 전체 콘텐츠 교체
PATCH /v1/pages/:id/markdown
{
  "type": "replace_content",
  "replace_content": {
    "markdown": "# 전체 새 콘텐츠..."
  }
}
```

**장점:**
- LLM 출력(마크다운) → Notion 입력(마크다운)으로 변환 불필요
- 블록 단위 조작보다 훨씬 직관적
- 100블록 제한 회피 (마크다운은 문자열 하나)

**제약:**
- 일부 블록 타입(form, button 등)은 미지원
- DB 속성 조작은 여전히 REST API 필요

#### (3) Notion MCP (AI 에이전트용)

Notion이 공식 제공하는 MCP 서버. AI 에이전트가 자연어로 Notion을 조작.

| 도구 | 용도 |
|------|------|
| `notion-search` | 워크스페이스에서 페이지/DB 검색 |
| `notion-fetch` | 페이지 콘텐츠 조회 |
| `notion-create-pages` | 페이지 생성 |
| `notion-update-page` | 페이지 속성/콘텐츠 수정 |
| `notion-create-database` | DB 생성 |
| `notion-query-database-view` | DB 뷰 쿼리 |

**MCP 활용 전략:**

우리 제품에서 MCP를 직접 사용하기보다는, MCP가 내부적으로 호출하는 것과 동일한 Notion API를 직접 호출하되, MCP의 도구 설계를 참고하여 우리 AI Agent의 Tool 인터페이스를 설계한다.

이유: MCP는 범용 AI 도구 연결 프로토콜이고, 우리 제품은 특화된 도메인(회의 → Notion)이므로, 더 세밀한 제어가 필요하다. 다만, 향후 MCP 클라이언트 인터페이스를 제공하면 다른 AI 도구(Claude Desktop, Cursor 등)와의 연동도 가능해진다.

**Rate Limit 관리:**

Notion API는 평균 180 req/min (3 req/sec). 1시간 회의에서 예상되는 API 호출:

```
회의록 페이지 생성:     1회
콘텐츠 업데이트:       ~20회 (2분마다 1회)
DB 레코드 생성/수정:   ~15회 (액션아이템, 상태 변경 등)
페이지/DB 조회:       ~10회 (기존 데이터 참조)
────────────────────
합계:               ~46회/시간 = ~0.77 req/min
```

여유가 충분하지만, 회의 종료 시 일괄 처리가 몰릴 수 있으므로 BullMQ로 큐잉.

---

## 5. 핵심 기능 설계

### 5.1 워크스페이스 매핑 (초기 설정)

유저가 확장 프로그램을 처음 연결할 때, Notion 워크스페이스의 구조를 스캔하고 "어떤 발화가 어디에 반영될지"를 설정한다.

```
[워크스페이스 스캔]
     │
     ▼
"다음 Notion 요소들을 발견했습니다:"
┌────────────────────────────────────────┐
│ 📋 회의록 페이지 (parent)              │
│    → 새 회의록이 여기 하위에 생성됩니다    │
│                                        │
│ 🗂️ 스프린트 보드 (Database)             │
│    → 백로그 상태 업데이트에 사용됩니다     │
│    → Status 필드: To Do / In Progress / │
│                    Done / Blocked       │
│                                        │
│ ✅ 액션 아이템 (Database)               │
│    → 새 액션 아이템이 여기에 등록됩니다    │
│    → 필드: Title, Assignee, Due Date,  │
│            Priority, Status            │
│                                        │
│ 👥 팀원 목록 (Database)                 │
│    → 참석자 매칭에 사용됩니다             │
└────────────────────────────────────────┘
```

이 매핑 정보는 서버 DB에 저장되고, AI Agent의 시스템 프롬프트에 포함되어 매 회의마다 재활용된다.

### 5.2 실시간 전사 UI (Side Panel)

```
┌─────────────────────────────────┐
│ 🔴 녹음 중  00:23:45           │
│ [일시정지] [종료]               │
├─────────────────────────────────┤
│                                 │
│ 🟢 김철수 (00:23:30)            │
│ "로그인 기능은 완료했고,         │
│  이제 OAuth 연동만 남았습니다"    │
│                                 │
│ 🔵 이영희 (00:23:38)            │
│ "OAuth는 다음주 수요일까지       │
│  가능할까요?"                    │
│                                 │
│ 🟢 김철수 (00:23:42)            │
│ "네, 수요일까지 완료하겠습니다"    │
│                                 │
├─────────────────────────────────┤
│ 📌 감지된 항목                   │
│                                 │
│ ✅ 액션: OAuth 연동 완료         │
│    담당: 김철수 | 기한: 3/19(수) │
│    [확인] [수정] [무시]          │
│                                 │
│ 📊 상태변경: 로그인 기능          │
│    To Do → Done                 │
│    [확인] [수정] [무시]          │
│                                 │
└─────────────────────────────────┘
```

**핵심 UX 원칙:**
- AI가 감지한 항목을 유저에게 먼저 보여주고, 확인/수정/무시 선택권을 준다
- 자동 모드(모두 자동 반영)와 확인 모드(하나씩 승인) 중 선택 가능
- 회의 종료 후 전체 요약을 보여주고 최종 확인 후 Notion에 반영하는 옵션도 제공

### 5.3 회의록 자동 생성 구조

AI가 생성하는 회의록의 Notion 마크다운 템플릿:

```markdown
# 2026-03-17 주간 회의

> 📅 2026년 3월 17일 화요일 10:00-11:00
> 👥 참석자: 김철수, 이영희, 박민수
> 📝 작성: AI Meeting Notes

---

## 📋 요약

이번 주간 회의에서는 스프린트 3의 진행상황을 점검하고,
다음 스프린트의 우선순위를 논의했습니다.

---

## 🔄 진행상황 업데이트

### 로그인 기능 (김철수)
- ✅ 기본 로그인 UI 구현 완료
- ✅ JWT 인증 플로우 완료
- 🔄 OAuth 소셜 로그인 진행 중 (수요일 완료 예정)

### 대시보드 (이영희)
- ✅ 와이어프레임 확정
- 🔄 차트 컴포넌트 개발 중

---

## ✅ 액션 아이템

| 항목 | 담당자 | 기한 | 우선순위 |
|------|--------|------|----------|
| OAuth 소셜 로그인 완료 | 김철수 | 3/19 | High |
| 대시보드 API 연동 | 이영희 | 3/21 | Medium |
| QA 테스트 시나리오 작성 | 박민수 | 3/20 | Medium |

---

## 💬 주요 논의

### 릴리즈 일정
- 3/28 목표로 베타 릴리즈 진행
- QA 기간: 3/24-3/27

### 유저 인터뷰 공유 (이영희)
- 5명 인터뷰 완료, 3명 추가 예정
- 주요 피드백: 온보딩 플로우 단순화 필요

---

## 📎 참조

- [스프린트 보드](notion://...)
- [유저 인터뷰 DB](notion://...)
```

---

## 6. Notion API 활용 상세

### 6.1 페이지 생성 흐름

```javascript
// 1. 마크다운 API로 회의록 페이지 생성
const response = await fetch('https://api.notion.com/v1/pages', {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${notionToken}`,
    'Content-Type': 'application/json',
    'Notion-Version': '2026-03-11'
  },
  body: JSON.stringify({
    parent: { page_id: meetingNotesParentId },
    properties: {
      title: [{ text: { content: '2026-03-17 주간 회의' } }]
    },
    markdown: generatedMarkdown  // AI가 생성한 마크다운
  })
});
const page = await response.json();
```

### 6.2 DB 레코드 생성 (액션 아이템)

```javascript
// 2. 액션 아이템 DB에 새 레코드 추가
await fetch('https://api.notion.com/v1/pages', {
  method: 'POST',
  headers: { /* ... */ },
  body: JSON.stringify({
    parent: { database_id: actionItemsDbId },
    properties: {
      'Title': {
        title: [{ text: { content: 'OAuth 소셜 로그인 완료' } }]
      },
      'Assignee': {
        people: [{ id: userIdMap['김철수'] }]
      },
      'Due Date': {
        date: { start: '2026-03-19' }
      },
      'Priority': {
        select: { name: 'High' }
      },
      'Status': {
        status: { name: 'To Do' }
      }
    }
  })
});
```

### 6.3 기존 DB 아이템 상태 업데이트

```javascript
// 3. 칸반보드에서 "로그인 기능" 아이템 찾아서 상태 변경

// 먼저 검색
const queryResult = await fetch(
  `https://api.notion.com/v1/databases/${sprintBoardDbId}/query`,
  {
    method: 'POST',
    headers: { /* ... */ },
    body: JSON.stringify({
      filter: {
        property: 'Title',
        title: { contains: '로그인 기능' }
      }
    })
  }
);
const items = await queryResult.json();
const targetItem = items.results[0];

// 상태 업데이트
await fetch(`https://api.notion.com/v1/pages/${targetItem.id}`, {
  method: 'PATCH',
  headers: { /* ... */ },
  body: JSON.stringify({
    properties: {
      'Status': { status: { name: 'Done' } }
    }
  })
});
```

### 6.4 실시간 콘텐츠 추가 (마크다운 API)

```javascript
// 4. 회의 진행 중 회의록에 새 섹션 추가
await fetch(`https://api.notion.com/v1/pages/${meetingPageId}/markdown`, {
  method: 'PATCH',
  headers: { /* ... */ },
  body: JSON.stringify({
    type: 'update_content',
    update_content: {
      search: '## 💬 주요 논의',  // 이 섹션을 찾아서
      content: '## 💬 주요 논의\n\n### 릴리즈 일정\n- 3/28 목표...\n\n### 유저 인터뷰 공유\n- 5명 완료...'  // 교체
    }
  })
});
```

---

## 7. 단계별 구현 계획

### Phase 0: 기술 검증 (1-2주)

**목표:** 핵심 기술 파이프라인의 가능 여부 확인

- [ ] Chrome Extension에서 마이크 오디오 캡처 → Deepgram WebSocket 전송 → 실시간 전사 표시
- [ ] Notion OAuth 연동 → 마크다운 API로 페이지 생성
- [ ] Claude API Tool Use로 전사 텍스트 → 구조화된 Notion 작업 변환

**산출물:** 3개 독립 PoC

### Phase 1: MVP (3-4주)

**목표:** 핵심 루프 완성 — "녹음 → 전사 → 회의록 생성"

- [ ] Chrome Extension 기본 구조 (Manifest V3, Service Worker, Side Panel)
- [ ] 마이크 오디오 캡처 + Deepgram 스트리밍 전사
- [ ] 실시간 전사 Side Panel UI
- [ ] Backend 서버 (WebSocket 프록시, Notion OAuth)
- [ ] 회의 종료 시 전체 전사 → Claude로 회의록 마크다운 생성
- [ ] 생성된 마크다운을 Notion 페이지로 생성

**제약:** 실시간 반영 X, 회의 종료 후 일괄 처리

### Phase 2: 실시간 처리 (3-4주)

**목표:** 회의 중 실시간으로 Notion 업데이트

- [ ] 전사 버퍼 + 2단계 AI 처리 (실시간 분류기 + 구조화 에이전트)
- [ ] 워크스페이스 매핑 설정 UI
- [ ] 감지된 항목 확인/수정/무시 UI
- [ ] DB 레코드 생성/업데이트 (액션 아이템, 칸반보드)
- [ ] 마크다운 API 실시간 콘텐츠 업데이트
- [ ] Rate limit 큐 관리

### Phase 3: 고도화 (4-6주)

**목표:** 프로덕션 품질 + 차별화 기능

- [ ] 탭 오디오 캡처 (화상 회의 지원)
- [ ] 화자 분리(Speaker Diarization) + 팀원 자동 매칭
- [ ] 커스텀 회의록 템플릿
- [ ] 회의 종료 후 Whisper 재처리 (정확도 향상)
- [ ] 이전 회의록 참조/연결
- [ ] 크롬 웹스토어 배포
- [ ] 결제 시스템 (Stripe)

### Phase 4: 확장 (이후)

- [ ] Electron 데스크톱 앱
- [ ] 팀 기능 (같은 회의를 여러 명이 동시에)
- [ ] MCP 클라이언트 인터페이스 제공
- [ ] 다국어 지원 확장
- [ ] 회의 분석 대시보드 (발화 시간 비율, 토픽 분포 등)

---

## 8. 비용 추정 (월간, 100명 유저 기준)

| 항목 | 단가 | 예상 사용량 | 월 비용 |
|------|------|-----------|---------|
| Deepgram STT | $0.0077/min | 100유저 × 8회 × 60분 = 48,000분 | ~$370 |
| Claude Sonnet API | ~$3/M input, $15/M output | ~50M input, ~5M output tokens | ~$225 |
| Claude Haiku (분류기) | ~$0.25/M input | ~100M tokens | ~$25 |
| 서버 (Railway/Fly.io) | | 2 인스턴스 | ~$40 |
| Redis (Upstash) | | | ~$10 |
| PostgreSQL (Supabase) | | Free tier | $0 |
| **합계** | | | **~$670/월** |

유저당 월 비용: ~$6.70 → **유저당 월 $15-20 과금 시 건강한 마진**

---

## 9. 필요한 자원 및 사전 준비

### API 키 / 계정

| 서비스 | 용도 | 획득 방법 |
|--------|------|----------|
| Notion Integration | API 접근 + OAuth | notion.so/profile/integrations에서 생성 |
| Deepgram | STT API | deepgram.com 가입 ($200 무료 크레딧) |
| Anthropic | Claude API | console.anthropic.com 가입 |
| Chrome Developer | 웹스토어 배포 | $5 일회성 등록비 |

### 핵심 참고 문서

| 문서 | URL |
|------|-----|
| Notion API Reference | developers.notion.com/reference |
| Notion Markdown API Guide | developers.notion.com/guides/data-apis/working-with-markdown-content |
| Notion MCP Supported Tools | developers.notion.com/docs/mcp-supported-tools |
| Chrome Extension Manifest V3 | developer.chrome.com/docs/extensions/mv3 |
| Chrome Side Panel API | developer.chrome.com/docs/extensions/reference/api/sidePanel |
| Chrome tabCapture API | developer.chrome.com/docs/extensions/reference/api/tabCapture |
| Deepgram Streaming API | developers.deepgram.com/docs/getting-started-with-live-streaming-audio |
| Anthropic Tool Use | docs.anthropic.com/en/docs/build-with-claude/tool-use |
| WXT (Extension Framework) | wxt.dev |

### 개발 환경

- Node.js 22+ (백엔드)
- pnpm (패키지 매니저 — 모노레포 지원)
- TypeScript 5.x (전체 프로젝트)
- 모노레포 구조 권장: `packages/extension`, `packages/server`, `packages/shared`

---

## 10. 리스크 및 대응 전략

| 리스크 | 영향 | 대응 |
|--------|------|------|
| Notion API rate limit 초과 | 실시간 업데이트 실패 | BullMQ 큐 + 지수 백오프 + 배치 처리 |
| STT 한국어 정확도 부족 | 잘못된 액션 아이템 생성 | 유저 확인 모드 기본 활성화 + Whisper 후처리 |
| Chrome Manifest V3 Service Worker 수명 | 긴 회의 중 연결 끊김 | Offscreen Document로 오디오 처리 분리 + keep-alive 알람 |
| LLM 환각 (잘못된 분류) | 엉뚱한 DB 업데이트 | 유저 확인 UI 필수 + confidence threshold |
| Notion API 변경/지원 중단 | 기능 장애 | Notion MCP 통한 추상화 레이어 준비 |
| 오디오 품질 저하 | 전사 품질 저하 | 노이즈 캔슬링(RNNoise) + 유저 가이드 |

---

*이 문서는 "AI Meeting Notes → Notion Editor" 프로젝트의 초기 아키텍처 설계서입니다.*
*실제 구현 과정에서 기술 검증 결과에 따라 수정될 수 있습니다.*
