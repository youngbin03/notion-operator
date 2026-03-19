import type { ParsedCommand, FilterCondition, PropertyUpdate, CommandType } from '@notion-ai/shared';
import type { SemanticMap, VocabularyEntry } from './semantic-mapper.js';
import type { ItemIndex, IndexedItem, ResolvedFilter } from '../notion/item-index.js';
import type { TeamMember } from '../notion/knowledge-loader.js';
import type { PageStructure } from '../notion/schema-parser.js';

// ── 공개 타입 ─────────────────────────────────────────────────────

export interface ResolvedDb {
  name:          string;
  dataSourceId:  string;
  dataSourceUrl: string;
}

export interface ResolvedRelation {
  prop:   string;     // 속성명 (예: "🚀 Sprint Board")
  pageId: string;     // 대상 항목 pageId
  title:  string;     // 대상 항목 제목 (display용)
}

export interface ResolvedCommand {
  original:     ParsedCommand;
  commandType:  CommandType;

  // 해결된 대상 DB (없으면 전체 대상)
  targetDb?:    ResolvedDb;

  // 해결된 필터 (ItemIndex.getByFilter에 그대로 전달 가능)
  filters:      ResolvedFilter[];

  // 필터로 조회한 항목들 (move / update / query 대상)
  targetItems:  IndexedItem[];

  // move_items: 이동 대상 relation
  targetRelation?: ResolvedRelation;

  // move_items: 이동 후 상태 초기화 값 (실제 옵션명 검증 완료)
  resetStatus?: string;

  // create_items: 생성할 항목 제목 목록
  items?: string[];

  // create_items / move_items: 기본 속성
  // relation 값은 이미 pageId로 치환됨
  defaultProperties?: Record<string, string>;

  // update_properties: 업데이트 목록
  // person 속성은 userId로 치환됨 (가능한 경우)
  updates?: PropertyUpdate[];

  // summarize: 스코프
  scope?:       Record<string, string>;
  groupBy?:     string;

  // query_and_display: 표시 형식
  displayFormat?: 'table' | 'list' | 'summary';

  // navigate: 검색어 (그대로)
  targetQuery?: string;

  // fetch_page / query_sub_db: 해결된 하위 페이지
  targetPageId?:    string;
  targetPageTitle?: string;

  // resolve 중 발생한 경고 (minor, 실행은 계속)
  warnings: string[];
}

// ── 내부 유틸 ─────────────────────────────────────────────────────

function norm(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/\s+/g, '');
}

// ── 상대 날짜 키워드 → ISO 범위 ────────────────────────────────────

type DateRange = { from?: string; to?: string };

const DATE_RANGE_KEYWORDS = new Set([
  'today', 'this_week', 'next_week', 'this_month', 'overdue',
  '오늘', '이번주', '다음주', '이번달', '기한초과',
]);

function toISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function resolveDateRange(keyword: string): DateRange | null {
  const kw    = keyword.toLowerCase().replace(/\s/g, '_');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // 월요일을 주 시작일로 사용
  const dayOfWeek = today.getDay();                    // 0=Sun
  const daysFromMon = (dayOfWeek + 6) % 7;            // Mon=0 … Sun=6

  switch (kw) {
    case 'today':
    case '오늘': {
      const iso = toISO(today);
      return { from: iso, to: iso };
    }
    case 'this_week':
    case '이번주': {
      const mon = new Date(today); mon.setDate(today.getDate() - daysFromMon);
      const sun = new Date(mon);   sun.setDate(mon.getDate() + 6);
      return { from: toISO(mon), to: toISO(sun) };
    }
    case 'next_week':
    case '다음주': {
      const nextMon = new Date(today); nextMon.setDate(today.getDate() + (7 - daysFromMon));
      const nextSun = new Date(nextMon); nextSun.setDate(nextMon.getDate() + 6);
      return { from: toISO(nextMon), to: toISO(nextSun) };
    }
    case 'this_month':
    case '이번달': {
      const first = new Date(today.getFullYear(), today.getMonth(), 1);
      const last  = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      return { from: toISO(first), to: toISO(last) };
    }
    case 'overdue':
    case '기한초과': {
      const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
      return { to: toISO(yesterday) };
    }
    default:
      return null;
  }
}

