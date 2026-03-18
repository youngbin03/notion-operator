import { notionFetch } from '../notion/client.js';
import { appendBlocks } from '../notion/pages.js';
import type {
  ProjectKnowledge,
  DatabaseKnowledge,
  KnowledgeItem,
} from '../notion/knowledge-loader.js';
import type { ParsedCommand, FilterCondition } from '@notion-ai/shared';

// ── 공개 타입 ──────────────────────────────────────────────────────

export interface ExecutionResult {
  ok:          boolean;
  commandType: ParsedCommand['commandType'];
  summary:     string;
  detail?:     string;
  /** meeting page에 삽입된 마크다운 스니펫 */
  markdown?:   string;
  error?:      string;
}

// ── 유틸 ──────────────────────────────────────────────────────────

/** DB 이름 퍼지 매칭 */
function findDb(
  knowledge: ProjectKnowledge,
  name: string,
): DatabaseKnowledge | undefined {
  const n = name.toLowerCase().replace(/\s/g, '');
  return knowledge.databases.find((db) => {
    const dn = db.name.toLowerCase().replace(/\s/g, '');
    return dn === n || dn.includes(n) || n.includes(dn);
  });
}

/** 단일 필터 조건 매칭 */
function matchCondition(
  val: string | string[] | null | undefined,
  op:  FilterCondition['op'],
  expected: string,
): boolean {
  if (val == null) return op === 'not_equals';
  if (Array.isArray(val)) {
    switch (op) {
      case 'equals':     return val.includes(expected);
      case 'not_equals': return !val.includes(expected);
      case 'contains':   return val.some((v) => v.includes(expected));
    }
  }
  switch (op) {
    case 'equals':     return val === expected;
    case 'not_equals': return val !== expected;
    case 'contains':   return val.includes(expected);
  }
}

/** KnowledgeItem 배열을 filterConditions로 필터링 */
function filterItems(
  items:      KnowledgeItem[],
  conditions: FilterCondition[],
): KnowledgeItem[] {
  return items.filter((item) =>
    conditions.every((cond) => {
      const rawVal = item.properties[cond.prop];
      // properties 맵에 없으면 status 필드로 폴백 (status 속성명이 다를 수 있음)
      const val = rawVal !== undefined ? rawVal : item.status;
      return matchCondition(
        val as string | string[] | null | undefined,
        cond.op,
        cond.value,
      );
    }),
  );
}

/** Notion page property PATCH 페이로드 빌드 */
function buildPropertyPayload(
  db:        DatabaseKnowledge,
  prop:      string,
  value:     string,
  knowledge: ProjectKnowledge,
): Record<string, unknown> {
  const schema = db.schema;

  // status 속성
  if (schema.statusProp && schema.statusProp.name === prop) {
    return { [prop]: { status: { name: value } } };
  }

  // select 속성
  const selectProp = schema.selectProps.find((s) => s.name === prop);
  if (selectProp) {
    return { [prop]: { select: { name: value } } };
  }

  // person 속성 → teamMembers에서 userId 조회
  if (schema.personProp === prop) {
    const member = knowledge.teamMembers.find(
      (m) => m.name === value || m.name.includes(value) || value.includes(m.name),
    );
    if (member) {
      return { [prop]: { people: [{ object: 'user', id: member.userId }] } };
    }
    // userId 직접 지정 형태도 허용
    return { [prop]: { people: [{ object: 'user', id: value }] } };
  }

  // relation 속성 → 대상 DB 항목 pageId 조회
  const relProp = schema.relationProps.find((r) => r.name === prop);
  if (relProp) {
    const targetDb = knowledge.databases.find(
      (d) => d.databaseId === relProp.targetDatabaseId,
    );
    const targetItem = targetDb?.items.find(
      (i) => i.title === value || i.title.includes(value),
    );
    if (targetItem) {
      return { [prop]: { relation: [{ id: targetItem.pageId }] } };
    }
  }

  // 폴백: rich_text
  return { [prop]: { rich_text: [{ text: { content: value } }] } };
}

// ── 마크다운 포맷터 ───────────────────────────────────────────────

