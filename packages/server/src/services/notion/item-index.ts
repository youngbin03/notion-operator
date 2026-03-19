import { notionFetch } from './client.js';
import type { SemanticMap } from '../ai/semantic-mapper.js';

// ── 공개 타입 ─────────────────────────────────────────────────────

/** 속성별 검색용 메타데이터 (인덱싱 시 1회 생성) */
export interface PropertySearchMeta {
  value:     string;
  /** 상태 의미 분류: not_started | in_progress | done | undefined */
  semantic?: string | undefined;
  /** relation 대상 pageId 목록 */
  pageIds?:  string[];
  /** people userId 목록 */
  userIds?:  string[];
  /** 검색 가능한 모든 별칭 */
  aliases:   string[];
}

/** 시간 기반 메타데이터 (인덱싱 시 계산) */
export interface TemporalMeta {
  createdAt:         string;   // ISO date (YYYY-MM-DD)
  lastEditedAt:      string;   // ISO date (YYYY-MM-DD)
  ageInDays:         number;   // 생성 후 경과일
  lastEditedDaysAgo: number;   // 마지막 수정 후 경과일
  isStale:           boolean;  // not_started & age>14 | in_progress & lastEdited>7
  isRecent:          boolean;  // ageInDays ≤ 3
  carryoverCount:    number;   // 이월 추정 횟수 (2주 스프린트 기준)
}

/** 엔티티 관계 (인덱싱 시 추출) */
export interface EntityRelation {
  property:     string;   // 관계 속성명 (예: "🚀 Sprint Board")
  targetDbName: string;   // 대상 DB명 (예: "스프린트")
  targetPageId: string;   // 대상 항목 pageId
  targetTitle:  string;   // 대상 항목 제목 (예: "아지토 스프린트 3차")
}

export interface IndexedItem {
  pageId:          string;
  title:           string;
  normalizedTitle: string;
  dbName:          string;
  dataSourceId:    string;
  /** 모든 값은 string | null (배열은 ", "로 join, relation은 대상 제목으로 resolve) */
  properties:      Record<string, string | null>;
  /** 속성별 검색 메타데이터 (별칭, semantic 등) */
  searchMeta:      Record<string, PropertySearchMeta>;
  /** 시간 기반 메타 (생성일, 수정일, 경과일, stale/recent 등) */
  temporal?:       TemporalMeta;
  /** 엔티티 관계 (relation 속성에서 추출) */
  relations:       EntityRelation[];
}

export interface ResolvedFilter {
  prop:     string;
  value?:   string;
  op?:      'equals' | 'not_equals' | 'contains'
          | 'after' | 'before' | 'on_or_after' | 'on_or_before';
  /** 의미 기반 필터: statusFlow 사용 */
  semantic?: 'not_done' | 'done' | 'in_progress' | 'not_started';
  /** 날짜 범위 필터 (ISO YYYY-MM-DD) — CommandResolver가 상대 키워드를 변환해 주입 */
  dateRange?: { from?: string; to?: string };
  /** 시간 기반 필터: TemporalMeta 활용 */
  temporal?: 'stale' | 'recent' | 'old';
}

// ── 내부 raw 타입 ─────────────────────────────────────────────────

type RawPage = {
  id:               string;
  in_trash?:        boolean;
  created_time?:    string;   // ISO 8601
  last_edited_time?: string;  // ISO 8601
  properties?:      Record<string, Record<string, unknown>>;
};

type QueryResponse = {
  results:     RawPage[];
  has_more:    boolean;
  next_cursor: string | null;
};

// ── 텍스트 정규화 ─────────────────────────────────────────────────