// ── CommandResolver ────────────────────────────────────────────────

export class CommandResolver {
  constructor(
    private readonly semanticMap:    SemanticMap,
    private readonly itemIndex:      ItemIndex,
    private readonly teamMembers?:   TeamMember[],
    private readonly pageStructure?: PageStructure,
  ) {}

  // ── 메인 진입점 ──────────────────────────────────────────────────

  resolve(parsed: ParsedCommand): ResolvedCommand {
    const warnings: string[] = [];

    // 1. targetDb 해결 (query_sub_db는 subPage 내부 DB → _resolveSubPageDb에서 처리)
    const targetDb = (parsed.targetDb && parsed.commandType !== 'query_sub_db')
      ? this._resolveDb(parsed.targetDb, warnings)
      : undefined;

    // 2. filterConditions → ResolvedFilter[]
    const filters = this._resolveFilters(
      parsed.filterConditions ?? [],
      targetDb?.name,
      warnings,
    );

    // 3. targetItems 확정 (move / update / query)
    // 제목 필터가 복수개이면 각각을 OR 조건으로 처리 (개별 항목 대상)
    let targetItems: IndexedItem[];
    if (targetDb) {
      const titleProp = this._getTitlePropName(targetDb.name);
      const titleFilters  = filters.filter((f) => f.prop === titleProp || f.prop === '제목');
      const otherFilters  = filters.filter((f) => f.prop !== titleProp && f.prop !== '제목');

      if (titleFilters.length >= 2) {
        // 먼저 AND로 시도 (모든 title 필터를 동시 충족하는 항목)
        const andItems = this.itemIndex.getByFilter(targetDb.name, [...titleFilters, ...otherFilters]);
        if (andItems.length > 0) {
          // AND 결과 있음 → 하나의 항목을 여러 필터로 지칭한 경우
          targetItems = andItems;
        } else {
          // AND 결과 없음 → 각 필터가 별도 항목을 지칭 (OR 조건)
          const seen = new Set<string>();
          const items: IndexedItem[] = [];
          for (const tf of titleFilters) {
            const hits = this.itemIndex.getByFilter(targetDb.name, [tf, ...otherFilters]);
            for (const item of hits) {
              if (!seen.has(item.pageId)) { seen.add(item.pageId); items.push(item); }
            }
          }
          targetItems = items;
        }
      } else {
        targetItems = this.itemIndex.getByFilter(targetDb.name, filters);
      }
    } else {
      targetItems = [];
    }

    // 4. targetRelation → pageId
    const targetRelation = parsed.targetRelation
      ? this._resolveRelation(parsed.targetRelation, targetDb?.name, warnings)
      : undefined;

    // 5. resetStatus 검증
    const resetStatus = parsed.resetStatus
      ? this._validateStatusValue(parsed.resetStatus, targetDb?.name, warnings)
      : undefined;

    // 6. defaultProperties 해결 (relation 값 → pageId, 상태 검증)
    const defaultProperties = parsed.defaultProperties
      ? this._resolveDefaultProperties(parsed.defaultProperties, targetDb?.name, warnings)
      : undefined;

    // 7. updates 해결 (person → userId, 상태 검증)
    const updates = parsed.updates
      ? this._resolveUpdates(parsed.updates, targetDb?.name, warnings)
      : undefined;

    const result: ResolvedCommand = {
      original:    parsed,
      commandType: parsed.commandType,
      filters,
      targetItems,
      warnings,
    };

    if (targetDb        !== undefined) result.targetDb        = targetDb;
    if (targetRelation  !== undefined) result.targetRelation  = targetRelation;
    if (resetStatus     !== undefined) result.resetStatus     = resetStatus;
    if (parsed.items    !== undefined) result.items           = parsed.items;
    if (defaultProperties !== undefined) result.defaultProperties = defaultProperties;
    if (updates         !== undefined) result.updates         = updates;
    if (parsed.scope    !== undefined) result.scope           = parsed.scope;
    if (parsed.groupBy  !== undefined) result.groupBy         = parsed.groupBy;
    if (parsed.displayFormat !== undefined) result.displayFormat = parsed.displayFormat;
    if (parsed.targetQuery   !== undefined) result.targetQuery   = parsed.targetQuery;

    // fetch_page: targetQuery로 하위 페이지 해결
    if (parsed.commandType === 'fetch_page') {
      const subPage = this._resolveSubPage(parsed.targetQuery ?? '', warnings);
      if (subPage) {
        result.targetPageId    = subPage.pageId;
        result.targetPageTitle = subPage.title;
      }
    }

    // query_sub_db: 하위 페이지 DB를 우선 탐색 (메인 DB 부분 매칭 오류 방지)
    if (parsed.commandType === 'query_sub_db') {
      const searchDb = parsed.targetDb ?? parsed.targetQuery ?? '';
      console.log(`[resolver] query_sub_db: searchDb="${searchDb}", targetDb="${parsed.targetDb}", targetQuery="${parsed.targetQuery}", hasPageStructure=${!!this.pageStructure}`);
      if (searchDb) {
        const subDb = this._resolveSubPageDb(searchDb, warnings);
        console.log(`[resolver] _resolveSubPageDb result:`, subDb ? `${subDb.resolvedDb.name} in "${subDb.pageTitle}"` : 'null');
        if (subDb) {
          result.targetDb        = subDb.resolvedDb;
          result.targetPageId    = subDb.pageId;
          result.targetPageTitle = subDb.pageTitle;
          result.targetItems     = this.itemIndex.getByFilter(subDb.resolvedDb.name, filters);
        }
      }
    }

    // 최종 결과 로그
    console.log(
      `[resolver] resolved: type=${result.commandType} db=${result.targetDb?.name ?? '-'} ` +
      `items=${result.targetItems.length} filters=${JSON.stringify(result.filters.map(f => ({ prop: f.prop, value: f.value, op: f.op, semantic: f.semantic })))} ` +
      `updates=${JSON.stringify(result.updates?.map(u => ({ prop: u.prop, value: u.value })) ?? [])} ` +
      `warnings=${result.warnings.length > 0 ? result.warnings.join('; ') : 'none'}`,
    );

    return result;
  }