function formatTable(
  items:  KnowledgeItem[],
  db:     DatabaseKnowledge,
): string {
  if (items.length === 0) return '_(결과 없음)_';

  // 표시할 컬럼 결정
  const cols: string[] = [db.schema.titleProp];
  if (db.schema.statusProp)  cols.push(db.schema.statusProp.name);
  if (db.schema.personProp)  cols.push(db.schema.personProp);
  for (const sel of db.schema.selectProps.slice(0, 2)) cols.push(sel.name);

  const header = '| ' + cols.join(' | ') + ' |';
  const sep    = '| ' + cols.map(() => '---').join(' | ') + ' |';
  const rows   = items.map((item) => {
    const cells = cols.map((col) => {
      if (col === db.schema.titleProp) return item.title;
      const v = item.properties[col];
      if (v == null) return '';
      return Array.isArray(v) ? v.join(', ') : v;
    });
    return '| ' + cells.join(' | ') + ' |';
  });

  return [header, sep, ...rows].join('\n');
}

function formatList(items: KnowledgeItem[], _db: DatabaseKnowledge): string {
  if (items.length === 0) return '_(결과 없음)_';
  return items.map((i) => `- ${i.title}${i.status ? ` (${i.status})` : ''}`).join('\n');
}

// ── Notion API 헬퍼 ───────────────────────────────────────────────

async function patchPageProperties(
  pageId:     string,
  properties: Record<string, unknown>,
): Promise<void> {
  await notionFetch(`/pages/${pageId}`, {
    method: 'PATCH',
    body:   JSON.stringify({ properties }),
  });
}

async function createDbPage(
  databaseId: string,
  title:      string,
  titleProp:  string,
  properties: Record<string, unknown> = {},
): Promise<string> {
  const res = await notionFetch<{ id: string }>('/pages', {
    method: 'POST',
    body:   JSON.stringify({
      parent:     { type: 'database_id', database_id: databaseId },
      properties: {
        ...properties,
        [titleProp]: { title: [{ text: { content: title } }] },
      },
    }),
  });
  return res.id;
}

/** 회의록 페이지에 마크다운 섹션 append */
async function appendToMeeting(
  meetingPageId: string,
  markdown:      string,
): Promise<void> {
  const lines  = markdown.split('\n');
  const blocks: Record<string, unknown>[] = [];

  // 연속된 | 행을 모아 table 블록 하나로 만들기 위한 버퍼
  let tableRows: Array<Record<string, unknown>> = [];
  let tableWidth = 0;

  const flushTable = () => {
    if (tableRows.length === 0) return;
    blocks.push({
      type:  'table',
      table: {
        table_width:        tableWidth,
        has_column_header:  true,
        has_row_header:     false,
        children:           tableRows,
      },
    });
    tableRows  = [];
    tableWidth = 0;
  };

  for (const line of lines) {
    if (line.startsWith('| ')) {
      const cells      = line.split('|').slice(1, -1).map((c) => c.trim());
      const isSep      = cells.every((c) => /^[-:]+$/.test(c));
      if (isSep) continue; // 구분자 행 스킵 (has_column_header로 처리)
      if (cells.length === 0) continue;
      if (tableWidth === 0) tableWidth = cells.length;
      tableRows.push({
        type:      'table_row',
        table_row: { cells: cells.map((c) => [{ type: 'text', text: { content: c } }]) },
      });
    } else {
      flushTable(); // 테이블이 끝나면 먼저 flush

      if (line.startsWith('## ')) {
        blocks.push({ type: 'heading_2', heading_2: { rich_text: [{ text: { content: line.slice(3) } }] } });
      } else if (line.startsWith('### ')) {
        blocks.push({ type: 'heading_3', heading_3: { rich_text: [{ text: { content: line.slice(4) } }] } });
      } else if (line.startsWith('- ') || line.startsWith('* ')) {
        blocks.push({ type: 'bulleted_list_item', bulleted_list_item: { rich_text: [{ text: { content: line.slice(2) } }] } });
      } else if (line.trim()) {
        blocks.push({ type: 'paragraph', paragraph: { rich_text: [{ text: { content: line } }] } });
      } else {
        blocks.push({ type: 'paragraph', paragraph: { rich_text: [] } });
      }
    }
  }
  flushTable(); // 마지막 테이블 flush

  if (blocks.length > 0) {
    // Notion block append limit: 100 blocks per request
    for (let i = 0; i < blocks.length; i += 100) {
      await appendBlocks(meetingPageId, blocks.slice(i, i + 100));
    }
  }
}

