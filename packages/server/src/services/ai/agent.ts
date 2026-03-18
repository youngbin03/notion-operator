import Anthropic from '@anthropic-ai/sdk';
import { executeNotionAction, type WorkspaceConfig } from '../notion/executor.js';
import type { ActionResult } from '@notion-ai/shared';
import type { PageSnapshot, SnapshotDb } from '../notion/page-snapshot.js';
import { buildKnowledgeContext } from './context-builder.js';

const MODEL = 'claude-sonnet-4-20250514';

// ── Tool 입력 타입 ──────────────────────────────────────────────

export interface CreateMeetingNoteInput {
  title: string;
  attendees: string[];
  summary: string;
  sections: Array<{ heading: string; content_markdown: string }>;
}

export interface UpdateKanbanStatusInput {
  item_title: string;
  old_status: string;
  new_status: string;
  assignee: string;
}

export interface AddActionItemInput {
  title: string;
  assignee: string;
  due_date: string;
  priority: 'high' | 'medium' | 'low';
}

export type ToolInput =
  | ({ tool: 'create_meeting_note' } & CreateMeetingNoteInput)
  | ({ tool: 'update_kanban_status' } & UpdateKanbanStatusInput)
  | ({ tool: 'add_action_item' } & AddActionItemInput);

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface AgentResult {
  toolCalls: ToolCall[];
  actions: ActionResult[];
  finalText: string;
  pageUrl?: string | undefined;
}

// ── Tool 정의 ───────────────────────────────────────────────────

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'create_meeting_note',
    description: 'Notion에 회의록 페이지를 생성한다. 회의 전체 내용을 구조화하여 저장.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '회의록 제목 (예: 2026-03-18 주간회의)' },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: '참석자 이름 목록',
        },
        summary: { type: 'string', description: '회의 전체 요약 (2-3문장)' },
        sections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string', description: '섹션 제목' },
              content_markdown: { type: 'string', description: '섹션 내용 (마크다운)' },
            },
            required: ['heading', 'content_markdown'],
          },
          description: '회의록 섹션 목록',
        },
      },
      required: ['title', 'attendees', 'summary', 'sections'],
    },
  },
  {
    name: 'update_kanban_status',
    description: 'Notion 칸반보드에서 작업 항목의 상태를 변경한다.',
    input_schema: {
      type: 'object',
      properties: {
        item_title: { type: 'string', description: '작업 항목 이름' },
        old_status: { type: 'string', description: '현재 상태' },
        new_status: { type: 'string', description: '변경할 상태' },
        assignee: { type: 'string', description: '담당자 이름' },
      },
      required: ['item_title', 'old_status', 'new_status', 'assignee'],
    },
  },
  {
    name: 'add_action_item',
    description: 'Notion 액션 아이템 데이터베이스에 새 항목을 등록한다. title만 필수이며, 나머지는 회의에서 명시된 경우에만 설정한다.',
    input_schema: {
      type: 'object',
      properties: {
        title:    { type: 'string', description: '액션 아이템 내용 (필수)' },
        assignee: { type: 'string', description: '담당자 이름. 회의에서 명시되지 않았으면 생략.' },
        due_date: { type: 'string', description: '마감일 YYYY-MM-DD. 회의에서 명시되지 않았으면 생략.' },
        priority: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: '우선순위. 회의에서 명시되지 않았으면 생략.',
        },
      },
      required: ['title'],
    },
  },
];

// ── 스냅샷 컨텍스트 빌더 ────────────────────────────────────────

function buildSnapshotContext(snapshot: PageSnapshot): string {
  if (snapshot.databases.length === 0) return '';

  const lines: string[] = [
    '',
    '## 기존 Notion 데이터 (세션 시작 시 읽어온 스냅샷)',
    '',
    '> **중요:** 아래 목록에 있는 항목을 언급하는 경우 반드시 정확한 제목을 그대로 사용하세요.',
    '> 새 항목과 기존 항목을 구별해 불필요한 중복을 방지하세요.',
  ];

  const roleLabel: Record<SnapshotDb['role'], string> = {
    kanban:       '칸반보드 (update_kanban_status 대상)',
    action_items: '액션 아이템 DB (add_action_item 중복 방지)',
    general:      '기타 DB',
  };

  for (const db of snapshot.databases) {
    lines.push('');
    lines.push(`### ${db.name} — ${roleLabel[db.role]}`);
    if (db.items.length === 0) {
      lines.push('_(항목 없음)_');
    } else {
      for (const item of db.items) {
        lines.push(`- **${item.title}** (현재 상태: ${item.status || '없음'})`);
      }
    }
  }

  return lines.join('\n');
}