  /** DB의 title 속성명 반환 (기본값: "제목") */
  private _getTitlePropName(dbName: string): string {
    const dbInfo = this.semanticMap.databases[dbName];
    if (dbInfo) {
      const entry = Object.entries(dbInfo.properties).find(([, p]) => p.role === 'title');
      if (entry) return entry[0];
    }
    return '제목';
  }

  // ── Step 1: DB 이름 → ResolvedDb ─────────────────────────────────

  private _resolveDb(name: string, warnings: string[]): ResolvedDb | undefined {
    // 1-a. vocabulary db_alias 해결
    const aliasResolved = this._lookupVocab(name, 'db_alias');
    const lookupName    = aliasResolved ?? name;

    // 1-b. semanticMap.databases 직접 매칭
    const direct = this.semanticMap.databases[lookupName];
    if (direct) {
      return {
        name:          lookupName,
        dataSourceId:  direct.dataSourceId,
        dataSourceUrl: direct.dataSourceUrl,
      };
    }

    // 1-c. userTerms 역방향 탐색
    const nq = norm(lookupName);
    for (const [dbName, info] of Object.entries(this.semanticMap.databases)) {
      if (info.userTerms.some((t) => norm(t) === nq)) {
        return {
          name:          dbName,
          dataSourceId:  info.dataSourceId,
          dataSourceUrl: info.dataSourceUrl,
        };
      }
    }

    // 1-d. 정규화 부분 매칭 (폴백)
    for (const [dbName, info] of Object.entries(this.semanticMap.databases)) {
      const dn = norm(dbName);
      if (dn.includes(nq) || nq.includes(dn)) {
        warnings.push(`targetDb "${name}" → "${dbName}" (부분 매칭 폴백)`);
        return {
          name:          dbName,
          dataSourceId:  info.dataSourceId,
          dataSourceUrl: info.dataSourceUrl,
        };
      }
    }

    warnings.push(`targetDb "${name}" 해결 실패 — DB 없음`);
    return undefined;
  }