function normalize(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * 한글 숫자를 아라비아 숫자로 변환한 정규화 문자열 반환.
 * "아지토스프린트삼" → "아지토스프린트3"
 * "이차" → "2차"
 */
function normalizeWithKoreanNums(text: string): string {
  let result = normalize(text);
  for (const [kr, num] of Object.entries(KOREAN_NUMS)) {
    result = result.replaceAll(kr, num);
  }
  return result;
}

// ── Levenshtein 거리 ──────────────────────────────────────────────

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  // 짧은 문자열이 a가 되도록
  if (a.length > b.length) { const t = a; a = b; b = t; }

  const alen = a.length;
  const blen = b.length;
  let prev = Array.from({ length: alen + 1 }, (_, i) => i);
  let curr = new Array<number>(alen + 1);

  for (let j = 1; j <= blen; j++) {
    curr[0] = j;
    for (let i = 1; i <= alen; i++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[i] = Math.min(
        curr[i - 1]! + 1,
        prev[i]!     + 1,
        prev[i - 1]! + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[alen]!;
}

/**
 * haystack 내 길이 needle.length ±1 인 모든 부분 문자열에 대해
 * Levenshtein 거리 ≤ maxDist 인 것이 있으면 true.
 * STT 오류 보정용 ("삼찬" ↔ "삼차" → distance 1).
 */
function fuzzySubstringMatch(haystack: string, needle: string, maxDist: number): boolean {
  const nl = needle.length;
  if (nl === 0 || haystack.length === 0) return false;
  // 슬라이딩 윈도우: needle 길이 ± maxDist 범위
  for (let wl = Math.max(1, nl - maxDist); wl <= nl + maxDist; wl++) {
    for (let i = 0; i <= haystack.length - wl; i++) {
      if (levenshtein(haystack.slice(i, i + wl), needle) <= maxDist) return true;
    }
  }
  return false;
}

/** semanticMap에서 relation 속성의 대상 DB명 조회 */
function getRelationTargetDb(
  semanticMap: SemanticMap | null,
  dbName: string,
  propName: string,
): string {
  if (!semanticMap) return '(unknown)';
  const db = semanticMap.databases[dbName];
  if (!db?.relations) return '(unknown)';
  const rel = db.relations.find((r) => r.property === propName);
  return rel?.targetDb ?? '(unknown)';
}

// ── 별칭 생성 유틸리티 ──────────────────────────────────────────────

const KOREAN_NUMS: Record<string, string> = {
  일: '1', 이: '2', 삼: '3', 사: '4', 오: '5',
  육: '6', 칠: '7', 팔: '8', 구: '9', 십: '10',
};

/**
 * 텍스트에서 검색 가능한 별칭 목록 생성.
 * "아지토 스프린트 2차" → ["아지토 스프린트 2차", "아지토스프린트2차", "스프린트2차", "2차"]
 */
function generateTextAliases(name: string): string[] {
  if (!name) return [];
  const aliases = new Set<string>();
  aliases.add(name);
  aliases.add(name.replace(/\s+/g, ''));

  // 숫자+접미 패턴: "2차", "3번" 등
  const numMatch = name.match(/(\d+)\s*(?:차|번|호|기|회|주차?)/);
  if (numMatch?.[0]) {
    aliases.add(numMatch[0].replace(/\s+/g, ''));
  }

  // 한글 숫자 → 아라비아: "삼차" → "3차"
  for (const [kr, num] of Object.entries(KOREAN_NUMS)) {
    if (name.includes(kr + '차')) aliases.add(num + '차');
    if (name.includes(kr + '번')) aliases.add(num + '번');
  }

  // 마지막 단어 / 후반부 약칭
  const parts = name.split(/\s+/);
  if (parts.length > 1) {
    aliases.add(parts[parts.length - 1]!);          // "2차"
    aliases.add(parts.slice(1).join(''));             // "스프린트2차"
  }

  return [...aliases];
}

/** 상태값 + semantic → 검색 별칭 */
function generateStatusAliases(value: string, semantic: string | undefined): string[] {
  const aliases = new Set<string>();
  aliases.add(value);
  aliases.add(value.replace(/\s+/g, ''));

  if (semantic) {
    aliases.add(semantic);
    const SEMANTIC_KR: Record<string, string[]> = {
      not_started: ['미시작', 'todo', '할일', '시작전'],
      in_progress: ['진행중', '진행', 'doing', '작업중'],
      done:        ['완료', '끝', '완성', 'done', '종료'],
    };
    SEMANTIC_KR[semantic]?.forEach((a) => aliases.add(a));
  }

  return [...aliases];
}

/** 사람 이름 → 검색 별칭 ("김성은" → ["김성은", "성은"]) */
function generateNameAliases(name: string): string[] {
  if (!name) return [];
  const aliases = [name];
  if (name.length >= 2) aliases.push(name.substring(1));
  return aliases;
}

// ── 속성값 → string | null ────────────────────────────────────────

function extractStringValue(
  propVal:    Record<string, unknown>,
  titleCache: Map<string, string>,
): string | null {
  const type = propVal['type'] as string | undefined;
  if (!type) return null;

  switch (type) {
    case 'title':
    case 'rich_text': {
      const arr = propVal[type] as Array<{ plain_text?: string }> | undefined;
      const s   = arr?.map((t) => t.plain_text ?? '').join('') ?? '';
      return s || null;
    }
    case 'status': {
      const s = propVal['status'] as { name?: string } | null | undefined;
      return s?.name ?? null;
    }
    case 'select': {
      const s = propVal['select'] as { name?: string } | null | undefined;
      return s?.name ?? null;
    }
    case 'multi_select': {
      const arr = propVal['multi_select'] as Array<{ name: string }> | undefined;
      const vs  = arr?.map((s) => s.name) ?? [];
      return vs.length ? vs.join(', ') : null;
    }
    case 'people': {
      const arr = propVal['people'] as Array<{ name?: string }> | undefined;
      const vs  = arr?.map((p) => p.name ?? '').filter(Boolean) ?? [];
      return vs.length ? vs.join(', ') : null;
    }
    case 'date': {
      const d = propVal['date'] as { start?: string } | null | undefined;
      return d?.start ?? null;
    }
    case 'relation': {
      const arr = propVal['relation'] as Array<{ id: string }> | undefined;
      if (!arr?.length) return null;
      const titles = arr.map((r) => titleCache.get(r.id) ?? r.id);
      return titles.join(', ');
    }
    case 'number': {
      const n = propVal['number'];
      return n != null ? String(n) : null;
    }
    case 'checkbox':
      return propVal['checkbox'] != null ? String(propVal['checkbox']) : null;
    case 'url':
      return (propVal['url'] as string | null) ?? null;
    case 'formula': {
      const f = propVal['formula'] as Record<string, unknown> | undefined;
      const v = f?.['string'] ?? f?.['number'] ?? f?.['boolean'];
      return v != null ? String(v) : null;
    }
    default:
      return null;
  }
}

// ── 페이지 배열 → IndexedItem 변환 ───────────────────────────────

function convertPages(
  pages:        RawPage[],
  dbName:       string,
  dataSourceId: string,
  titleCache:   Map<string, string>,
  semanticMap:  SemanticMap | null,
): IndexedItem[] {
  // statusFlow 조회: 정확매칭 우선, 실패 시 정규화 매칭 폴백
  let statusFlow = semanticMap?.databases[dbName]?.statusFlow ?? null;
  if (!statusFlow && semanticMap) {
    const ndb = normalize(dbName);
    for (const [key, info] of Object.entries(semanticMap.databases)) {
      if (normalize(key) === ndb && info.statusFlow) { statusFlow = info.statusFlow; break; }
    }
  }
  if (statusFlow) {
    console.log(`[item-index] "${dbName}" statusFlow: notStarted=[${statusFlow.notStarted.join(',')}], inProgress=[${statusFlow.inProgress.join(',')}], done=[${statusFlow.done.join(',')}]`);
  } else {
    console.log(`[item-index] "${dbName}" statusFlow: (없음)`);
  }

  return pages.map((page): IndexedItem => {
    const props  = page.properties ?? {};
    let   title  = '';
    const properties: Record<string, string | null> = {};
    const searchMeta: Record<string, PropertySearchMeta> = {};

    for (const [rawName, val] of Object.entries(props)) {
      // Notion API가 NBSP(U+00A0)를 속성명에 사용하는 경우가 있음 → 일반 공백으로 정규화
      const name = rawName.replace(/\u00a0/g, ' ');
      const type = val['type'] as string | undefined;
      const s    = extractStringValue(val, titleCache);
      properties[name] = s;
      if (type === 'title' && s) title = s;

      // searchMeta 생성
      if (!s || !type) continue;

      switch (type) {
        case 'title': {
          // 제목 검색용 별칭: 공백 제거 변형 포함 ("유저인증 구현하기" ↔ "유저인증구현하기")
          searchMeta[name] = {
            value:   s,
            aliases: generateTextAliases(s),
          };
          break;
        }

        case 'status': {
          let semantic: string | undefined;
          if (statusFlow) {
            if (statusFlow.notStarted.includes(s))   semantic = 'not_started';
            else if (statusFlow.inProgress.includes(s)) semantic = 'in_progress';
            else if (statusFlow.done.includes(s))       semantic = 'done';
          }
          searchMeta[name] = {
            value:    s,
            semantic,
            aliases:  generateStatusAliases(s, semantic),
          };
          break;
        }

        case 'select':
        case 'multi_select': {
          const values = s.split(', ');
          searchMeta[name] = {
            value:   s,
            aliases: values.flatMap(generateTextAliases),
          };
          break;
        }

        case 'relation': {
          // s는 이미 titleCache로 resolve된 제목 문자열
          const arr    = val['relation'] as Array<{ id: string }> | undefined;
          const pIds   = arr?.map((r) => r.id) ?? [];
          const titles = s.split(', ');
          searchMeta[name] = {
            value:   s,
            pageIds: pIds,
            aliases: titles.flatMap(generateTextAliases),
          };
          break;
        }

        case 'people': {
          const arr  = val['people'] as Array<{ id?: string; name?: string }> | undefined;
          const uIds = arr?.map((p) => p.id).filter(Boolean) as string[] ?? [];
          const names = s.split(', ');
          searchMeta[name] = {
            value:   s,
            userIds: uIds,
            aliases: names.flatMap(generateNameAliases),
          };
          break;
        }

        // date, number 등은 별칭 불필요 — 원본 값으로 비교
        default:
          break;
      }
    }

    // TemporalMeta 계산
    let temporal: TemporalMeta | undefined;
    if (page.created_time) {
      const now     = new Date();
      const created = new Date(page.created_time);
      const edited  = page.last_edited_time ? new Date(page.last_edited_time) : created;
      const msPerDay = 86_400_000;
      const ageInDays         = Math.floor((now.getTime() - created.getTime()) / msPerDay);
      const lastEditedDaysAgo = Math.floor((now.getTime() - edited.getTime())  / msPerDay);

      // 상태 기반 stale 판단:
      // - not_started + 14일 이상 → 시작도 안 한 채 방치
      // - in_progress + 마지막 수정 7일 이상 → 진행 중이지만 정체
      const statusSemantic = Object.values(searchMeta).find((m) => m.semantic)?.semantic;
      const isStale =
        (statusSemantic === 'not_started' && ageInDays > 14) ||
        (statusSemantic === 'in_progress' && lastEditedDaysAgo > 7);

      // 이월 추정: 2주 스프린트 기준 (done 제외)
      const carryoverCount = statusSemantic !== 'done'
        ? Math.max(0, Math.floor(ageInDays / 14))
        : 0;

      temporal = {
        createdAt:         page.created_time.slice(0, 10),
        lastEditedAt:      (page.last_edited_time ?? page.created_time).slice(0, 10),
        ageInDays,
        lastEditedDaysAgo,
        isStale,
        isRecent:          ageInDays <= 3,
        carryoverCount,
      };
    }

    // 엔티티 관계 추출
    const relations: EntityRelation[] = [];
    for (const [rawName, val] of Object.entries(props)) {
      const name = rawName.replace(/\u00a0/g, ' ');
      if (val['type'] === 'relation') {
        const arr = val['relation'] as Array<{ id: string }> | undefined;
        if (!arr?.length) continue;
        // semanticMap에서 관계 대상 DB명 조회
        const targetDbName = getRelationTargetDb(semanticMap, dbName, name);
        for (const r of arr) {
          const resolvedTitle = titleCache.get(r.id) ?? r.id;
          relations.push({ property: name, targetDbName, targetPageId: r.id, targetTitle: resolvedTitle });
        }
      }
    }

    const item: IndexedItem = {
      pageId:          page.id,
      title,
      normalizedTitle: normalize(title),
      dbName,
      dataSourceId,
      properties,
      searchMeta,
      relations,
    };
    if (temporal) item.temporal = temporal;
    return item;
  });
}

// ── relation ID 일괄 해결 ─────────────────────────────────────────

async function resolveRelationIds(
  pages:      RawPage[],
  titleCache: Map<string, string>,
): Promise<void> {
  const ids = new Set<string>();
  for (const page of pages) {
    for (const propVal of Object.values(page.properties ?? {})) {
      if (propVal['type'] === 'relation') {
        const arr = propVal['relation'] as Array<{ id: string }> | undefined;
        arr?.forEach((r) => { if (!titleCache.has(r.id)) ids.add(r.id); });
      }
    }
  }
  if (!ids.size) return;

  await Promise.allSettled(
    [...ids].slice(0, 50).map(async (id) => {
      try {
        const p = await notionFetch<{ properties?: Record<string, Record<string, unknown>> }>(
          `/pages/${id}`,
        );
        for (const val of Object.values(p.properties ?? {})) {
          if (val['type'] === 'title') {
            const arr = val['title'] as Array<{ plain_text?: string }> | undefined;
            const t   = arr?.map((x) => x.plain_text ?? '').join('') ?? '';
            if (t) { titleCache.set(id, t); return; }
          }
        }
        titleCache.set(id, id);
      } catch {
        titleCache.set(id, id);
      }
    }),
  );
}

// ── 전체 페이지 수집 (페이지네이션) ──────────────────────────────

async function fetchAllPages(
  dataSourceId: string,
  databaseId?:  string,
): Promise<RawPage[]> {
  const all: RawPage[] = [];
  let cursor: string | undefined;

  // data_source 우선, 폴백 database
  const baseUrl = `/data_sources/${dataSourceId}/query`;
  const fallbackUrl = databaseId ? `/databases/${databaseId}/query` : null;

  let useDataSource = true;

  while (true) {
    const body: Record<string, unknown> = { page_size: 100 };
    if (cursor) body['start_cursor'] = cursor;

    let res: QueryResponse | null = null;
    if (useDataSource) {
      try {
        res = await notionFetch<QueryResponse>(baseUrl, {
          method: 'POST',
          body:   JSON.stringify(body),
        });
      } catch (err) {
        console.warn(`[item-index] data_source 쿼리 실패: ${String(err)}`);
        if (!fallbackUrl) break;
        useDataSource = false;
      }
    }

    if (!res && fallbackUrl) {
      try {
        res = await notionFetch<QueryResponse>(fallbackUrl, {
          method: 'POST',
          body:   JSON.stringify(body),
        });
      } catch (err) {
        console.warn(`[item-index] database 쿼리 실패: ${String(err)}`);
        break;
      }
    }

    if (!res) break;

    const live = res.results.filter((p) => !p.in_trash);
    all.push(...live);

    if (!res.has_more || !res.next_cursor) break;
    cursor = res.next_cursor;
  }

  return all;
}

// ── 검색 결과 ─────────────────────────────────────────────────────

interface SearchHit {
  item:  IndexedItem;
  score: number;  // 낮을수록 좋음 (Levenshtein)
}

// ── ItemIndex 클래스 ──────────────────────────────────────────────

export class ItemIndex {
  /** dbName → 해당 DB의 모든 항목 */
  private items:       Map<string, IndexedItem[]>     = new Map();
  /** normalizedTitle → 해당 제목을 가진 항목들 (복수 DB 포함) */
  private titleIndex:  Map<string, IndexedItem[]>     = new Map();
  /** pageId → 항목 (updateItem 고속 접근용) */
  private pageIndex:   Map<string, IndexedItem>       = new Map();
  /** relation 대상 제목 캐시 (DB 공유) */
  private titleCache:  Map<string, string>            = new Map();
  /** Phase B에서 생성된 시맨틱 맵 (선택적) */
  private semanticMap: SemanticMap | null             = null;

  setSemanticMap(map: SemanticMap): void {
    this.semanticMap = map;
  }

  // ── 로드 ────────────────────────────────────────────────────────

  /**
   * 단일 DB의 전체 항목을 로드하여 인덱싱.
   * Phase C에서 각 DB별로 호출한다.
   */
  async loadFromDataSource(
    dataSourceId: string,
    dbName:       string,
    databaseId?:  string,
  ): Promise<void> {
    console.log(`[item-index] "${dbName}" 로드 시작 (ds=${dataSourceId?.slice(0,8) ?? 'none'}, db=${databaseId?.slice(0,8) ?? 'none'})`);

    const pages = await fetchAllPages(dataSourceId, databaseId);
    if (!pages.length) {
      console.log(`[item-index] "${dbName}" 0개 (빈 DB 또는 쿼리 실패)`);
      this.items.set(dbName, []);
      return;
    }

    // relation 타이틀 일괄 해결
    await resolveRelationIds(pages, this.titleCache);

    const converted = convertPages(pages, dbName, dataSourceId, this.titleCache, this.semanticMap);

    // titleCache에 이 DB 항목들의 pageId → title도 등록 (다른 DB의 relation 해결에 활용)
    for (const item of converted) {
      if (item.title) this.titleCache.set(item.pageId, item.title);
    }

    this.items.set(dbName, converted);
    this._indexItems(converted);

    console.log(`[item-index] "${dbName}" ${converted.length}개 인덱싱 완료`);
  }

  /** 이미 로드된 items를 titleIndex/pageIndex에 등록 */
  private _indexItems(items: IndexedItem[]): void {
    for (const item of items) {
      // titleIndex
      const nt = item.normalizedTitle;
      if (nt) {
        const bucket = this.titleIndex.get(nt) ?? [];
        bucket.push(item);
        this.titleIndex.set(nt, bucket);
      }
      // pageIndex
      this.pageIndex.set(item.pageId, item);
    }
  }

  // ── 검색 ────────────────────────────────────────────────────────

  /**
   * 자연어 쿼리로 항목 검색.
   * 1) vocabulary 해결 (SemanticMap)
   * 2) 정규화 후 exact/부분 매칭
   * 3) 토큰별 Levenshtein 유사도
   *
   * @param query    검색어 ("2차", "인스타 인증", ...)
   * @param dbFilter 특정 DB만 검색 (미지정이면 전체)
   * @param limit    최대 결과 수 (기본 10)
   */
  search(query: string, dbFilter?: string, limit = 10): IndexedItem[] {
    let candidates: IndexedItem[];
    if (dbFilter) {
      candidates = this.items.get(dbFilter) ?? [];
      // 정규화 폴백
      if (candidates.length === 0) {
        const nf = normalize(dbFilter);
        for (const [key, items] of this.items) {
          if (normalize(key) === nf && items.length > 0) { candidates = items; break; }
        }
      }
    } else {
      candidates = [...this.items.values()].flat();
    }

    if (!candidates.length) return [];

    // vocabulary 해결 시도 (item_alias 타입)
    const resolved = this._resolveVocabulary(query);
    const queries  = resolved ? [resolved, query] : [query];

    const hits = new Map<string, SearchHit>();  // pageId → best hit

    for (const q of queries) {
      const nq     = normalize(q);
      const tokens = q.split(/\s+/).map(normalize).filter(Boolean);

      for (const item of candidates) {
        if (!item.title) continue;

        const nt     = item.normalizedTitle;
        let   score  = Infinity;

        // 1. exact match
        if (nt === nq) {
          score = 0;
        }
        // 2. 부분 매칭
        else if (nt.includes(nq) || nq.includes(nt)) {
          score = Math.abs(nt.length - nq.length);
        }
        // 3. 토큰 기반 부분 매칭
        else if (tokens.length > 1 && tokens.every((t) => nt.includes(t))) {
          score = 5;
        }
        // 4. Levenshtein (단어 단위)
        else {
          const dist = levenshtein(nq, nt);
          const maxLen = Math.max(nq.length, nt.length);
          if (maxLen > 0) {
            const ratio = dist / maxLen;
            if (ratio <= 0.4) score = dist + 10;  // 40% 이하 오차만 허용
          }
        }

        if (score < Infinity) {
          const existing = hits.get(item.pageId);
          if (!existing || score < existing.score) {
            hits.set(item.pageId, { item, score });
          }
        }
      }
    }

    return [...hits.values()]
      .sort((a, b) => a.score - b.score)
      .slice(0, limit)
      .map((h) => h.item);
  }

  /** vocabulary의 item_alias/db_alias 해결 */
  private _resolveVocabulary(query: string): string | null {
    if (!this.semanticMap) return null;
    const vocab = this.semanticMap.vocabulary;
    const entry = vocab[query] ?? vocab[query.trim()];
    if (!entry) return null;
    if (entry.type === 'item_alias' || entry.type === 'db_alias') {
      return entry.resolves_to;
    }
    return null;
  }

  // ── 필터 조회 ────────────────────────────────────────────────────

  /**
   * 인메모리 필터링.
   * 각 필터는 AND 조건.
   * dateRange 필터가 있으면 결과를 해당 prop 기준으로 오름차순 정렬.
   */
  getByFilter(dbName: string, filters: ResolvedFilter[]): IndexedItem[] {
    let pool = this.items.get(dbName) ?? [];

    // 정확한 키로 못 찾으면 정규화 비교 폴백
    if (pool.length === 0 && dbName) {
      const nq = normalize(dbName);
      for (const [key, items] of this.items) {
        if (normalize(key) === nq && items.length > 0) {
          console.log(`[item-index] getByFilter 이름 보정: "${dbName}" → "${key}"`);
          pool = items;
          break;
        }
      }
    }

    if (filters.length) {
      console.log(`[item-index] getByFilter "${dbName}": pool=${pool.length}, filters=${JSON.stringify(filters.map(f => ({ prop: f.prop, op: f.op, value: f.value, semantic: f.semantic })))}`);
    }

    const filtered = filters.length
      ? pool.filter((item) => filters.every((f) => this._matchFilter(item, f)))
      : pool;

    if (filters.length && filtered.length !== pool.length) {
      console.log(`[item-index] getByFilter 결과: ${filtered.length}/${pool.length}개 매칭`);
      // 첫 번째 아이템의 관련 속성값 디버깅
      if (pool.length > 0 && filtered.length === 0) {
        const sample = pool[0]!;
        for (const f of filters) {
          const val = sample.properties[f.prop];
          const meta = sample.searchMeta[f.prop];
          console.log(`[item-index] 매칭 실패 디버그: prop="${f.prop}" val=${JSON.stringify(val)} semantic=${meta?.semantic} aliases=${JSON.stringify(meta?.aliases?.slice(0,5))}`);
        }
      }
    }

    // 날짜 필터가 있으면 해당 prop 기준 오름차순 정렬
    const dateProp = filters.find(
      (f) => f.dateRange !== undefined ||
             ['after', 'before', 'on_or_after', 'on_or_before'].includes(f.op ?? ''),
    )?.prop;

    if (dateProp) {
      return [...filtered].sort((a, b) => {
        const va = (a.properties[dateProp] ?? '').slice(0, 10);
        const vb = (b.properties[dateProp] ?? '').slice(0, 10);
        return va.localeCompare(vb);
      });
    }

    return filtered;
  }

  private _matchFilter(item: IndexedItem, f: ResolvedFilter): boolean {
    // temporal 필터 — TemporalMeta 기반 판정
    if (f.temporal) {
      return this._matchTemporal(item, f.temporal);
    }

    // semantic 필터 — searchMeta.semantic으로 즉시 판정
    if (f.semantic) {
      return this._matchSemantic(item, f.prop, f.semantic);
    }

    // 날짜 범위 필터
    if (f.dateRange) {
      return this._matchDateRange(item, f.prop, f.dateRange);
    }

    let matchedProp = f.prop;
    let raw  = item.properties[f.prop];
    let meta = item.searchMeta[f.prop];

    // 속성명 정규화 폴백
    if (raw == null && f.prop) {
      const np = normalize(f.prop);
      for (const key of Object.keys(item.properties)) {
        if (normalize(key) === np) { matchedProp = key; raw = item.properties[key]; meta = item.searchMeta[key]; break; }
      }
    }

    // title 폴백: prop이 "제목"/"이름"/"작업" 등 title 관련이면 item.title로 대체
    if (raw == null && f.prop) {
      const np = normalize(f.prop);
      const titleHints = ['제목', '이름', '작업', 'title', 'name'];
      if (titleHints.some((h) => normalize(h) === np)) {
        // title type 속성을 직접 찾기
        for (const key of Object.keys(item.searchMeta)) {
          if (item.searchMeta[key]?.value === item.title && item.title) {
            matchedProp = key; raw = item.properties[key]; meta = item.searchMeta[key]; break;
          }
        }
        // 그래도 못 찾으면 item.title 직접 사용
        if (raw == null && item.title) {
          raw = item.title;
        }
      }
    }

    const val  = raw ?? null;
    if (val === null) return f.op === 'not_equals';

    const op   = f.op ?? 'equals';
    const fval = f.value ?? '';

    switch (op) {
      case 'equals': {
        // 1. 원본 값 정확 매칭
        if (val === fval) return true;
        // 2. 정규화 정확 매칭
        if (normalize(val) === normalize(fval)) return true;
        // 2-b. 한글 숫자 변환 매칭 ("삼" ↔ "3")
        if (normalizeWithKoreanNums(val) === normalizeWithKoreanNums(fval)) return true;
        // 3. searchMeta 별칭 매칭
        if (meta?.aliases) {
          const nf = normalize(fval);
          const nfk = normalizeWithKoreanNums(fval);
          if (meta.aliases.some((a) => a === fval || normalize(a) === nf || normalizeWithKoreanNums(a) === nfk)) return true;
        }
        return false;
      }
      case 'not_equals':
        return val !== fval && normalize(val) !== normalize(fval);
      case 'contains': {
        const nfval = normalize(fval);
        const nfvalK = normalizeWithKoreanNums(fval);
        // 1. 원본 값 부분 매칭
        if (val.toLowerCase().includes(fval.toLowerCase())) return true;
        // 2. 정규화 부분 매칭
        const nval = normalize(val);
        if (nval.includes(nfval) || nfval.includes(nval)) return true;
        // 3. 한글 숫자 변환 부분 매칭 ("아지토스프린트삼" ↔ "아지토 스프린트 3차")
        const nvalK = normalizeWithKoreanNums(val);
        if (nvalK.includes(nfvalK) || nfvalK.includes(nvalK)) return true;
        // 4. searchMeta 별칭에서 부분 매칭
        if (meta?.aliases) {
          if (meta.aliases.some((a) => {
            const na = normalize(a);
            if (na.includes(nfval) || nfval.includes(na)) return true;
            const naK = normalizeWithKoreanNums(a);
            return naK.includes(nfvalK) || nfvalK.includes(naK);
          })) return true;
        }
        // 5. 퍼지 매칭 — STT 오류 보정 ("삼찬" ↔ "삼차", distance ≤ 1)
        // 짧은 필터값(3자 이하)에서는 fuzzy를 적용하면 "1차"≈"3차"처럼 오매칭 → 4자 이상만
        if (nfvalK.length >= 4 && fuzzySubstringMatch(nvalK, nfvalK, 1)) return true;
        if (nfvalK.length >= 4 && meta?.aliases) {
          if (meta.aliases.some((a) => fuzzySubstringMatch(normalizeWithKoreanNums(a), nfvalK, 1))) return true;
        }
        return false;
      }
      case 'after':
        return val.slice(0, 10) > fval.slice(0, 10);
      case 'before':
        return val.slice(0, 10) < fval.slice(0, 10);
      case 'on_or_after':
        return val.slice(0, 10) >= fval.slice(0, 10);
      case 'on_or_before':
        return val.slice(0, 10) <= fval.slice(0, 10);
      default:
        return false;
    }
  }

  private _matchDateRange(
    item:  IndexedItem,
    prop:  string,
    range: NonNullable<ResolvedFilter['dateRange']>,
  ): boolean {
    const raw = item.properties[prop];
    if (!raw) return false;
    const date = raw.slice(0, 10);   // YYYY-MM-DD
    if (range.from && date < range.from) return false;
    if (range.to   && date > range.to)   return false;
    return true;
  }

  private _matchTemporal(
    item:     IndexedItem,
    temporal: NonNullable<ResolvedFilter['temporal']>,
  ): boolean {
    const t = item.temporal;
    if (!t) return false;
    switch (temporal) {
      case 'stale':  return t.isStale;
      case 'recent': return t.isRecent;
      case 'old':    return t.ageInDays >= 30;
      // overdue: stale이면서 21일 초과 (심각 방치)
      default:       return false;
    }
  }

  private _matchSemantic(
    item:     IndexedItem,
    prop:     string,
    semantic: NonNullable<ResolvedFilter['semantic']>,
  ): boolean {
    // 속성명 직접 매칭 또는 정규화 매칭
    let val = item.properties[prop];
    if (val == null) {
      // 속성명 정규화 폴백 (예: "상태" vs "Status")
      const np = normalize(prop);
      for (const [key, v] of Object.entries(item.properties)) {
        if (normalize(key) === np && v != null) { val = v; prop = key; break; }
      }
    }
    if (val == null) return false;

    // searchMeta에 semantic이 있으면 즉시 판정 (인덱싱 시 계산 완료)
    const meta = item.searchMeta[prop];
    if (meta?.semantic) {
      switch (semantic) {
        case 'done':        return meta.semantic === 'done';
        case 'not_done':    return meta.semantic !== 'done';
        case 'in_progress': return meta.semantic === 'in_progress';
        case 'not_started': return meta.semantic === 'not_started';
        default:            return false;
      }
    }

    // searchMeta 없음 → statusFlow 직접 참조 폴백
    const flow = this._getStatusFlow(item.dbName);
    if (!flow) {
      // SemanticMap도 없음 → 문자열 휴리스틱
      const v = (val ?? '').toLowerCase();
      switch (semantic) {
        case 'done':        return v.includes('완료') || v.includes('done')  || v.includes('종료');
        case 'not_done':    return !v.includes('완료') && !v.includes('done') && !v.includes('종료');
        case 'in_progress': return v.includes('진행') || v.includes('progress');
        case 'not_started': return v.includes('시작') || v.includes('전') || v.includes('todo');
        default:            return false;
      }
    }

    switch (semantic) {
      case 'done':        return flow.done.includes(val ?? '');
      case 'not_done':    return !flow.done.includes(val ?? '');
      case 'in_progress': return flow.inProgress.includes(val ?? '');
      case 'not_started': return flow.notStarted.includes(val ?? '');
      default:            return false;
    }
  }

  private _getStatusFlow(dbName: string) {
    const direct = this.semanticMap?.databases[dbName]?.statusFlow;
    if (direct) return direct;
    if (!this.semanticMap) return null;
    const ndb = normalize(dbName);
    for (const [key, info] of Object.entries(this.semanticMap.databases)) {
      if (normalize(key) === ndb && info.statusFlow) return info.statusFlow;
    }
    return null;
  }

  // ── 갱신 ────────────────────────────────────────────────────────

  addItem(dbName: string, item: IndexedItem): void {
    const bucket = this.items.get(dbName) ?? [];
    bucket.push(item);
    this.items.set(dbName, bucket);
    this._indexItems([item]);
  }

  updateItem(pageId: string, changes: Record<string, string | null>): void {
    const item = this.pageIndex.get(pageId);
    if (!item) return;

    // properties 적용 + searchMeta 재생성
    for (const [k, v] of Object.entries(changes)) {
      item.properties[k] = v;

      // searchMeta 갱신: status 속성이면 semantic 재분류
      if (v !== null) {
        const existingMeta = item.searchMeta[k];
        if (existingMeta?.semantic !== undefined) {
          // status 속성 — semantic 재분류
          const flow = this._getStatusFlow(item.dbName);
          let semantic: string | undefined;
          if (flow) {
            if (flow.notStarted.includes(v))   semantic = 'not_started';
            else if (flow.inProgress.includes(v)) semantic = 'in_progress';
            else if (flow.done.includes(v))       semantic = 'done';
          }
          item.searchMeta[k] = {
            value:    v,
            semantic,
            aliases:  generateStatusAliases(v, semantic),
          };
        } else {
          // 기타 속성 — 기본 텍스트 별칭으로 갱신
          item.searchMeta[k] = {
            value:   v,
            aliases: generateTextAliases(v),
          };
        }
      } else {
        delete item.searchMeta[k];
      }
    }

    // title 변경 감지 및 titleIndex 갱신
    const newTitle = Object.entries(changes).find(
      ([, v]) => v !== null && v !== item.title,
    )?.[1];

    if (newTitle && newTitle !== item.title) {
      // 구 titleIndex 제거
      const old = this.titleIndex.get(item.normalizedTitle);
      if (old) {
        const filtered = old.filter((i) => i.pageId !== pageId);
        if (filtered.length) this.titleIndex.set(item.normalizedTitle, filtered);
        else this.titleIndex.delete(item.normalizedTitle);
      }

      item.title           = newTitle;
      item.normalizedTitle = normalize(newTitle);
      this.titleCache.set(pageId, newTitle);

      const bucket = this.titleIndex.get(item.normalizedTitle) ?? [];
      bucket.push(item);
      this.titleIndex.set(item.normalizedTitle, bucket);
    }
  }

  // ── 조회 헬퍼 ────────────────────────────────────────────────────

  /** DB별 로드된 항목 수 반환 */
  stats(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const [db, items] of this.items) result[db] = items.length;
    return result;
  }

  getAll(dbName: string): IndexedItem[] {
    return this.items.get(dbName) ?? [];
  }

  /** 전체 DB의 모든 항목 반환 */
  getAllItems(): IndexedItem[] {
    const all: IndexedItem[] = [];
    for (const items of this.items.values()) {
      all.push(...items);
    }
    return all;
  }

  /** 인덱싱된 DB 이름 목록 */
  getDbNames(): string[] {
    return [...this.items.keys()];
  }

  getByPageId(pageId: string): IndexedItem | null {
    return this.pageIndex.get(pageId) ?? null;
  }
}