// ── 시스템 프롬프트 빌더 ─────────────────────────────────────────

function buildSystemPrompt(config: WorkspaceConfig): string {
  const features: string[] = ['- create_meeting_note: 항상 호출 (회의 전체 구조화)'];
  if (config.kanbanDbId)      features.push('- update_kanban_status: 진행 상황이 보고된 작업 상태 업데이트');
  if (config.actionItemsDbId) features.push('- add_action_item: 마감일·담당자가 명시된 업무 등록');

  // 칸반 상태 옵션
  const kanbanStatusOptions = config.kanbanDbSchema?.statusProp?.options;
  const kanbanStatusStr     = kanbanStatusOptions?.length
    ? kanbanStatusOptions.map((o) => `"${o}"`).join(' | ')
    : '"백로그" | "진행 중" | "완료" | "보류"';

  // 액션 아이템 상태 옵션
  const actionStatusOptions = config.actionItemsDbSchema?.statusProp?.options;
  const actionStatusStr     = actionStatusOptions?.length
    ? actionStatusOptions.map((o) => `"${o}"`).join(' | ')
    : '"시작 전" | "진행 중" | "완료"';

  // 우선순위 옵션
  const priorityOptions = config.actionItemsDbSchema?.priorityOptions;
  const priorityStr     = priorityOptions?.length
    ? priorityOptions.map((o) => `"${o}"`).join(' | ')
    : '"높음" | "중간" | "낮음"';

  // 칸반 상태 속성명
  const kanbanStatusName  = config.kanbanDbSchema?.statusProp?.name  ?? '상태';
  // 액션 아이템 우선순위 속성명
  const actionPriorityName = config.actionItemsDbSchema?.priorityProp ?? '우선순위';

  // knowledge가 있으면 풍부한 컨텍스트 우선, 없으면 snapshot 폴백
  const snapshotContext = config.knowledge
    ? buildKnowledgeContext(config.knowledge)
    : config.snapshot
      ? buildSnapshotContext(config.snapshot)
      : '';

  return `너는 회의의 AI 비서다.
전사 텍스트를 분석하여 적절한 도구를 호출하라.
한국어 전사 텍스트를 처리한다.

## 워크스페이스 매핑

**Notion 데이터베이스 구조:**
- 칸반보드 DB
  - ${kanbanStatusName} (반드시 아래 옵션 중 하나만 사용): ${kanbanStatusStr}
- 액션 아이템 DB
  - ${actionPriorityName} (반드시 아래 옵션 중 하나만 사용): ${priorityStr}
  - 상태 (반드시 아래 옵션 중 하나만 사용): ${actionStatusStr}

**주의:** 위에 나열된 옵션 이외의 값을 사용하면 오류가 발생합니다. 애매하면 null 또는 첫 번째 옵션을 사용하세요.

## 활성화된 기능
${features.join('\n')}

**도구 호출 규칙:**
1. 회의가 시작되면 반드시 create_meeting_note를 호출하여 전체 회의를 구조화
2. 진행 상황이 보고된 작업은 update_kanban_status로 상태 업데이트
3. 언급된 업무는 add_action_item으로 등록 (담당자·마감일·우선순위가 없어도 title만으로 즉시 생성)
4. 하나의 전사에서 여러 tool을 순서대로 호출할 수 있음

**항목 생성 규칙 (절대 위반 금지):**
- title은 반드시 포함
- assignee, due_date, priority는 회의 대화에서 명시된 경우에만 설정; 언급되지 않았으면 필드 자체를 생략
- 추측하여 채우지 마라 — "아마 담당자가 X일 것이다"라도 설정하지 않음
- 회의를 끊는 확인 질문 금지 — 정보가 부족해도 즉시 실행

**전사 기반 처리 규칙 (절대 위반 금지):**
- 전사 텍스트에 명시적으로 언급된 항목만 처리하라
- knowledge context나 스냅샷에 있는 기존 항목을 보고 추측하여 업데이트하거나 생성하지 마라
- 전사에 없는 내용은 절대 만들지 마라 — update_kanban_status, add_action_item 모두 해당
- 예: 전사에 "A 작업 완료됐어요"가 있어야만 A를 update; 없으면 knowledge에 A가 있어도 무시${snapshotContext}`;
}