  // ── Step 2: FilterCondition[] → ResolvedFilter[] ─────────────────

  private _resolveFilters(
    conditions: FilterCondition[],
    dbName:     string | undefined,
    warnings:   string[],
  ): ResolvedFilter[] {
    return conditions.map((cond): ResolvedFilter => {
      // ── 방어: prop이 DB명이면 title 속성으로 교체 ──────────────────────
      if (cond.prop && this.semanticMap.databases[cond.prop] && dbName) {
        const titleProp = this._getTitlePropName(dbName);
        console.log(`[resolver] filter prop "${cond.prop}" → DB명과 일치, title 속성 "${titleProp}"으로 교체`);
        cond = { ...cond, prop: titleProp };
      }

      // ── temporal 필터 ─────────────────────────────────────────────────
      if (cond.temporal) {
        return { prop: cond.prop, temporal: cond.temporal };
      }

      // ── 날짜 범위 op ────────────────────────────────────────────────
      if (cond.op === 'date_range') {
        const value = cond.value ?? '';
        const range = resolveDateRange(value);
        if (range) return { prop: cond.prop, dateRange: range };
        // 인식 못한 키워드 → 경고 후 패스스루
        warnings.push(`date_range 키워드 "${value}" 인식 불가 — 필터 스킵`);
        return { prop: cond.prop };   // 항상 true로 처리됨
      }

      // ── 단일 날짜 포인트 op ─────────────────────────────────────────
      if (cond.op === 'after' || cond.op === 'before' ||
          cond.op === 'on_or_after' || cond.op === 'on_or_before') {
        // value가 상대 키워드면 범위로 변환
        const range = cond.value ? resolveDateRange(cond.value) : null;
        if (range) {
          // 'after'/'on_or_after' → from만, 'before'/'on_or_before' → to만
          if (cond.op === 'after' || cond.op === 'on_or_after') {
            const from = range.from ?? range.to;
            return { prop: cond.prop, dateRange: from ? { from } : {} };
          } else {
            const to = range.to ?? range.from;
            return { prop: cond.prop, dateRange: to ? { to } : {} };
          }
        }
        // ISO 날짜 문자열 그대로 사용
        return { prop: cond.prop, op: cond.op, value: cond.value ?? '' };
      }

      // ── value가 날짜 키워드인 경우 (op 미지정) ──────────────────────
      if (cond.value && DATE_RANGE_KEYWORDS.has(cond.value.toLowerCase().replace(/\s/g, '_'))) {
        const range = resolveDateRange(cond.value);
        if (range) return { prop: cond.prop, dateRange: range };
      }

      // ── 의미 기반 상태 필터 ─────────────────────────────────────────
      if (cond.semantic) {
        return { prop: cond.prop, semantic: cond.semantic };
      }

      // ── vocabulary에서 값 해결 시도 ────────────────────────────────
      const vocabEntry = cond.value ? this._findVocabEntry(cond.value) : null;
      if (vocabEntry) {
        return this._vocabToFilter(cond, vocabEntry, dbName, warnings);
      }

      // vocabulary 없음 → 그대로 사용
      return { prop: cond.prop, value: cond.value ?? '', op: cond.op ?? 'equals' };
    });
  }

