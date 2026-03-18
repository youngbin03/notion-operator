import Anthropic from '@anthropic-ai/sdk';
import { executeNotionAction, type WorkspaceConfig } from '../notion/executor.js';
import type { ActionResult } from '@notion-ai/shared';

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
    description: 'Notion 액션 아이템 데이터베이스에 새 항목을 등록한다.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '액션 아이템 내용' },
        assignee: { type: 'string', description: '담당자 이름' },
        due_date: { type: 'string', description: '마감일 (YYYY-MM-DD)' },
        priority: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: '우선순위',
        },
      },
      required: ['title', 'assignee', 'due_date', 'priority'],
    },
  },
];

// ── 시스템 프롬프트 빌더 ─────────────────────────────────────────

function buildSystemPrompt(config: WorkspaceConfig): string {
  const features: string[] = ['- create_meeting_note: 항상 호출 (회의 전체 구조화)'];
  if (config.kanbanDbId) features.push('- update_kanban_status: 진행 상황이 보고된 작업 상태 업데이트');
  if (config.actionItemsDbId) features.push('- add_action_item: 마감일·담당자가 명시된 업무 등록');

  // 실제 DB 스키마에서 상태값 추출
  const kanbanStatusOptions = config.kanbanDbSchema?.statusProp?.options;
  const actionStatusOptions = config.actionItemsDbSchema?.statusProp?.options;

  const kanbanStatusStr = kanbanStatusOptions?.length
    ? kanbanStatusOptions.map((o) => `"${o}"`).join(' | ')
    : '"백로그" | "진행중" | "완료" | "보류"';

  const actionStatusStr = actionStatusOptions?.length
    ? actionStatusOptions.map((o) => `"${o}"`).join(' | ')
    : '"Not started" | "In progress" | "Done"';

  return `너는 회의의 AI 비서다.
전사 텍스트를 분석하여 적절한 도구를 호출하라.
한국어 전사 텍스트를 처리한다.

## 워크스페이스 매핑

**Notion 데이터베이스 구조:**
- 회의록 DB: title, attendees(multi_select), date, summary
- 칸반보드 DB: title, status(select), assignee, sprint
  - 상태값 (반드시 이 중 하나만 사용): ${kanbanStatusStr}
- 액션 아이템 DB: title, assignee, due_date(date), priority(select: high/medium/low), status
  - 상태값 (반드시 이 중 하나만 사용): ${actionStatusStr}

## 활성화된 기능
${features.join('\n')}

**도구 호출 규칙:**
1. 회의가 시작되면 반드시 create_meeting_note를 호출하여 전체 회의를 구조화
2. 진행 상황이 보고된 작업은 update_kanban_status로 상태 업데이트
3. 마감일과 담당자가 명시된 업무는 add_action_item으로 등록
4. 하나의 전사에서 여러 tool을 순서대로 호출할 수 있음`;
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