// ── 결과 빌더 헬퍼 (exactOptionalPropertyTypes 호환) ──────────────

function okResult(
  commandType: ExecutionResult['commandType'],
  summary:     string,
  extra?: { detail?: string; markdown?: string },
): ExecutionResult {
  const r: ExecutionResult = { ok: true, commandType, summary };
  if (extra?.detail)   r.detail   = extra.detail;
  if (extra?.markdown) r.markdown = extra.markdown;
  return r;
}

function errResult(
  commandType: ExecutionResult['commandType'],
  summary:     string,
  error:       string,
  detail?:     string,
): ExecutionResult {
  const r: ExecutionResult = { ok: false, commandType, summary, error };
  if (detail) r.detail = detail;
  return r;
}

function partialResult(
  commandType: ExecutionResult['commandType'],
  summary:     string,
  errors:      string[],
): ExecutionResult {
  const r: ExecutionResult = {
    ok:          errors.length === 0,
    commandType,
    summary,
  };
  if (errors.length > 0) {
    r.ok    = false;
    r.error = errors.join('\n');
  }
  return r;
}

// ── 스마트 기본값 ─────────────────────────────────────────────────

interface SmartDefaults {
  props:         Record<string, unknown>;
  defaultStatus: string | undefined;
  unsetFields:   string[];
}

function getSmartDefaults(
  schema:    DatabaseKnowledge['schema'],
  command:   ParsedCommand,
  knowledge: ProjectKnowledge,
): SmartDefaults {
  const props: Record<string, unknown> = {};
  let defaultStatus: string | undefined;

  // 1. status: to_do 그룹 첫 번째 옵션 (없으면 options[0])
  if (schema.statusProp) {
    const firstTodo =
      schema.statusProp.groups?.to_do?.[0] ??
      schema.statusProp.options[0];
    if (firstTodo) {
      defaultStatus = firstTodo;
      props[schema.statusProp.name] =
        schema.statusProp.type === 'status'
          ? { status: { name: firstTodo } }
          : { select:  { name: firstTodo } };
    }
  }

  // 2. targetRelation: 명령에서 언급된 스프린트/대상이 있으면 relation 연결
  if (command.targetRelation) {
    const { prop, value } = command.targetRelation;
    const relPropDef = schema.relationProps.find((r) => r.name === prop);
    const targetDb   = relPropDef
      ? knowledge.databases.find((d) => d.databaseId === relPropDef.targetDatabaseId)
      : undefined;
    const targetItem = targetDb?.items.find(
      (i) => i.title === value || i.title.includes(value) || value.includes(i.title),
    );
    if (targetItem) {
      props[prop] = { relation: [{ id: targetItem.pageId }] };
    }
  }

  // 3. 미설정 항목 목록 (담당자·마감일·우선순위 계열만)
  const unsetFields: string[] = [];
  if (schema.personProp) unsetFields.push('담당자');
  if (schema.dateProp)   unsetFields.push('마감일');
  for (const sel of schema.selectProps) {
    const n = sel.name.toLowerCase().replace(/[\s_\-]/g, '');
    if (n.includes('우선순위') || n.includes('priority') || n.includes('score')) {
      unsetFields.push(sel.name);
    }
  }

  return { props, defaultStatus, unsetFields };
}

// ── KnowledgeExecutor ─────────────────────────────────────────────

export class KnowledgeExecutor {
  constructor(
    private readonly knowledge:      ProjectKnowledge,
    private readonly meetingPageId:  string,
  ) {}