  /** vocabulary entry → ResolvedFilter 변환 */
  private _vocabToFilter(
    cond:       FilterCondition,
    entry:      VocabularyEntry,
    dbName:     string | undefined,
    warnings:   string[],
  ): ResolvedFilter {
    const resolves = entry.resolves_to;

    switch (entry.type) {
      case 'status_filter': {
        // "!완료" → not_equals / "완료" → equals
        if (resolves.startsWith('!')) {
          const actualValue = resolves.slice(1);
          // semanticMap statusFlow로 검증
          const flow = dbName ? this.semanticMap.databases[dbName]?.statusFlow : undefined;
          if (flow) {
            const semantic = this._valueToSemantic(actualValue, flow);
            if (semantic === 'done') {
              return { prop: cond.prop, semantic: 'not_done' };
            }
            if (semantic === 'in_progress') {
              return { prop: cond.prop, semantic: 'not_done' };  // 진행 중 아닌 것
            }
          }
          return { prop: cond.prop, value: actualValue, op: 'not_equals' };
        }
        // "완료" → 먼저 statusFlow로 semantic 해결
        const flow = dbName ? this.semanticMap.databases[dbName]?.statusFlow : undefined;
        if (flow) {
          const semantic = this._valueToSemantic(resolves, flow);
          if (semantic) return { prop: cond.prop, semantic };
        }
        return { prop: cond.prop, value: resolves, op: 'equals' };
      }

      case 'category_filter': {
        // "선택=프론트" → prop 명시적 치환
        const eqIdx = resolves.indexOf('=');
        if (eqIdx !== -1) {
          const prop  = resolves.slice(0, eqIdx);
          const value = resolves.slice(eqIdx + 1);
          return { prop, value, op: 'equals' };
        }
        return { prop: cond.prop, value: resolves, op: 'equals' };
      }

      case 'item_alias': {
        // contains 필터에서는 원래 검색어가 더 정확 (예: "2차" → "2차 스프린트" 매칭)
        // equals 등 정확 매칭에서만 전체 이름으로 치환
        const safeOp = (cond.op && cond.op !== 'date_range') ? cond.op : 'contains';
        const useOriginal = safeOp === 'contains' && cond.value;
        return { prop: cond.prop, value: useOriginal ? cond.value! : resolves, op: safeOp };
      }

      default: {
        warnings.push(`필터 값 "${cond.value}" vocabulary 타입 "${entry.type}" — 그대로 사용`);
        const fallback: ResolvedFilter = { prop: cond.prop };
        if (cond.value !== undefined) fallback.value = cond.value;
        if (cond.op !== undefined && cond.op !== 'date_range') fallback.op = cond.op;
        return fallback;
      }
    }
  }

  /** 상태값 → semantic 분류 */
  private _valueToSemantic(
    value: string,
    flow:  NonNullable<SemanticMap['databases'][string]['statusFlow']>,
  ): ResolvedFilter['semantic'] {
    if (flow.done.includes(value))       return 'done';
    if (flow.inProgress.includes(value)) return 'in_progress';
    if (flow.notStarted.includes(value)) return 'not_started';
    return undefined;
  }

  // ── Step 3: targetRelation 값 → pageId ───────────────────────────

