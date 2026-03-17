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

## 디렉토리 구조
packages/extension - Chrome Extension
packages/server - Backend 서버
packages/shared - 공유 타입/상수
