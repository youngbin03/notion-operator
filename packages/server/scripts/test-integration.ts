/**
 * Phase 0 통합 테스트: Deepgram 전사 → Claude AI Agent → Notion API
 *
 * 실행:
 *   pnpm --filter server test:integration
 *
 * 필요 환경변수 (.env):
 *   ANTHROPIC_API_KEY        - Anthropic API 키
 *   NOTION_API_KEY           - Notion Integration 토큰
 *   NOTION_PARENT_PAGE_ID    - 회의록이 생성될 부모 페이지 ID
 *   NOTION_KANBAN_DB_ID      - 스프린트 칸반보드 DB ID (없으면 skip)
 *   NOTION_ACTION_ITEMS_DB_ID - 액션 아이템 DB ID (없으면 skip)
 */

import {
  runMeetingAgent,
  type CreateMeetingNoteInput,
  type UpdateKanbanStatusInput,
  type AddActionItemInput,
} from '../src/services/ai/agent.js';
import { createPageWithMarkdown, appendTranscript } from '../src/services/notion/pages.js';
import { queryDatabase, createDatabaseItem, updateDatabaseItem } from '../src/services/notion/databases.js';

// ── 환경변수 ────────────────────────────────────────────────────

const ENV = {
  parentPageId: process.env['NOTION_PARENT_PAGE_ID'] ?? '',
  kanbanDbId: process.env['NOTION_KANBAN_DB_ID'] ?? '',
  actionItemsDbId: process.env['NOTION_ACTION_ITEMS_DB_ID'] ?? '',
};

if (!ENV.parentPageId) {
  console.error('❌ NOTION_PARENT_PAGE_ID 환경변수가 필요합니다.');
  process.exit(1);
}

// ── 샘플 전사 텍스트 ────────────────────────────────────────────

const TRANSCRIPT = `
김철수: 안녕하세요, 오늘 주간 회의 시작하겠습니다. 참석자는 저 김철수, 이영희, 박민수입니다.
이영희: 네, 안녕하세요.
박민수: 안녕하세요.
김철수: 먼저 스프린트 3 진행상황부터 봐볼까요. 이영희님, 대시보드 어떻게 되고 있나요?
이영희: 대시보드 와이어프레임은 확정했고요, 지금 차트 컴포넌트 개발 중입니다. 이번 주 금요일까지는 완료할 수 있을 것 같아요.
김철수: 좋습니다. 저는 로그인 기능 기본 구현 완료했고, OAuth 소셜 로그인만 남았습니다. 수요일까지 끝내겠습니다.
박민수: QA 쪽은 테스트 시나리오 작성 중인데, 목요일까지 완료하겠습니다.
김철수: 네, 그러면 릴리즈 일정은 3월 28일 목표로 하고, QA 기간은 24일부터 27일로 잡겠습니다.
이영희: 아, 그리고 유저 인터뷰 공유드릴게요. 지금까지 5명 완료했고 3명 더 남았어요. 주요 피드백은 온보딩 플로우를 좀 더 단순화해달라는 거였어요.
`.trim();

// ── 헬퍼 ────────────────────────────────────────────────────────

const errors: Array<{ step: string; error: string }> = [];

function ok(step: string, msg: string): void {
  console.log(`  ✅ ${step}: ${msg}`);
}

function fail(step: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.log(`  ❌ ${step}: ${msg}`);
  errors.push({ step, error: msg });
}

function step(label: string): void {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  ${label}`);
  console.log('─'.repeat(60));
}

/** CreateMeetingNoteInput → 마크다운 문자열 변환 */
function buildMarkdown(input: CreateMeetingNoteInput): string {
  const lines: string[] = [
    `# ${input.title}`,
    '',
    '## 참석자',
    '',
    ...input.attendees.map((a) => `- ${a}`),
    '',
    '## 요약',
    '',
    input.summary,
  ];

  for (const section of input.sections) {
    lines.push('', `## ${section.heading}`, '', section.content_markdown);
  }

  return lines.join('\n');
}

// ── Step 1: Claude AI Agent 실행 ────────────────────────────────

step('Step 1 — Claude AI Agent: 전사 텍스트 분석');
console.log('  ⏳ Claude 분석 중...');

let agentResult: Awaited<ReturnType<typeof runMeetingAgent>>;
try {
  agentResult = await runMeetingAgent(TRANSCRIPT);
  ok('agent', `tool 호출 ${agentResult.toolCalls.length}건 생성`);
  for (const call of agentResult.toolCalls) {
    console.log(`     → ${call.name}`);
  }
} catch (err) {
  fail('agent', err);
  console.log('\n❌ Claude Agent 실패로 통합 테스트를 중단합니다.');
  process.exit(1);
}

