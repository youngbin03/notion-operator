import Anthropic from '@anthropic-ai/sdk';
import type { ClassifiedEvent } from './classifier.js';
import { MeetingEventType } from './classifier.js';
import { executeNotionAction, type WorkspaceConfig } from '../notion/executor.js';
import type { ActionResult } from '@notion-ai/shared';

// ── 상수 ─────────────────────────────────────────────────────────

const STRUCTURER_MODEL = 'claude-sonnet-4-20250514';

export interface StructuredResult {
  actions: ActionResult[];
  summary: string;
}

// ── Tool 정의 ─────────────────────────────────────────────────────

const ALL_TOOLS: Anthropic.Tool[] = [
  {
    name: 'update_kanban_status',
    description: 'Notion 칸반보드에서 작업 항목의 상태를 변경한다.',
    input_schema: {
      type: 'object',
      properties: {
        item_title: { type: 'string', description: '작업 항목 이름' },
        old_status: { type: 'string', description: '현재 상태' },
        new_status: { type: 'string', description: '변경할 상태' },
        assignee:   { type: 'string', description: '담당자 이름' },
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
        title:    { type: 'string', description: '액션 아이템 내용' },
        assignee: { type: 'string', description: '담당자 이름' },
        due_date: { type: 'string', description: '마감일 (YYYY-MM-DD)' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'], description: '우선순위' },
      },
      required: ['title', 'assignee', 'due_date', 'priority'],
    },
  },
];

// ── 프롬프트 빌더 ─────────────────────────────────────────────────

function buildPrompt(events: ClassifiedEvent[]): string {
  const lines = events.map((e, i) => {
    const data = JSON.stringify(e.extractedData, null, 2);
    return `[${i + 1}] ${e.type} (confidence: ${e.confidence.toFixed(2)})\n  텍스트: ${e.rawText}\n  추출: ${data}`;
  });
  return `다음은 회의 중 분류된 이벤트 목록이다. 각 이벤트를 분석하여 적절한 Notion 액션을 실행해라.\n\n${lines.join('\n\n')}`;
}

// ── structureEvents ───────────────────────────────────────────────

export async function structureEvents(
  events: ClassifiedEvent[],
  config: WorkspaceConfig,
): Promise<StructuredResult> {
  // 액션 가능한 이벤트만 처리
  const actionable = events.filter((e) =>
    e.type === MeetingEventType.STATUS_UPDATE ||
    e.type === MeetingEventType.ACTION_ITEM,
  );

  if (actionable.length === 0) {
    return { actions: [], summary: '처리할 액션 이벤트 없음' };
  }

  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  // 설정된 DB에 맞는 도구만 활성화
  const tools = ALL_TOOLS.filter((t) => {
    if (t.name === 'update_kanban_status') return !!config.kanbanDbId;
    if (t.name === 'add_action_item')      return !!config.actionItemsDbId;
    return false;
  });

  if (tools.length === 0) {
    return { actions: [], summary: '활성화된 Notion DB 없음 (설정 필요)' };
  }

  const client = new Anthropic({ apiKey });
  const actions: ActionResult[] = [];

  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: buildPrompt(actionable) },
  ];

  // agentic loop
  while (true) {
    const response = await client.messages.create({
      model:      STRUCTURER_MODEL,
      max_tokens: 2048,
      system:     '너는 회의 이벤트를 분석하여 Notion에 적절한 액션을 수행하는 AI다. 도구를 사용하여 직접 실행해라. 중복 실행하지 마라.',
      tools,
      messages,
    });

    messages.push({ role: 'assistant', content: response.content });

    const toolUseBlocks = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolUseBlocks.length === 0 || response.stop_reason === 'end_turn') {
      const summary = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      return { actions, summary };
    }

    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const block of toolUseBlocks) {
      let result: ActionResult;
      try {
        result = await executeNotionAction(
          block.name,
          block.input as Record<string, unknown>,
          config,
        );
      } catch (err) {
        result = { type: block.name, status: 'error', detail: String(err) };
      }
      actions.push(result);
      console.log(`[structurer] ${block.name}: ${result.status} — ${result.detail}`);

      toolResults.push({
        type:        'tool_result',
        tool_use_id: block.id,
        content:     JSON.stringify({ ok: result.status === 'ok', detail: result.detail }),
      });
    }

    messages.push({ role: 'user', content: toolResults });
  }
}
