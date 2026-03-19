# Notion AI Meeting Assistant

> 실시간 음성 녹음 → AI 전사 → Notion 자동 문서화를 하나의 흐름으로 연결하는 Chrome Extension

회의 중 말하는 순간, AI가 실시간으로 내용을 분석하고 Notion 워크스페이스를 자동으로 업데이트합니다.
음성 명령으로 "다음 주 월요일 팀 미팅 일정 Notion에 추가해줘"라고 말하면 바로 실행됩니다.

---

## 핵심 기능

### 실시간 음성 전사
- Deepgram Nova-3 모델로 마이크 + 탭 오디오 동시 캡처
- 화자 분리(Speaker Diarization) 지원
- 30초 슬라이딩 윈도우로 컨텍스트 유지

### AI 이벤트 분류
- Claude Haiku가 5초마다 전사 내용을 분석
- 7가지 이벤트 타입으로 자동 분류
  - `ACTION_ITEM` — 할 일 / 담당자
  - `SCHEDULE` — 일정 / 마감일
  - `STATUS_UPDATE` — 진행 상황 업데이트
  - `ATTENDEE` — 참석자 변경
  - `DISCUSSION` — 주요 논의사항
  - `REFERENCE` — 참조 문서 / 링크
  - `DECISION` — 확정된 결정사항

### 음성 명령 (Voice Commands)
회의 중 자연어로 Notion을 직접 조작:
```
"지난주 스프린트 요약해줘"              → Notion 페이지 요약 표시
"김철수 담당 태스크 In Progress로 바꿔줘" → DB 레코드 속성 업데이트
"오늘 논의한 액션아이템 Notion에 추가해줘" → DB에 새 항목 생성
"마케팅 팀 다음 분기 로드맵 보여줘"      → 페이지 내용 조회
```

### 자동 Notion 문서화
- 회의 진행 중 2분마다 Notion 페이지 자동 업데이트
- 회의 종료 시 Claude Sonnet이 전체 내용 최종 정리
- Markdown API로 구조화된 회의록 생성

### 사전 브리핑 (Pre-meeting Briefing)
- 회의 시작 전 관련 Notion 페이지 자동 분석
- 이전 회의 내용, 미완료 액션아이템, 관련 프로젝트 컨텍스트 제공

---

## 시스템 아키텍처

```
┌─────────────────────────────────────────────────────────────┐
│                    Chrome Extension                          │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │ Background   │  │   Overlay    │  │   Side Panel     │  │
│  │ Service      │  │   (Recording │  │   (Events &      │  │
│  │ Worker       │  │    Bar UI)   │  │    Commands)     │  │
│  └──────┬───────┘  └──────────────┘  └──────────────────┘  │
│         │ Audio Stream (WebSocket)                          │
└─────────┼───────────────────────────────────────────────────┘
          │
          ▼
┌─────────────────────────────────────────────────────────────┐
│                    Backend (Node.js + Hono)                  │
│                                                             │
│  ┌──────────────┐     ┌─────────────────────────────────┐  │
│  │   Deepgram   │────▶│         Transcript Buffer        │  │
│  │  WebSocket   │     │    (30s sliding window)          │  │
│  │   Proxy      │     └──────────┬──────────────────────┘  │
│  └──────────────┘                │                          │
│                        ┌─────────┴──────────┐              │
│                        ▼                    ▼               │
│              ┌──────────────────┐  ┌───────────────────┐   │
│              │  Event Classifier│  │  Command Detector │   │
│              │  (Claude Haiku)  │  │  (Claude Haiku)   │   │
│              └────────┬─────────┘  └────────┬──────────┘   │
│                       │                     │               │
│                       ▼                     ▼               │
│              ┌──────────────────────────────────────────┐   │
│              │           AI Agent (Claude Sonnet)        │   │
│              │   - Semantic Notion workspace mapping     │   │
│              │   - Command resolution & execution        │   │
│              │   - Final meeting summarization           │   │
│              └────────────────────┬─────────────────────┘   │
│                                   │                          │
│                       ┌───────────▼──────────┐              │
│                       │   BullMQ Job Queue   │              │
│                       │   (Rate limiting)    │              │
│                       └───────────┬──────────┘              │
└───────────────────────────────────┼─────────────────────────┘
                                    │
                          ┌─────────▼─────────┐
                          │    Notion API      │
                          │  v2026-03-11       │
                          │  + MCP Server      │
                          └───────────────────┘
```

---

## 기술 스택

| 영역 | 기술 |
|------|------|
| **Chrome Extension** | Manifest V3, React 19, WXT, TailwindCSS 4, Zustand |
| **Backend** | Node.js 22, Hono, TypeScript 5.x strict |
| **음성 전사 (STT)** | Deepgram Nova-3 (WebSocket streaming) |
| **AI 엔진** | Anthropic Claude Sonnet 4 (Agent), Claude Haiku (Classifier) |
| **Notion 연동** | REST API v2026-03-11, Markdown API, MCP Protocol |
| **큐 & 캐시** | BullMQ, Redis, ioredis |
| **빌드 도구** | pnpm workspace, Vite, tsc |
| **패키지 관리** | pnpm 9 monorepo |

---

## 프로젝트 구조