  async execute(command: ParsedCommand): Promise<ExecutionResult> {
    try {
      switch (command.commandType) {
        case 'query_and_display': return await this.queryAndDisplay(command);
        case 'move_items':        return await this.moveItems(command);
        case 'create_items':      return await this.createItems(command);
        case 'update_properties': return await this.updateProperties(command);
        case 'summarize':         return await this.summarize(command);
        case 'navigate':          return await this.navigate(command);
        default:
          return {
            ok:          false,
            commandType: command.commandType,
            summary:     '알 수 없는 명령 타입',
            error:       `Unknown commandType: ${command.commandType}`,
          };
      }
    } catch (err) {
      return {
        ok:          false,
        commandType: command.commandType,
        summary:     '실행 중 오류 발생',
        error:       String(err),
      };
    }
  }

  // ── 1. query_and_display ─────────────────────────────────────────

  private async queryAndDisplay(command: ParsedCommand): Promise<ExecutionResult> {
    const db = command.targetDb ? findDb(this.knowledge, command.targetDb) : undefined;
    if (!db) {
      return {
        ok:          false,
        commandType: 'query_and_display',
        summary:     `DB를 찾을 수 없음: ${command.targetDb ?? '(미지정)'}`,
        error:       'DB not found',
      };
    }

    const conditions  = command.filterConditions ?? [];
    const items       = conditions.length > 0
      ? filterItems(db.items, conditions)
      : db.items;

    const format = command.displayFormat ?? 'table';
    const body   = format === 'list'
      ? formatList(items, db)
      : formatTable(items, db);

    const filterDesc = conditions.length > 0
      ? conditions.map((c) => `${c.prop} ${c.op === 'not_equals' ? '≠' : '='} ${c.value}`).join(', ')
      : '전체';

    const heading  = `## ${db.name} 조회 결과 (${filterDesc})`;
    const countStr = `_총 ${items.length}개 항목_`;
    const markdown = [heading, countStr, '', body].join('\n');

    await appendToMeeting(this.meetingPageId, markdown);

    return {
      ok:          true,
      commandType: 'query_and_display',
      summary:     `${db.name}에서 ${items.length}개 항목 조회 후 회의록에 삽입`,
      markdown,
    };
  }

  // ── 2. move_items ────────────────────────────────────────────────

  private async moveItems(command: ParsedCommand): Promise<ExecutionResult> {
    // targetDb가 없으면 첫 번째 DB를 사용
    const db = command.targetDb
      ? findDb(this.knowledge, command.targetDb)
      : this.knowledge.databases[0];

    if (!db) {
      return {
        ok:          false,
        commandType: 'move_items',
        summary:     'DB를 찾을 수 없음',
        error:       'DB not found',
      };
    }

    const conditions = command.filterConditions ?? [];
    const items      = conditions.length > 0
      ? filterItems(db.items, conditions)
      : db.items;

    if (items.length === 0) {
      return {
        ok:          true,
        commandType: 'move_items',
        summary:     '조건에 맞는 항목이 없음 (0개)',
      };
    }

    const { targetRelation, resetStatus } = command;
    if (!targetRelation) {
      return {
        ok:          false,
        commandType: 'move_items',
        summary:     'targetRelation이 없음',
        error:       'targetRelation required',
      };
    }

    // relation 대상 pageId 조회
    const relPropDef = db.schema.relationProps.find(
      (r) => r.name === targetRelation.prop,
    );
    const targetDb = relPropDef
      ? this.knowledge.databases.find((d) => d.databaseId === relPropDef.targetDatabaseId)
      : undefined;
    const targetItem = targetDb?.items.find(
      (i) => i.title === targetRelation.value || i.title.includes(targetRelation.value),
    );

    if (!targetItem) {
      return {
        ok:          false,
        commandType: 'move_items',
        summary:     `이동 대상을 찾을 수 없음: ${targetRelation.value}`,
        error:       `Target item not found: ${targetRelation.value}`,
      };
    }

    let successCount = 0;
    const errors: string[] = [];

    for (const item of items) {
      try {
        const props: Record<string, unknown> = {
          [targetRelation.prop]: { relation: [{ id: targetItem.pageId }] },
        };

        if (resetStatus && db.schema.statusProp) {
          props[db.schema.statusProp.name] = { status: { name: resetStatus } };
        }

        await patchPageProperties(item.pageId, props);
        successCount++;
      } catch (err) {
        errors.push(`${item.title}: ${String(err)}`);
      }
    }

    const summary = `${items.length}개 항목 → "${targetRelation.value}"으로 이동 (성공: ${successCount}개)`;
    return partialResult('move_items', summary, errors);
  }