// ── processTranscript: 실제 Notion 실행 포함 ────────────────────

export async function processTranscript(
  transcript: string,
  config: WorkspaceConfig,
): Promise<AgentResult> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required');

  const client = new Anthropic({ apiKey });

  const toolCalls: ToolCall[] = [];
  const actions: ActionResult[] = [];
  let pageUrl: string | undefined;

  const messages: Anthropic.MessageParam[] = [
    {
      role: 'user',
      content: `다음 회의 전사 텍스트를 분석하고 적절한 도구를 호출해줘:\n\n${transcript}`,
    },
  ];

  // agentic loop: tool_use가 없을 때까지 반복
  while (true) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: buildSystemPrompt(config),
      tools: TOOLS,
      messages,
    });

    messages.push({ role: 'assistant', content: response.content });

    const toolUseBlocks = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolUseBlocks.length === 0 || response.stop_reason === 'end_turn') {
      const finalText = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      return { toolCalls, actions, finalText, pageUrl };
    }

    // 각 tool 호출을 순차 실행 후 실제 결과를 Claude에 반환
    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const block of toolUseBlocks) {
      const call: ToolCall = {
        id: block.id,
        name: block.name,
        input: block.input as Record<string, unknown>,
      };
      toolCalls.push(call);

      let result: ActionResult;
      try {
        result = await executeNotionAction(block.name, call.input, config);
      } catch (err) {
        result = { type: block.name, status: 'error', detail: String(err) };
      }
      actions.push(result);

      // 첫 번째 pageUrl 기록 (create_meeting_note 결과)
      if (result.pageUrl && !pageUrl) pageUrl = result.pageUrl;

      console.log(`[agent] ${block.name}: ${result.status} — ${result.detail}`);

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: JSON.stringify({
          ok: result.status === 'ok',
          detail: result.detail,
          ...(result.pageUrl ? { pageUrl: result.pageUrl } : {}),
        }),
      });
    }

    messages.push({ role: 'user', content: toolResults });
  }
}

// ── Knowledge 세션 전용: 도구 없는 순수 텍스트 요약 ─────────────

export async function generateFinalSummary(
  transcript:       string,
  knowledgeContext: string,
): Promise<string> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required');

  const client = new Anthropic({ apiKey });

  const response = await client.messages.create({
    model:      MODEL,
    max_tokens: 2048,
    system: `너는 회의록 요약 전문가다.
아래 회의 전사를 분석하여 최종 요약을 작성하라.
${knowledgeContext ? `\n워크스페이스 컨텍스트:\n${knowledgeContext}\n` : ''}
규칙:
- 주요 논의 사항, 결정 사항, 다음 단계를 포함
- 전사에 명시적으로 언급된 내용만 포함
- 전사에 없는 항목을 추측하여 만들지 마라
- 마크다운 텍스트만 반환 (도구 호출 없음)
- 한국어로 작성`,
    messages: [{ role: 'user', content: transcript }],
  });

  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');

  return text;
}

// ── 하위 호환: PoC용 dry-run (Notion 미연동) ────────────────────

export async function runMeetingAgent(transcript: string): Promise<AgentResult> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required');

  const client = new Anthropic({ apiKey });

  const toolCalls: ToolCall[] = [];
  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: `다음 회의 전사 텍스트를 분석하고 적절한 도구를 호출해줘:\n\n${transcript}` },
  ];

  while (true) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: buildSystemPrompt({ parentPageId: '' }),
      tools: TOOLS,
      messages,
    });

    messages.push({ role: 'assistant', content: response.content });

    const toolUseBlocks = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolUseBlocks.length === 0 || response.stop_reason === 'end_turn') {
      const finalText = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      return { toolCalls, actions: [], finalText };
    }

    const toolResults: Anthropic.ToolResultBlockParam[] = toolUseBlocks.map((block) => {
      toolCalls.push({ id: block.id, name: block.name, input: block.input as Record<string, unknown> });
      return {
        type: 'tool_result',
        tool_use_id: block.id,
        content: JSON.stringify({ ok: true, message: `${block.name} 완료 (dry-run)` }),
      };
    });

    messages.push({ role: 'user', content: toolResults });
  }
}
