import Anthropic from '@anthropic-ai/sdk';
import type { ParsedCommand, FilterCondition, PropertyUpdate } from '@notion-ai/shared';
import type { VocabularyEntry } from './semantic-mapper.js';
import { extractJson } from '../../utils/extract-json.js';

// ── 모델 ──────────────────────────────────────────────────────────
const MODEL = 'claude-haiku-4-5-20251001';

// ── 입력 타입 ─────────────────────────────────────────────────────

export interface CommandParseInput {
  text: string;

  // ── 신규 경량 경로 (Phase A/B 결과, ~1200 토큰) ─────────────────
  /** Phase A: PageStructure.databases.map(d => d.sqlDefinition).join('\n\n') */
  sqlSchemas?:  string;
  /** Phase B: SemanticMap.vocabulary */
  vocabulary?:  Record<string, VocabularyEntry>;
  /** 팀원 이름 목록 */
  memberNames?: string[];

  // ── 레거시 경로 (buildKnowledgeContext 결과, ~4000 토큰) ─────────
  /** 이전 방식: 전체 항목 목록 포함 컨텍스트 */
  knowledgeContext?: string;
}

// ── 시스템 프롬프트 빌더 ──────────────────────────────────────────

/** 신규 경량 프롬프트 (~1200 토큰) */
function buildSemanticPrompt(
  sqlSchemas:   string,
  vocabulary?:  Record<string, VocabularyEntry>,
  memberNames?: string[],
): string {
  const vocabLines: string[] = [];
  if (vocabulary && Object.keys(vocabulary).length > 0) {
    for (const [term, entry] of Object.entries(vocabulary)) {
      const ctx = entry.context ? ` (${entry.context})` : '';
      vocabLines.push(`- "${term}" → ${entry.resolves_to} [${entry.type}${ctx}]`);
    }
  }

  const membersLine = memberNames?.length
    ? `\n팀원: ${memberNames.join(', ')}`
    : '';

  return `유저의 음성 명령을 해석하라.
아래는 워크스페이스의 DB 구조와 용어 사전이다.

## DB 스키마
${sqlSchemas.trim()}
${vocabLines.length > 0 ? `\n## 용어 사전\n${vocabLines.join('\n')}` : ''}${membersLine}

## 명령 타입
- query_and_display: DB 항목을 필터/조회하여 회의록에 정리 (정리/보여줘/뽑아줘/조회/리스트/목록)
- move_items: 기존 항목을 다른 관계(스프린트 등)로 이동
- create_items: 새 항목 생성 (추가/등록/만들어줘/넣어줘)
- update_properties: 기존 항목 속성 변경
- summarize: 현황 집계/요약 (통계/현황/몇 개/카운트)
- navigate: 페이지 열기
- fetch_page: 특정 페이지의 본문 내용을 통째로 가져와 회의록에 삽입 (targetPage 필드 사용)
- query_sub_db: 하위 페이지 안에 있는 DB를 조회 (targetPage + targetDb 필드 사용)

## 분류 규칙 (중요!)
1. "보여줘/정리해줘/뽑아줘/조회" + DB명 또는 필터 조건 → query_and_display
2. "보여줘/가져와" + 특정 페이지명(DB가 아닌 문서) → fetch_page
3. "지난/이전/저번 회의" + "요약/내용/뭐했어/알려줘" → query_sub_db, targetDb="회의록", displayFormat="summary", limit=1, sortBy="date_desc"
   ※ 이 경우 filters는 빈 배열 []로 두어라. 서버가 날짜 정렬로 처리한다. date_range 필터 절대 추가 금지.
4. "회의록 보여줘/목록/조회" (단순 목록, 요약 의도 없음) → query_and_display, targetDb="회의록", displayFormat="table"
5. fetch_page는 DB 필터 없이 페이지 본문을 통째로 가져올 때만 사용
6. query_and_display는 DB 속성으로 필터링하여 항목 목록을 조회할 때 사용
7. 키워드만으로 판단하지 말고, 대상이 DB인지 페이지인지를 기준으로 분류

## 중요
항목의 정확한 이름을 출력할 필요 없다.
"2차", "프론트" 같은 키워드만 추출하면 서버가 resolve한다.
용어 사전의 term을 그대로 value에 쓰면 된다.

## update_properties 규칙
- 특정 항목을 수정할 때 filters에 title 속성(이름/제목)으로 대상 특정: { "property": "이름", "value": "키워드", "op": "contains" }
- DB명 자체를 property로 쓰지 마라. DB의 실제 속성명을 사용하라.
- 상태 변경: updates에 { "property": "상태", "value": "진행 중" } 형태
- 우선순위 변경: updates에 { "property": "우선순위", "value": "높음" } 형태
- 날짜 변경: updates에 { "property": "날짜속성명", "value": "YYYY-MM-DD" } 형태

## 날짜 필터
날짜 속성에 대한 필터는 op: "date_range"를 사용하고 value에 상대 키워드를 넣는다.
상대 키워드: today(오늘), this_week(이번주), next_week(다음주), this_month(이번달), overdue(기한초과)
단일 날짜 비교: op: "after"|"before"|"on_or_after"|"on_or_before", value: "YYYY-MM-DD"

## 시간 기반 필터 (temporal)
항목의 생성일/수정일 기반 필터링. semantic 대신 temporal 키를 사용:
- "stale": 14일 이상 경과 + 미완료 (오래 방치된 항목)
- "recent": 최근 3일 이내 생성된 항목
- "old": 30일 이상된 항목
예: { "temporal": "stale" } — prop 불필요

## 출력 형식
{ 로 시작하고 } 로 끝나는 순수 JSON만 출력하라. 코드 펜스(\`\`\`)나 설명 텍스트를 절대 포함하지 마라.
{
  "commandType": "query_and_display|move_items|create_items|update_properties|summarize|navigate|fetch_page|query_sub_db",
  "targetDb": "DB명",
  "targetPage": "하위 페이지 검색어 (fetch_page/query_sub_db용)",
  "filters": [
    { "property": "속성명", "value": "값", "op": "equals|not_equals|contains" },
    { "property": "속성명", "semantic": "not_done|done|in_progress|not_started" },
    { "property": "날짜속성명", "op": "date_range", "value": "next_week" },
    { "temporal": "stale|recent|old" }
  ],
  "moveRelation": { "property": "관계속성명", "value": "이동 대상 키워드" },
  "resetStatus": "이동 후 초기화할 상태값",
  "items": ["생성할 항목1", "항목2"],
  "defaultProperties": { "속성명": "값" },
  "updates": [{ "property": "속성명", "value": "값" }],
  "scope": { "sprint": "스프린트 키워드" },
  "groupBy": "속성명",
  "displayFormat": "table|list|summary (기본값: table — 항목 목록 조회 시 항상 table 사용)",
  "limit": 1,
  "sortBy": "date_desc|date_asc",
  "targetQuery": "검색어",
  "confidence": 0.0~1.0,
  "ambiguous": false,
  "ambiguityReason": "이유 (ambiguous=true일 때)"
}

## 예시

입력: "2차 스프린트 미완료 백로그 정리해줘"
출력: {
  "commandType": "query_and_display",
  "targetDb": "백로그",
  "filters": [
    { "property": "🚀 Sprint Board", "value": "2차", "op": "contains" },
    { "property": "상태", "semantic": "not_done" }
  ],
  "confidence": 0.95, "ambiguous": false
}

입력: "프론트 백로그를 3차 스프린트로 옮겨줘"
출력: {
  "commandType": "move_items",
  "targetDb": "백로그",
  "filters": [
    { "property": "선택", "value": "프론트" },
    { "property": "상태", "semantic": "not_done" }
  ],
  "moveRelation": { "property": "🚀 Sprint Board", "value": "3차" },
  "confidence": 0.95, "ambiguous": false
}

입력: "다음 주 일정 보여줘"
출력: {
  "commandType": "query_and_display",
  "targetDb": "일정",
  "filters": [
    { "property": "시작날짜", "op": "date_range", "value": "next_week" }
  ],
  "displayFormat": "list",
  "confidence": 0.9, "ambiguous": false
}

입력: "1차 스프린트 우선순위 낮춰줘"
출력: {
  "commandType": "update_properties",
  "targetDb": "백로그",
  "filters": [
    { "property": "🚀 Sprint Board", "value": "1차", "op": "contains" }
  ],
  "updates": [{ "property": "우선순위", "value": "낮음" }],
  "confidence": 0.85, "ambiguous": false
}

입력: "로그인 태스크 마감기한 23일로 변경해줘"
출력: {
  "commandType": "update_properties",
  "targetDb": "백로그",
  "filters": [
    { "property": "이름", "value": "로그인", "op": "contains" }
  ],
  "updates": [{ "property": "마감기한", "value": "2026-03-23" }],
  "confidence": 0.9, "ambiguous": false
}

입력: "아지토 스프린트 3차 우선순위 높음으로 바꿔줘"
출력: {
  "commandType": "update_properties",
  "targetDb": "스프린트",
  "filters": [
    { "property": "이름", "value": "아지토", "op": "contains" },
    { "property": "이름", "value": "3차", "op": "contains" }
  ],
  "updates": [{ "property": "우선순위", "value": "높음" }],
  "confidence": 0.9, "ambiguous": false
}

입력: "아지토 스프린트 3차 진행 중으로 바꿔줘"
출력: {
  "commandType": "update_properties",
  "targetDb": "스프린트",
  "filters": [
    { "property": "이름", "value": "아지토", "op": "contains" },
    { "property": "이름", "value": "3차", "op": "contains" }
  ],
  "updates": [{ "property": "상태", "value": "진행 중" }],
  "confidence": 0.9, "ambiguous": false
}

입력: "개발 일정 페이지 내용 가져와줘"
출력: {
  "commandType": "fetch_page",
  "targetPage": "개발 일정",
  "confidence": 0.88, "ambiguous": false
}

입력: "기획 페이지 안에 있는 태스크 DB 조회해줘"
출력: {
  "commandType": "query_sub_db",
  "targetPage": "기획",
  "targetDb": "태스크",
  "confidence": 0.85, "ambiguous": false
}

입력: "지난 회의 내용 요약해줘"
출력: {
  "commandType": "query_sub_db",
  "targetDb": "회의록",
  "displayFormat": "summary",
  "limit": 1,
  "sortBy": "date_desc",
  "confidence": 0.9, "ambiguous": false
}

입력: "저번 회의 뭐했어"
출력: {
  "commandType": "query_sub_db",
  "targetDb": "회의록",
  "displayFormat": "summary",
  "limit": 1,
  "sortBy": "date_desc",
  "confidence": 0.9, "ambiguous": false
}

입력: "이전 회의 내용 알려줘"
출력: {
  "commandType": "query_sub_db",
  "targetDb": "회의록",
  "displayFormat": "summary",
  "limit": 1,
  "sortBy": "date_desc",
  "confidence": 0.9, "ambiguous": false
}

입력: "회의록 목록 보여줘"
출력: {
  "commandType": "query_and_display",
  "targetDb": "회의록",
  "displayFormat": "table",
  "confidence": 0.9, "ambiguous": false
}`;
}

/** 레거시 프롬프트 (~4000 토큰, 전체 항목 포함) */
function buildLegacyPrompt(knowledgeContext: string): string {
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

### 3. create_items
새 항목을 기존 DB 스키마에 맞게 생성.

### 4. update_properties
기존 항목의 속성 변경.

### 5. summarize
현재 상태를 집계/요약하여 회의록에 삽입.

### 6. navigate
페이지 이동.

## 중요 규칙
- 반환하는 모든 값은 아래 knowledge context에 실제로 존재하는 값이어야 한다.
- 매핑이 애매하면 ambiguous: true + ambiguityReason 설명.
- confidence는 0.0~1.0.

${knowledgeContext}

## 출력 형식 (단일 JSON 객체만 반환, 배열 금지, 다른 텍스트 없음)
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
  "displayFormat": "table|list|summary (기본값: table — 항목 목록 조회 시 항상 table 사용)",
  "resetStatus": "상태값",
  "defaultProperties": { "속성명": "값" },
  "targetQuery": "검색어",
  "confidence": 0.0~1.0,
  "ambiguous": false,
  "ambiguityReason": "애매한 이유 (ambiguous=true일 때)"
}`;
}


// ── 정규화: 신규 경량 포맷 → ParsedCommand ────────────────────────
//
// LLM 출력:
//   filters[].property  → filterConditions[].prop
//   filters[].semantic  → filterConditions[].semantic (passthrough)
//   filters[].op        → filterConditions[].op (default: 'equals')
//   moveRelation        → targetRelation (property → prop)
//   updates[].property  → updates[].prop

function normalizeSemanticOutput(raw: Record<string, unknown>): ParsedCommand {
  const commandType = raw['commandType'] as ParsedCommand['commandType'] ?? 'query_and_display';

  const result: ParsedCommand = {
    commandType,
    confidence: (raw['confidence'] as number | undefined) ?? 0.5,
    ambiguous:  (raw['ambiguous']  as boolean | undefined) ?? false,
  };

  // filters → filterConditions
  const rawFilters = raw['filters'] as Array<Record<string, unknown>> | undefined;
  if (rawFilters?.length) {
    result.filterConditions = rawFilters
      .map((f): FilterCondition | null => {
        // temporal 필터 (prop 불필요)
        const temporal = f['temporal'] as 'stale' | 'recent' | 'old' | undefined;
        if (temporal) {
          const fc: FilterCondition = { prop: '_temporal' };
          fc.temporal = temporal;
          return fc;
        }

        const prop = ((f['property'] ?? f['prop']) as string | undefined)?.trim() ?? '';
        if (!prop) return null;

        const semantic = f['semantic'] as FilterCondition['semantic'] | undefined;
        if (semantic) return { prop, semantic };

        return {
          prop,
          op:    (f['op'] as FilterCondition['op'])   ?? 'equals',
          value: (f['value'] as string | undefined)   ?? '',
        };
      })
      .filter((f): f is FilterCondition => f !== null);
  }

  // moveRelation → targetRelation
  const moveRel = (raw['moveRelation'] ?? raw['targetRelation']) as Record<string, unknown> | undefined;
  if (moveRel) {
    const prop  = ((moveRel['property'] ?? moveRel['prop']) as string | undefined)?.trim() ?? '';
    const value = (moveRel['value'] as string | undefined) ?? '';
    if (prop && value) result.targetRelation = { prop, value };
  }

  // updates[].property → prop
  if (Array.isArray(raw['updates'])) {
    result.updates = (raw['updates'] as Array<Record<string, unknown>>)
      .map((u): PropertyUpdate | null => {
        const prop  = ((u['property'] ?? u['prop']) as string | undefined)?.trim() ?? '';
        const value = (u['value'] as string | undefined) ?? '';
        return prop ? { prop, value } : null;
      })
      .filter((u): u is PropertyUpdate => u !== null);
  }

  if (typeof raw['targetDb']    === 'string') result.targetDb    = raw['targetDb'];
  if (typeof raw['resetStatus'] === 'string') result.resetStatus = raw['resetStatus'];
  // targetPage (fetch_page / query_sub_db) → targetQuery
  const targetPage = raw['targetPage'] ?? raw['targetQuery'];
  if (typeof targetPage === 'string') result.targetQuery = targetPage;
  if (typeof raw['ambiguityReason'] === 'string') result.ambiguityReason = raw['ambiguityReason'];
  if (typeof raw['groupBy']     === 'string') result.groupBy     = raw['groupBy'];
  const fmt = raw['displayFormat'];
  if (fmt === 'table' || fmt === 'list' || fmt === 'summary') result.displayFormat = fmt;

  if (Array.isArray(raw['items'])) {
    result.items = (raw['items'] as unknown[]).map(String);
  }
  if (raw['scope'] && typeof raw['scope'] === 'object') {
    result.scope = raw['scope'] as Record<string, string>;
  }
  if (raw['defaultProperties'] && typeof raw['defaultProperties'] === 'object') {
    result.defaultProperties = raw['defaultProperties'] as Record<string, string>;
  }
  if (typeof raw['limit']  === 'number') result.limit  = raw['limit'];
  if (typeof raw['sortBy'] === 'string')  result.sortBy = raw['sortBy'];

  return result;
}

// ── 정규화: 레거시 포맷 → ParsedCommand ──────────────────────────

function normalizeLegacyOutput(raw: Record<string, unknown>): ParsedCommand {
  const commandType = raw['commandType'] as ParsedCommand['commandType'] ?? 'query_and_display';

  const result: ParsedCommand = {
    commandType,
    confidence: (raw['confidence'] as number | undefined) ?? 0.5,
    ambiguous:  (raw['ambiguous']  as boolean | undefined) ?? false,
  };

  // move_items: sourceFilter → filterConditions
  const filterSource = (raw['filterConditions'] ?? raw['sourceFilter']) as FilterCondition[] | undefined;
  if (filterSource?.length) result.filterConditions = filterSource;

  if (typeof raw['targetDb']    === 'string') result.targetDb    = raw['targetDb'];
  const fmt = raw['displayFormat'];
  if (fmt === 'table' || fmt === 'list' || fmt === 'summary') result.displayFormat = fmt;
  if (typeof raw['resetStatus'] === 'string') result.resetStatus = raw['resetStatus'];
  if (typeof raw['targetQuery'] === 'string') result.targetQuery = raw['targetQuery'];
  if (typeof raw['ambiguityReason'] === 'string') result.ambiguityReason = raw['ambiguityReason'];

  if (Array.isArray(raw['items'])) {
    result.items = (raw['items'] as unknown[]).map(String);
  }

  const tr = raw['targetRelation'] as { prop?: string; value?: string } | undefined;
  if (tr?.prop && tr.value) result.targetRelation = { prop: tr.prop, value: tr.value };

  if (Array.isArray(raw['updates'])) {
    result.updates = (raw['updates'] as PropertyUpdate[]).filter((u) => u.prop && u.value);
  }
  if (raw['scope'] && typeof raw['scope'] === 'object') {
    result.scope = raw['scope'] as Record<string, string>;
  }
  if (raw['defaultProperties'] && typeof raw['defaultProperties'] === 'object') {
    result.defaultProperties = raw['defaultProperties'] as Record<string, string>;
  }

  return result;
}

// ── parseCommand ──────────────────────────────────────────────────

export async function parseCommand(
  input: CommandParseInput,
): Promise<ParsedCommand> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client = new Anthropic({ apiKey });

  // 경로 선택: sqlSchemas가 있으면 경량 경로, 없으면 레거시
  const useSemantic = !!input.sqlSchemas;
  const systemPrompt = useSemantic
    ? buildSemanticPrompt(input.sqlSchemas!, input.vocabulary, input.memberNames)
    : buildLegacyPrompt(input.knowledgeContext ?? '');

  try {
    const response = await client.messages.create({
      model:      MODEL,
      max_tokens: useSemantic ? 512 : 768,
      system:     systemPrompt,
      messages:   [{ role: 'user', content: input.text }],
    });

    const raw = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const parsed = extractJson(raw);
    if (!parsed) {
      console.error(`[command-parser] JSON 추출 실패, 원본:\n${raw.substring(0, 200)}`);
      throw new Error('JSON not found in response');
    }

    return useSemantic
      ? normalizeSemanticOutput(parsed)
      : normalizeLegacyOutput(parsed);
  } catch (err) {
    console.warn('[command-parser] error:', err);
    return {
      commandType:     'query_and_display',
      confidence:      0,
      ambiguous:       true,
      ambiguityReason: `파싱 실패: ${String(err)}`,
    };
  }
}