  // ── 3. create_items ──────────────────────────────────────────────

  private async createItems(command: ParsedCommand): Promise<ExecutionResult> {
    const db = command.targetDb ? findDb(this.knowledge, command.targetDb) : undefined;
    if (!db) {
      return {
        ok:          false,
        commandType: 'create_items',
        summary:     `DB를 찾을 수 없음: ${command.targetDb ?? '(미지정)'}`,
        error:       'DB not found',
      };
    }

    const items = command.items ?? [];
    if (items.length === 0) {
      return {
        ok:          false,
        commandType: 'create_items',
        summary:     '생성할 항목 목록이 없음',
        error:       'items array is empty',
      };
    }

    // 스마트 기본값: status=to_do 첫 옵션, targetRelation 연결
    const { props: smartProps, defaultStatus, unsetFields } = getSmartDefaults(
      db.schema, command, this.knowledge,
    );

    // command.defaultProperties가 있으면 스마트 기본값 위에 덮어씀
    const defaultProps: Record<string, unknown> = { ...smartProps };
    if (command.defaultProperties) {
      for (const [prop, value] of Object.entries(command.defaultProperties)) {
        const payload = buildPropertyPayload(db, prop, value, this.knowledge);
        Object.assign(defaultProps, payload);
      }
    }

    let successCount = 0;
    const errors: string[] = [];

    for (const itemName of items) {
      try {
        const pageId = await createDbPage(
          db.databaseId, itemName, db.schema.titleProp, defaultProps,
        );
        successCount++;

        // knowledge 스냅샷에 즉시 반영 → 후속 발화에서 퍼지 매칭 가능
        const newItem: import('../notion/knowledge-loader.js').KnowledgeItem = {
          pageId,
          title:      itemName,
          properties: {},
        };
        if (defaultStatus) newItem.status = defaultStatus;
        db.items.push(newItem);
      } catch (err) {
        errors.push(`${itemName}: ${String(err)}`);
      }
    }

    const unsetStr  = unsetFields.length > 0 ? ` (${unsetFields.join(', ')} 미설정)` : '';
    const summary   = `${db.name}에 ${successCount}개 항목 생성${unsetStr}`;
    return partialResult('create_items', summary, errors);
  }

  // ── 4. update_properties ─────────────────────────────────────────

  private async updateProperties(command: ParsedCommand): Promise<ExecutionResult> {
    const updates  = command.updates ?? [];
    const targets  = command.targets ?? [];

    if (updates.length === 0) {
      return {
        ok:          false,
        commandType: 'update_properties',
        summary:     '업데이트할 속성 정보가 없음',
        error:       'updates array is empty',
      };
    }

    // targets가 없으면 filterConditions + targetDb 사용
    const resolvedTargets: Array<{ db: DatabaseKnowledge; items: KnowledgeItem[] }> = [];

    if (targets.length > 0) {
      for (const t of targets) {
        const db = t.db ? findDb(this.knowledge, t.db) : undefined;
        if (!db) continue;
        const cond = t.filter
          ? [{ prop: t.filter.prop, op: 'equals' as const, value: t.filter.value }]
          : [];
        const items = cond.length > 0 ? filterItems(db.items, cond) : db.items;
        resolvedTargets.push({ db, items });
      }
    } else if (command.targetDb && command.filterConditions) {
      const db = findDb(this.knowledge, command.targetDb);
      if (db) {
        const items = filterItems(db.items, command.filterConditions);
        resolvedTargets.push({ db, items });
      }
    }

    if (resolvedTargets.length === 0) {
      return {
        ok:          false,
        commandType: 'update_properties',
        summary:     '업데이트 대상을 찾을 수 없음',
        error:       'No targets resolved',
      };
    }

    let totalSuccess = 0;
    let totalItems   = 0;
    const errors: string[] = [];

    for (const { db, items } of resolvedTargets) {
      totalItems += items.length;

      for (const item of items) {
        try {
          const props: Record<string, unknown> = {};
          for (const upd of updates) {
            const payload = buildPropertyPayload(db, upd.prop, upd.value, this.knowledge);
            Object.assign(props, payload);
          }
          await patchPageProperties(item.pageId, props);
          totalSuccess++;
        } catch (err) {
          errors.push(`${item.title}: ${String(err)}`);
        }
      }
    }

    const summary = `${totalItems}개 항목 속성 변경 (성공: ${totalSuccess}개)`;
    return partialResult('update_properties', summary, errors);
  }