  private _resolveRelation(
    rel:         NonNullable<ParsedCommand['targetRelation']>,
    sourceDbName: string | undefined,
    warnings:    string[],
  ): ResolvedRelation | undefined {
    // 3-a. 속성명이 가리키는 대상 DB 이름 찾기
    const targetDbName = this._findRelationTargetDb(rel.prop, sourceDbName);

    // 3-b. vocabulary item_alias 해결
    const aliasResolved = this._lookupVocab(rel.value, 'item_alias');
    const searchQuery   = aliasResolved ?? rel.value;

    // 3-c. ItemIndex 검색
    const hits = this.itemIndex.search(searchQuery, targetDbName ?? undefined, 1);
    if (hits.length) {
      if (aliasResolved && aliasResolved !== rel.value) {
        // vocabulary를 거쳐서 검색한 경우, 추가로 직접 검색도 시도
      }
      const hit = hits[0]!;
      return { prop: rel.prop, pageId: hit.pageId, title: hit.title };
    }

    // 3-d. 원문으로 재시도 (alias 변환이 실패한 경우)
    if (aliasResolved) {
      const fallback = this.itemIndex.search(rel.value, targetDbName ?? undefined, 1);
      if (fallback.length) {
        const hit = fallback[0]!;
        return { prop: rel.prop, pageId: hit.pageId, title: hit.title };
      }
    }

    warnings.push(`targetRelation 값 "${rel.value}" 해결 실패 — 해당 항목 없음`);
    return undefined;
  }

  /** 속성명과 원본 DB명에서 relation 대상 DB명을 추출 */
  private _findRelationTargetDb(propName: string, sourceDbName?: string): string | null {
    if (!sourceDbName) return null;
    const dbInfo = this.semanticMap.databases[sourceDbName];
    if (!dbInfo) return null;

    // SemanticMap relations 배열 탐색
    const rel = dbInfo.relations.find(
      (r) => norm(r.property) === norm(propName),
    );
    return rel?.targetDb ?? null;
  }

  // ── Step 4: 상태값 검증 ───────────────────────────────────────────

  private _validateStatusValue(
    value:    string,
    dbName:   string | undefined,
    warnings: string[],
  ): string {
    if (!dbName) return value;
    const flow = this.semanticMap.databases[dbName]?.statusFlow;
    if (!flow) return value;

    const allValues = [...flow.notStarted, ...flow.inProgress, ...flow.done];
    if (allValues.includes(value)) return value;

    // vocabulary에서 해결
    const entry = this._findVocabEntry(value);
    if (entry?.type === 'status_filter') {
      const resolved = entry.resolves_to.replace(/^!/, '');
      if (allValues.includes(resolved)) return resolved;
    }

    // 정규화 부분 매칭 폴백
    const nv      = norm(value);
    const matched = allValues.find((v) => norm(v).includes(nv) || nv.includes(norm(v)));
    if (matched) {
      warnings.push(`resetStatus "${value}" → "${matched}" (부분 매칭)`);
      return matched;
    }

    warnings.push(`resetStatus "${value}" 상태값 검증 실패 — 그대로 사용`);
    return value;
  }

  // ── Step 5: defaultProperties 해결 ───────────────────────────────

  private _resolveDefaultProperties(
    props:    Record<string, string>,
    dbName:   string | undefined,
    warnings: string[],
  ): Record<string, string> {
    const result: Record<string, string> = {};

    for (const [propName, value] of Object.entries(props)) {
      const propMeta = dbName
        ? this.semanticMap.databases[dbName]?.properties[propName]
        : undefined;

      if (propMeta?.role === 'parent' || propMeta?.type === 'relation') {
        // relation 속성 → pageId 해결
        const resolved = this._resolveRelationValue(propName, value, dbName, warnings);
        result[propName] = resolved ?? value;
      } else if (propMeta?.role === 'assignee' || propMeta?.type === 'people') {
        // person 속성 → userId 해결
        const userId = this._resolvePersonValue(value, warnings);
        result[propName] = userId ?? value;
      } else {
        result[propName] = value;
      }
    }

    return result;
  }

  // ── Step 6: updates 해결 ─────────────────────────────────────────

