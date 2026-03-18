import Anthropic from '@anthropic-ai/sdk';
import type { ParsedCommand, FilterCondition, PropertyUpdate } from '@notion-ai/shared';

// ── 모델 ──────────────────────────────────────────────────────────
const MODEL = 'claude-haiku-4-5-20251001';

// ── 시스템 프롬프트 빌더 ──────────────────────────────────────────

function buildSystemPrompt(knowledgeContext: string): string {
  return `유저가 AI 비서에게 내린 명령을 해석하라.
워크스페이스의 실제 구조를 바탕으로 정확히 해석해야 한다.

## 명령 타입

### 1. query_and_display
기존 데이터를 조회하여 회의록에 정리.
예: "2차 스프린트 미완료 백로그 정리해줘"
→ targetDb: "백로그"
→ filterConditions: [
    { prop: "Sprint Board", op: "equals", value: "아지토 스프린트 2차" },
    { prop: "상태", op: "not_equals", value: "완료" }
  ]
→ displayFormat: "table"

### 2. move_items
기존 항목을 다른 분류/스프린트로 이동.
예: "프론트 관련 백로그를 3차 스프린트로 옮겨줘"
→ sourceFilter: [{ prop: "선택", op: "equals", value: "프론트" }]
→ targetRelation: { prop: "Sprint Board", value: "아지토 스프린트 3차" }
→ resetStatus: "시작 전"

### 3. create_items
새 항목을 기존 DB 스키마에 맞게 생성.
예: "인터뷰 관련 할일 3차 백로그에 추가해줘: 유저 인터뷰 5명, 결과 정리, 인사이트 도출"
→ targetDb: "백로그"
→ items: ["유저 인터뷰 5명", "결과 정리", "인사이트 도출"]
→ defaultProperties: { "Sprint Board": "아지토 스프린트 3차" }

### 4. update_properties
기존 항목의 속성 변경.
예: "프론트는 김성은이 담당"
→ targets: [{ filter: { prop: "선택", value: "프론트" }, db: "백로그" }]
→ updates: [{ prop: "담당자", value: "김성은" }]

### 5. summarize
현재 상태를 집계/요약하여 회의록에 삽입.
예: "3차 스프린트 현황 요약해줘"
→ scope: { sprint: "아지토 스프린트 3차" }
→ groupBy: "선택"

### 6. navigate
페이지 이동.
예: "2차 스프린트 회의록 열어줘"
→ targetQuery: "아지토 스프린트 2차"

## 중요 규칙
- 반환하는 모든 값(DB명, 속성명, 옵션명, 스프린트명, 팀원명)은 아래 knowledge context에 실제로 존재하는 값이어야 한다.
- 존재하지 않는 값을 추측하거나 만들어내면 안 된다.
- 매핑이 애매하면 ambiguous: true + ambiguityReason 설명.
- confidence는 0.0~1.0 (명령 해석의 확실성).

${knowledgeContext}

## 출력 형식 (JSON만 반환, 다른 텍스트 없음)
{
  "commandType": "query_and_display|move_items|create_items|update_properties|summarize|navigate",
  "targetDb": "DB명 (해당 시)",
  "filterConditions": [{ "prop": "속성명", "op": "equals|not_equals|contains", "value": "값" }],
  "sourceFilter": [{ "prop": "속성명", "op": "equals|not_equals|contains", "value": "값" }],
  "items": ["항목1", "항목2"],
  "targetRelation": { "prop": "관계 속성명", "value": "대상 항목명" },
  "updates": [{ "prop": "속성명", "value": "값" }],
  "targets": [{ "filter": { "prop": "속성명", "value": "값" }, "db": "DB명" }],
  "scope": { "sprint": "스프린트명" },
  "groupBy": "속성명",
  "displayFormat": "table|list|summary",
  "resetStatus": "상태값",
  "defaultProperties": { "속성명": "값" },
  "targetQuery": "검색어",
  "confidence": 0.0~1.0,
  "ambiguous": false,
  "ambiguityReason": "애매한 이유 (ambiguous=true일 때)"
}`;
}

// ── 입출력 타입 ───────────────────────────────────────────────────

export interface CommandParseInput {
  text:             string;
  knowledgeContext: string;
}

// ── parseCommand ──────────────────────────────────────────────────

export async function parseCommand(
  input: CommandParseInput,
): Promise<ParsedCommand> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client = new Anthropic({ apiKey });

  try {
    const response = await client.messages.create({
      model:      MODEL,
      max_tokens: 512,
      system:     buildSystemPrompt(input.knowledgeContext),
      messages:   [{ role: 'user', content: input.text }],
    });

    const raw = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();

    const start = raw.indexOf('{');
    const end   = raw.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('JSON not found in response');

    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;

    // ── 필드 정규화 ─────────────────────────────────────────────

    const commandType = parsed['commandType'] as ParsedCommand['commandType'] ?? 'query_and_display';

    const result: ParsedCommand = {
      commandType,
      confidence: (parsed['confidence'] as number | undefined) ?? 0.5,
      ambiguous:  (parsed['ambiguous'] as boolean | undefined) ?? false,
    };

    // move_items: sourceFilter → filterConditions
    const filterSource = (parsed['filterConditions'] ?? parsed['sourceFilter']) as FilterCondition[] | undefined;
    if (filterSource?.length) result.filterConditions = filterSource;

    if (typeof parsed['targetDb'] === 'string')   result.targetDb      = parsed['targetDb'];
    const fmt = parsed['displayFormat'];
    if (fmt === 'table' || fmt === 'list' || fmt === 'summary') result.displayFormat = fmt;
    if (typeof parsed['resetStatus'] === 'string') result.resetStatus   = parsed['resetStatus'];
    if (typeof parsed['targetQuery'] === 'string') result.targetQuery   = parsed['targetQuery'];
    if (typeof parsed['ambiguityReason'] === 'string') result.ambiguityReason = parsed['ambiguityReason'];

    if (Array.isArray(parsed['items'])) {
      result.items = (parsed['items'] as unknown[]).map(String);
    }

    if (parsed['targetRelation'] && typeof parsed['targetRelation'] === 'object') {
      const tr = parsed['targetRelation'] as { prop?: string; value?: string };
      if (tr.prop && tr.value) result.targetRelation = { prop: tr.prop, value: tr.value };
    }

    if (Array.isArray(parsed['updates'])) {
      result.updates = (parsed['updates'] as PropertyUpdate[]).filter(
        (u) => u.prop && u.value,
      );
    }

    if (parsed['scope'] && typeof parsed['scope'] === 'object') {
      result.scope = parsed['scope'] as Record<string, string>;
    }

    if (parsed['defaultProperties'] && typeof parsed['defaultProperties'] === 'object') {
      result.defaultProperties = parsed['defaultProperties'] as Record<string, string>;
    }

    return result;
  } catch (err) {
    console.warn('[command-parser] error:', err);
    return {
      commandType: 'query_and_display',
      confidence:  0,
      ambiguous:   true,
      ambiguityReason: `파싱 실패: ${String(err)}`,
    };
  }
}