  // ── 5. summarize ─────────────────────────────────────────────────

  private async summarize(command: ParsedCommand): Promise<ExecutionResult> {
    const sprintValue = command.scope?.['sprint'];
    const groupBy     = command.groupBy;

    const lines: string[] = [];

    for (const db of this.knowledge.databases) {
      // scope 필터: 스프린트명이 지정된 경우 관련 DB 항목만
      let items = db.items;

      if (sprintValue) {
        // 스프린트 relation이 있는 DB인지 확인
        const hasSprintRelation = db.schema.relationProps.some((r) =>
          r.targetDbName.toLowerCase().includes('스프린트') ||
          r.targetDbName.toLowerCase().includes('sprint'),
        );
        if (hasSprintRelation) {
          // 스프린트 이름으로 필터
          const relPropName = db.schema.relationProps.find((r) =>
            r.targetDbName.toLowerCase().includes('스프린트') ||
            r.targetDbName.toLowerCase().includes('sprint'),
          )?.name;
          if (relPropName) {
            items = filterItems(items, [{ prop: relPropName, op: 'contains', value: sprintValue }]);
          }
        }
      }

      if (items.length === 0) continue;

      lines.push(`### ${db.name}`);
      lines.push(`전체 ${items.length}개`);

      // groupBy 집계
      const groupProp = groupBy ?? db.schema.statusProp?.name;
      if (groupProp) {
        const counts = new Map<string, number>();
        for (const item of items) {
          const val  = item.properties[groupProp] ?? item.status ?? '미분류';
          const key  = Array.isArray(val) ? val.join(', ') : (val as string);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        for (const [key, count] of counts.entries()) {
          lines.push(`- ${key}: ${count}개`);
        }
      }
      lines.push('');
    }

    if (lines.length === 0) {
      return {
        ok:          true,
        commandType: 'summarize',
        summary:     '집계 결과 없음',
      };
    }

    const heading  = `## 현황 요약${sprintValue ? ` (${sprintValue})` : ''}`;
    const markdown = [heading, '', ...lines].join('\n');

    await appendToMeeting(this.meetingPageId, markdown);

    return {
      ok:          true,
      commandType: 'summarize',
      summary:     `${sprintValue ?? '전체'} 현황 요약 완료 — 회의록에 삽입`,
      markdown,
    };
  }

  // ── 6. navigate ──────────────────────────────────────────────────

  private async navigate(command: ParsedCommand): Promise<ExecutionResult> {
    const query = command.targetQuery ?? '';
    const q     = query.toLowerCase().replace(/\s/g, '');

    // subPages 검색
    const page = this.knowledge.subPages.find((p) => {
      const t = p.title.toLowerCase().replace(/\s/g, '');
      return t === q || t.includes(q) || q.includes(t);
    });

    if (page) {
      const url = `https://www.notion.so/${page.pageId.replace(/-/g, '')}`;
      return {
        ok:          true,
        commandType: 'navigate',
        summary:     `"${page.title}" 페이지 링크`,
        detail:      url,
      };
    }

    // DB 항목 검색
    for (const db of this.knowledge.databases) {
      const item = db.items.find((i) => {
        const t = i.title.toLowerCase().replace(/\s/g, '');
        return t === q || t.includes(q) || q.includes(t);
      });
      if (item) {
        const url = `https://www.notion.so/${item.pageId.replace(/-/g, '')}`;
        return {
          ok:          true,
          commandType: 'navigate',
          summary:     `"${item.title}" 항목 링크 (${db.name})`,
          detail:      url,
        };
      }
    }

    return {
      ok:          false,
      commandType: 'navigate',
      summary:     `"${query}"에 해당하는 페이지를 찾을 수 없음`,
      error:       'Page not found',
    };
  }
}