```
notion-ai/
├── packages/
│   ├── extension/              # Chrome Extension
│   │   ├── entrypoints/
│   │   │   ├── background/     # Service Worker (오디오 캡처, 릴레이)
│   │   │   ├── content/        # Content Script
│   │   │   ├── overlay/        # 플로팅 녹음 바 UI (React)
│   │   │   └── sidepanel/      # 사이드 패널 (이벤트, 명령 피드백)
│   │   └── src/store/          # Zustand 상태 관리
│   │
│   ├── server/                 # Backend Server
│   │   └── src/
│   │       ├── services/
│   │       │   ├── ai/         # Claude AI 통합 (분류, 명령, 에이전트)
│   │       │   ├── notion/     # Notion API 클라이언트 & 오퍼레이션
│   │       │   ├── queue/      # BullMQ 작업 큐
│   │       │   └── transcription/ # 전사 버퍼 & 후처리
│   │       ├── routes/         # Hono HTTP/WS 라우트
│   │       └── deepgram-proxy.ts  # Deepgram WebSocket 프록시
│   │
│   └── shared/                 # 공유 TypeScript 타입
│       └── src/types/
│           ├── events.ts       # 이벤트 & 명령 타입
│           ├── transcript.ts   # 전사 & WebSocket 메시지 타입
│           └── workspace.ts    # Notion 워크스페이스 스키마
│
├── .env.example                # 환경변수 템플릿
├── package.json                # pnpm workspace 루트
└── pnpm-workspace.yaml
```

---

## 시작하기

### 사전 요구사항
- Node.js 22+
- pnpm 9+
- Redis (로컬 또는 Redis Cloud)
- Chrome 브라우저

### 설치

```bash
git clone https://github.com/youngbin03/notion-operator.git
cd notion-operator

# 의존성 설치
pnpm install

# 환경변수 설정
cp .env.example .env
```

### 환경변수 설정 (`.env`)

```env
# Deepgram API (https://deepgram.com)
DEEPGRAM_API_KEY=your_deepgram_key

# Anthropic Claude API (https://console.anthropic.com)
ANTHROPIC_API_KEY=your_anthropic_key

# Notion OAuth 앱 (https://www.notion.so/my-integrations)
NOTION_CLIENT_ID=your_notion_client_id
NOTION_CLIENT_SECRET=your_notion_client_secret

# 서버 URL (Chrome Extension에서 OAuth 콜백으로 사용)
SERVER_URL=http://localhost:3000

# Redis
REDIS_URL=redis://localhost:6379
```

### 실행

```bash
# Redis 시작 (별도 터미널)
redis-server

# 백엔드 서버 시작
pnpm --filter @notion-ai/server dev

# Chrome Extension 빌드 (개발 모드)
pnpm --filter @notion-ai/extension dev
```

### Chrome Extension 로드

1. Chrome에서 `chrome://extensions` 접속
2. **개발자 모드** 활성화
3. **압축해제된 확장 프로그램 로드** 클릭
4. `packages/extension/.output/chrome-mv3` 폴더 선택

---

## 주요 구현 특징

### AI 파이프라인 설계
- **듀얼 AI 전략**: 실시간성이 필요한 분류/감지는 Claude Haiku(빠름), 최종 분석과 명령 실행은 Claude Sonnet(정확) 사용
- **엔티티 메모리**: 회의 중 언급된 사람, 프로젝트, 날짜를 추적하여 명령 해석 정확도 향상
- **시맨틱 매핑**: Notion 워크스페이스 구조를 사전 분석하여 명령어를 적절한 DB/페이지에 자동 매핑

### Notion 통합 전략
- **Rate Limit 대응**: BullMQ로 180req/min 제한 내에서 안정적인 큐잉
- **Redis 캐싱**: 시맨틱 맵, 페이지 구조를 캐싱하여 API 호출 최소화
- **MCP 프로토콜**: 복잡한 Notion 쿼리에 Model Context Protocol 활용

### 오디오 처리
- **탭 + 마이크 동시 캡처**: Chrome `tabCapture` API와 `getUserMedia` 병합
- **AudioWorklet 폴백**: AudioWorklet 미지원 환경에서 ScriptProcessor로 자동 전환
- **백프레셔 처리**: WebSocket 연결 상태에 따른 오디오 스트리밍 흐름 제어

### 에러 처리 패턴
```typescript
// throw 대신 Result 패턴 사용
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

const result = await executeNotionCommand(command);
if (!result.ok) {
  logger.error('Command failed:', result.error);
  return;
}
```

---

## API 엔드포인트

| Method | Endpoint | 설명 |
|--------|----------|------|
| `GET` | `/auth/notion` | Notion OAuth 시작 |
| `GET` | `/auth/callback` | OAuth 콜백 처리 |
| `POST` | `/meetings/process` | 회의 전사 처리 → Notion 문서화 |
| `GET` | `/workspace/scan` | Notion 워크스페이스 구조 스캔 |
| `POST` | `/commands/execute` | 음성 명령 실행 |
| `WS` | `:3001` | Deepgram 오디오 스트리밍 프록시 |

---

## 개발 스크립트

```bash
# 전체 빌드
pnpm build

# 타입 체크
pnpm type-check

# 린트
pnpm lint

# 서버 개발
pnpm --filter @notion-ai/server dev

# Extension 개발
pnpm --filter @notion-ai/extension dev
```

---

## 라이선스

MIT License — 자유롭게 사용, 수정, 배포 가능합니다.