  private _resolveUpdates(
    updates:  PropertyUpdate[],
    dbName:   string | undefined,
    warnings: string[],
  ): PropertyUpdate[] {
    return updates.map((u): PropertyUpdate => {
      let propMeta = dbName
        ? this.semanticMap.databases[dbName]?.properties[u.prop]
        : undefined;

      // 방어: prop이 DB명이면 추론 — "상태"/"우선순위" 등 의미 기반 매칭
      if (!propMeta && dbName) {
        propMeta = this._inferUpdatePropMeta(u, dbName, warnings);
      }

      if (propMeta?.role === 'assignee' || propMeta?.type === 'people') {
        const userId = this._resolvePersonValue(u.value, warnings);
        return { prop: u.prop, value: userId ?? u.value };
      }

      if (propMeta?.role === 'lifecycle' || propMeta?.type === 'status') {
        const validated = this._validateStatusValue(u.value, dbName, warnings);
        return { prop: u.prop, value: validated };
      }

      // select 타입도 옵션 정규화 (공백 차이 등)
      if (propMeta?.type === 'select' && dbName) {
        const validated = this._validateStatusValue(u.value, dbName, warnings);
        return { prop: u.prop, value: validated };
      }

      // propMeta 없지만 statusFlow에 매칭되는 값이면 상태 업데이트로 처리
      if (!propMeta && dbName) {
        const flow = this.semanticMap.databases[dbName]?.statusFlow;
        if (flow) {
          const allValues = [...flow.notStarted, ...flow.inProgress, ...flow.done];
          const nv = norm(u.value);
          const matched = allValues.find((v) => norm(v) === nv || norm(v).includes(nv) || nv.includes(norm(v)));
          if (matched) {
            return { prop: u.prop, value: matched };
          }
        }
      }

      return u;
    });
  }

  /** prop이 인식 안 될 때 값 기반으로 속성 추론 */
  private _inferUpdatePropMeta(
    u:        PropertyUpdate,
    dbName:   string,
    warnings: string[],
  ): { role: string; type: string } | undefined {
    const dbInfo = this.semanticMap.databases[dbName];
    if (!dbInfo) return undefined;

    // 값이 statusFlow에 매칭되면 lifecycle 속성으로 추론
    if (dbInfo.statusFlow) {
      const allValues = [...dbInfo.statusFlow.notStarted, ...dbInfo.statusFlow.inProgress, ...dbInfo.statusFlow.done];
      const nv = norm(u.value);
      if (allValues.some((v) => norm(v) === nv || norm(v).includes(nv) || nv.includes(norm(v)))) {
        // lifecycle 속성 찾기
        const lifecycleProp = Object.entries(dbInfo.properties).find(([, p]) => p.role === 'lifecycle');
        if (lifecycleProp) {
          const correctProp = lifecycleProp[0];
          if (u.prop !== correctProp) {
            console.log(`[resolver] update prop "${u.prop}" → lifecycle 속성 "${correctProp}"으로 교체`);
            u.prop = correctProp;
          }
          return { role: 'lifecycle', type: 'status' };
        }
      }
    }

    return undefined;
  }

  // ── 내부 헬퍼 ────────────────────────────────────────────────────

  /** vocabulary에서 특정 type의 entry 검색 */
  private _lookupVocab(
    term:    string,
    type:    VocabularyEntry['type'],
  ): string | null {
    const entry = this._findVocabEntry(term);
    if (entry?.type === type) return entry.resolves_to;
    return null;
  }

  /** vocabulary 검색: exact → normalized → members.aliases */
  private _findVocabEntry(term: string): VocabularyEntry | null {
    // 직접 매칭
    const direct = this.semanticMap.vocabulary[term];
    if (direct) return direct;

    // 정규화 매칭
    const nt = norm(term);
    for (const [key, entry] of Object.entries(this.semanticMap.vocabulary)) {
      if (norm(key) === nt) return entry;
    }

    return null;
  }

  /** relation 속성값 → pageId */
  private _resolveRelationValue(
    propName:    string,
    value:       string,
    sourceDb:    string | undefined,
    warnings:    string[],
  ): string | null {
    const targetDb = this._findRelationTargetDb(propName, sourceDb);
    const aliased  = this._lookupVocab(value, 'item_alias') ?? value;
    const hits     = this.itemIndex.search(aliased, targetDb ?? undefined, 1);
    if (hits.length) return hits[0]!.pageId;

    // 직접 검색 재시도
    if (aliased !== value) {
      const fallback = this.itemIndex.search(value, targetDb ?? undefined, 1);
      if (fallback.length) return fallback[0]!.pageId;
    }

    warnings.push(`relation 값 "${value}" pageId 해결 실패`);
    return null;
  }