// ── Step 2: tool 호출 순서대로 실행 ────────────────────────────

let meetingPageId: string | null = null;
let meetingPageUrl: string | null = null;

step('Step 2 — Tool 호출 → Notion API 실행');

for (const call of agentResult.toolCalls) {
  console.log(`\n  📌 ${call.name}`);

  switch (call.name) {

    // ── create_meeting_note ──────────────────────────────────
    case 'create_meeting_note': {
      const input = call.input as CreateMeetingNoteInput;
      try {
        const markdown = buildMarkdown(input);
        const page = await createPageWithMarkdown(ENV.parentPageId, input.title, markdown);
        meetingPageId = page.id;
        meetingPageUrl = page.url;

        // 전사 원문도 페이지에 append
        await appendTranscript(page.id, TRANSCRIPT);

        ok('create_meeting_note', `페이지 생성 완료`);
        console.log(`     제목     : ${input.title}`);
        console.log(`     참석자   : ${input.attendees.join(', ')}`);
        console.log(`     섹션     : ${input.sections.length}개`);
        console.log(`     URL      : ${page.url}`);
      } catch (err) {
        fail('create_meeting_note', err);
      }
      break;
    }

    // ── update_kanban_status ─────────────────────────────────
    case 'update_kanban_status': {
      const input = call.input as UpdateKanbanStatusInput;

      if (!ENV.kanbanDbId) {
        console.log('     ⚠️  NOTION_KANBAN_DB_ID 미설정 — skip');
        break;
      }

      try {
        // 제목으로 DB 항목 검색
        const queryResult = await queryDatabase(ENV.kanbanDbId, {
          property: 'Name',
          title: { contains: input.item_title },
        });

        if (queryResult.results.length === 0) {
          console.log(`     ⚠️  "${input.item_title}" 항목을 DB에서 찾지 못함 — skip`);
          break;
        }

        const pageId = queryResult.results[0]!.id;
        await updateDatabaseItem(pageId, {
          // Notion DB의 Status 속성명은 워크스페이스마다 다를 수 있음
          Status: { select: { name: input.new_status } },
        });

        ok('update_kanban_status', `상태 변경 완료`);
        console.log(`     작업     : ${input.item_title}`);
        console.log(`     변경     : ${input.old_status} → ${input.new_status}`);
        console.log(`     담당자   : ${input.assignee}`);
      } catch (err) {
        fail('update_kanban_status', err);
      }
      break;
    }

    // ── add_action_item ──────────────────────────────────────
    case 'add_action_item': {
      const input = call.input as AddActionItemInput;

      if (!ENV.actionItemsDbId) {
        console.log('     ⚠️  NOTION_ACTION_ITEMS_DB_ID 미설정 — skip');
        break;
      }

      try {
        const item = await createDatabaseItem(ENV.actionItemsDbId, {
          // Notion DB 속성명은 워크스페이스마다 다를 수 있음
          Name: { title: [{ text: { content: input.title } }] },
          Assignee: { rich_text: [{ text: { content: input.assignee } }] },
          'Due Date': { date: { start: input.due_date } },
          Priority: { select: { name: input.priority } },
          Status: { select: { name: '할 일' } },
        });

        ok('add_action_item', `레코드 생성 완료`);
        console.log(`     내용     : ${input.title}`);
        console.log(`     담당자   : ${input.assignee}`);
        console.log(`     마감일   : ${input.due_date}`);
        console.log(`     우선순위 : ${input.priority}`);
        console.log(`     URL      : ${item.url}`);
      } catch (err) {
        fail('add_action_item', err);
      }
      break;
    }

    default:
      console.log(`     ⚠️  알 수 없는 tool: ${call.name} — skip`);
  }
}

// ── 최종 요약 ───────────────────────────────────────────────────

console.log(`\n${'━'.repeat(60)}`);
console.log('  Phase 0 기술 검증 결과');
console.log('━'.repeat(60));

console.log(`\n  📋 실행된 tool 호출: ${agentResult.toolCalls.length}건`);
for (const call of agentResult.toolCalls) {
  const hasError = errors.some((e) => e.step === call.name);
  console.log(`     ${hasError ? '❌' : '✅'} ${call.name}`);
}

if (meetingPageUrl) {
  console.log(`\n  🔗 생성된 회의록 페이지:`);
  console.log(`     ${meetingPageUrl}`);
}

if (errors.length > 0) {
  console.log(`\n  ⚠️  실패 목록 (${errors.length}건):`);
  for (const e of errors) {
    console.log(`     • [${e.step}] ${e.error}`);
  }
  console.log('');
} else {
  console.log('\n  🎉 모든 단계 성공 — Phase 0 기술 검증 완료!\n');
}

console.log('━'.repeat(60) + '\n');