  /** 담당자 이름 → Notion userId */
  private _resolvePersonValue(name: string, warnings: string[]): string | null {
    if (!this.teamMembers?.length) return null;

    const nn = norm(name);

    // 1. members.aliases를 통해 정규화 이름 특정
    const canonicalName = this._resolvePersonAlias(name);
    const lookupName    = canonicalName ?? name;
    const nLookup       = norm(lookupName);

    // 2. TeamMember에서 이름 매칭
    const member = this.teamMembers.find((m) => {
      const mn = norm(m.name);
      return mn === nLookup || mn === nn;
    });

    if (member?.userId) return member.userId;

    warnings.push(`담당자 "${name}" userId 해결 실패 (TeamMember에 없음)`);
    return null;
  }

  /** SemanticMap.members aliases → 정규 이름 */
  private _resolvePersonAlias(name: string): string | null {
    const nn = norm(name);

    for (const [canonicalName, info] of Object.entries(this.semanticMap.members)) {
      if (norm(canonicalName) === nn) return canonicalName;
      if (info.aliases.some((a) => norm(a) === nn)) return canonicalName;
    }

    // vocabulary person 타입
    const entry = this._findVocabEntry(name);
    if (entry?.type === 'person') return entry.resolves_to;

    return null;
  }

  // ── 하위 페이지 해결 ──────────────────────────────────────────────

  /** 쿼리 문자열로 하위 페이지 해결 (fetch_page용) */
  private _resolveSubPage(
    query:    string,
    warnings: string[],
  ): { pageId: string; title: string } | undefined {
    if (!query) return undefined;
    const nq = norm(query);

    // semanticMap.subPages의 userTerms 매칭
    for (const [pageId, info] of Object.entries(this.semanticMap.subPages)) {
      if (info.userTerms.some((t) => norm(t) === nq)) {
        // title은 pageStructure에서 조회
        const sp = this.pageStructure?.subPages.find((p) => p.pageId === pageId);
        return { pageId, title: sp?.title ?? info.purpose };
      }
    }

    // pageStructure 타이틀 직접 매칭
    if (this.pageStructure) {
      for (const sp of this.pageStructure.subPages) {
        const nt = norm(sp.title);
        if (nt === nq || nt.includes(nq) || nq.includes(nt)) {
          return { pageId: sp.pageId, title: sp.title };
        }
      }
    }

    warnings.push(`sub-page "${query}" 해결 실패`);
    return undefined;
  }

  /** DB 이름으로 하위 페이지 내부 DB 해결 (query_sub_db용) */
  private _resolveSubPageDb(
    dbName:   string,
    warnings: string[],
  ): { resolvedDb: ResolvedDb; pageId: string; pageTitle: string } | undefined {
    if (!this.pageStructure) return undefined;
    const nq = norm(dbName);

    for (const subPage of this.pageStructure.subPages) {
      for (const childDb of subPage.childDatabases ?? []) {
        const dn = norm(childDb.name);
        if (dn === nq || dn.includes(nq) || nq.includes(dn)) {
          if (dn !== nq) {
            warnings.push(`targetDb "${dbName}" → sub-page "${subPage.title}"의 "${childDb.name}" (부분 매칭)`);
          }
          return {
            resolvedDb: {
              name:          childDb.name,
              dataSourceId:  childDb.dataSourceId,
              dataSourceUrl: childDb.dataSourceUrl,
            },
            pageId:    subPage.pageId,
            pageTitle: subPage.title,
          };
        }
      }
    }

    warnings.push(`sub-page DB "${dbName}" 해결 실패`);
    return undefined;
  }
}
