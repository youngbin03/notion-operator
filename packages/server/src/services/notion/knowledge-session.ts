import Anthropic from '@anthropic-ai/sdk';
import { parsePageStructure, type PageStructure } from './schema-parser.js';
import { generateSemanticMap, buildFallbackSemanticMap, type SemanticMap } from '../ai/semantic-mapper.js';
import { getCachedSemanticMap, cacheSemanticMap, invalidateSemanticMap } from './semantic-cache.js';
import { saveSemanticMapToNotion, hashStructure } from './semantic-page.js';
import { waitForPrefetch, takePrefetchStructure } from './prefetch-registry.js';
import { FOOTER_SENTINEL } from '../../constants.js';
import { ItemIndex, type IndexedItem } from './item-index.js';
import { CommandResolver, type ResolvedCommand } from '../ai/command-resolver.js';
import { fetchWorkspaceUsers } from './knowledge-loader.js';
import { notionFetch } from './client.js';
import { appendPageMarkdown } from './pages.js';
import type { TranscriptBuffer } from '../transcription/buffer.js';
import type { TeamMember } from './knowledge-loader.js';
import type { ParsedCommand, CommandType, WsCommandResultMessage } from '@notion-ai/shared';

function nowKR(): string {
  return new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
}

async function appendToLiveSection(pageId: string, content: string): Promise<void> {
  await appendPageMarkdown(pageId, content, FOOTER_SENTINEL);
}

/** 기존 마크다운 섹션을 새 내용으로 교체 (update_content API) */
async function replaceSectionMarkdown(pageId: string, oldStr: string, newStr: string): Promise<boolean> {
  try {
    await notionFetch(`/pages/${pageId}/markdown`, {
      method: 'PATCH',
      body: JSON.stringify({
        type: 'update_content',
        update_content: {
          content_updates: [{ old_str: oldStr, new_str: newStr }],
        },
      }),
    });
    return true;
  } catch (err) {
    console.warn(`[knowledge-session] 섹션 교체 실패 (폴백: append):`, String(err));
    return false;
  }
}

// ── 공개 타입 ─────────────────────────────────────────────────────

export interface SessionExecutionResult {
  ok:          boolean;
  commandType: CommandType;
  summary:     string;
  detail?:     string;
  markdown?:   string;
  error?:      string;
}

// ── 샘플 아이템 조회 (Phase B용: DB별 최대 5개) ──────────────────

export async function fetchSampleItems(
  databases: Array<{ databaseId: string; dataSourceId: string }>,
): Promise<Map<string, unknown[]>> {
  const map = new Map<string, unknown[]>();

  await Promise.allSettled(
    databases.map(async (db) => {
      const body = JSON.stringify({ page_size: 5 });
      try {
        const res = await notionFetch<{ results: unknown[] }>(
          `/data_sources/${db.dataSourceId}/query`,
          { method: 'POST', body },
        );
        map.set(db.databaseId, res.results ?? []);
        return;
      } catch { /* fallthrough to database endpoint */ }

      try {
        const res = await notionFetch<{ results: unknown[] }>(
          `/databases/${db.databaseId}/query`,
          { method: 'POST', body },
        );
        map.set(db.databaseId, res.results ?? []);
      } catch { /* skip */ }
    }),
  );

  return map;
}

// ── IndexedItem 마크다운 포맷터 ──────────────────────────────────

function formatItemsMarkdown(
  items:  IndexedItem[],
  format: 'table' | 'list' | 'summary',
  groupBy?: string,
): string {
  if (items.length === 0) return '_(결과 없음)_';

  if (format === 'list') {
    return items.map((i) => {
      const status =
        Object.values(i.properties).find((v) => v !== null) ?? '';
      return `- ${i.title}${status ? ` (${status})` : ''}`;
    }).join('\n');
  }

  if (format === 'summary' && groupBy) {
    const counts = new Map<string, number>();
    for (const item of items) {
      const val = item.properties[groupBy] ?? '미분류';
      counts.set(val, (counts.get(val) ?? 0) + 1);
    }
    return [...counts.entries()].map(([k, v]) => `- ${k}: ${v}개`).join('\n');
  }

  // table: title column + up to 4 non-title property columns + temporal hint
  // 전체 아이템에서 가장 자주 값이 있는 속성을 우선 선택
  const propFreq = new Map<string, number>();
  for (const item of items) {
    for (const [key, val] of Object.entries(item.properties)) {
      if (val !== null && key !== item.title) {
        propFreq.set(key, (propFreq.get(key) ?? 0) + 1);
      }
    }
  }
  // title 타입 속성 제외 (이미 제목 열에 표시), 빈도 내림차순 정렬
  const sample = items[0];
  const propCols = [...propFreq.entries()]
    .filter(([k]) => {
      // 제목과 동일한 값을 가진 속성은 제외
      if (sample && sample.properties[k] === sample.title) return false;
      return true;
    })
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([k]) => k);

  // temporal 힌트 열 추가 여부: 하나라도 temporal 정보가 있으면 추가
  const hasTemporalData = items.some((i) => i.temporal);

  const cols   = ['제목', ...propCols, ...(hasTemporalData ? ['비고'] : [])];
  const header = '| ' + cols.join(' | ') + ' |';
  const sep    = '| ' + cols.map(() => '---').join(' | ') + ' |';
  const rows   = items.map((item) => {
    // temporal 힌트 생성
    const hints: string[] = [];
    if (item.temporal) {
      if (item.temporal.isStale)  hints.push(`⚠️ ${item.temporal.ageInDays}일째`);
      else if (item.temporal.isRecent) hints.push('🆕 최근');
      if (item.temporal.carryoverCount > 1) hints.push(`🔄 ${item.temporal.carryoverCount}회 이월`);
    }
    const hintStr = hints.join(' ');

    const cells = [
      item.title,
      ...propCols.map((p) => item.properties[p] ?? ''),
      ...(hasTemporalData ? [hintStr] : []),
    ];
    return '| ' + cells.join(' | ') + ' |';
  });
  return [header, sep, ...rows].join('\n');
}

// ── Notion 속성 페이로드 빌더 ─────────────────────────────────────

function buildPropPayload(propType: string, value: string): Record<string, unknown> {
  switch (propType) {
    case 'status':       return { status:       { name: value } };
    case 'select':       return { select:       { name: value } };
    case 'multi_select': return { multi_select: [{ name: value }] };
    case 'relation':     return { relation:     [{ id: value }] };   // value = pageId
    case 'people':       return { people:       [{ object: 'user', id: value }] }; // value = userId
    case 'date':         return { date:         { start: value } };
    case 'title':        return { title:        [{ text: { content: value } }] };
    default:             return { rich_text:    [{ text: { content: value } }] };
  }
}

// ── KnowledgeSession ─────────────────────────────────────────────

// ── 대기 명령 큐 ─────────────────────────────────────────────────

interface PendingCommand {
  commandId:     string;
  cmd:           ParsedCommand;
  meetingPageId: string;
  timestamp:     number;
}

const PENDING_TTL_MS = 15_000; // 15초 초과 대기 명령은 스킵

function commandNeedsItems(type: string): boolean {
  return ['query_and_display', 'move_items', 'update_properties', 'summarize', 'fetch_page', 'query_sub_db'].includes(type);
}

/** 마지막 표시된 쿼리 결과 추적 (테이블 업데이트용) */
interface LastDisplayedQuery {
  meetingPageId: string;
  markdown:      string;     // 전체 섹션 마크다운 (heading + count + table)
  dbName:        string;
  filters:       import('./item-index.js').ResolvedFilter[];
  format:        'table' | 'list' | 'summary';
  timestamp:     number;
}

// ── 회의록 DB 탐색 (standalone) ──────────────────────────────────

export interface MeetingDbInfo {
  databaseId:   string;
  dataSourceId: string;
  titleProp:    string;
  dateProp:     string | null;
}

/**
 * 시맨틱 맵의 subPages에서 회의록 DB를 찾아 반환
 * "회의록", "미팅", "meeting" 키워드를 가진 database_container subPage의
 * childDatabases 중 첫 번째 DB의 정보를 반환
 */
export function findMeetingNotesDb(
  semanticMap:   SemanticMap | null,
  pageStructure: PageStructure | null,
): MeetingDbInfo | null {
  if (!semanticMap || !pageStructure) return null;

  for (const [pageName, pageInfo] of Object.entries(semanticMap.subPages ?? {})) {
    const isMeetingPage =
      pageName.includes('회의') ||
      pageName.includes('미팅') ||
      pageName.toLowerCase().includes('meeting') ||
      (pageInfo.userTerms ?? []).some((t) =>
        t.includes('회의') || t.includes('미팅') || t.toLowerCase().includes('meeting'),
      );

    if (!isMeetingPage || pageInfo.contentType !== 'database_container') continue;

    const subPage = pageStructure.subPages?.find((sp) => sp.title === pageName);
    if (!subPage?.childDatabases?.length) continue;

    const childDb = subPage.childDatabases[0]!;
    const titleProp = childDb.properties?.find((p) => p.type === 'title')?.name ?? '이름';
    const dateProp  = childDb.properties?.find((p) => p.type === 'date')?.name ?? null;

    return {
      databaseId:   childDb.databaseId,
      dataSourceId: childDb.dataSourceId,
      titleProp,
      dateProp,
    };
  }

  return null;
}

export class KnowledgeSession {
  private semanticMap:     SemanticMap | null     = null;
  private pageStructure:   PageStructure | null   = null;
  private itemIndex:       ItemIndex | null        = null;
  private resolver:        CommandResolver | null  = null;
  private teamMembers:     TeamMember[]            = [];
  /** dbName → actual Notion database UUID (for page creation) */
  private dbIdMap:         Map<string, string>     = new Map();
  /** 마지막 표시된 쿼리 (업데이트 시 테이블 교체용) */
  private lastDisplayedQuery: LastDisplayedQuery | null = null;

  // ── Phase B 완료 알림 ─────────────────────────────────────────────
  private phaseBResolve!:  () => void;
  readonly whenPhaseBReady: Promise<void>;

  constructor() {
    this.whenPhaseBReady = new Promise((r) => { this.phaseBResolve = r; });
  }

  // ── 대기 큐 ──────────────────────────────────────────────────────
  private phaseCComplete:  boolean                 = false;
  private pendingCommands: PendingCommand[]        = [];
  private onResult:        ((msg: WsCommandResultMessage) => void) | null = null;

  /** 프록시가 세션 결과를 클라이언트에 전달하기 위한 콜백 등록 */
  setResultHandler(fn: (msg: WsCommandResultMessage) => void): void {
    this.onResult = fn;
  }

  // ── 초기화 (Phase A → B → C) ────────────────────────────────────

  /**
   * Phase A: parsePageStructure → buffer.setPageStructure
   * Phase B: generateSemanticMap → buffer.setSemanticMap (resolves knowledgeReadyPromise)
   * Phase C: ItemIndex.loadFromDataSource × N DBs (parallel)
   */
  async initialize(
    parentPageId: string,
    buffer:       TranscriptBuffer,
  ): Promise<void> {
    // ── Phase A ────────────────────────────────────────────────────
    console.log(`[knowledge-session] Phase A 시작 (${parentPageId})`);
    const prefetched = takePrefetchStructure(parentPageId);
    if (prefetched) {
      console.log(`[knowledge-session] Phase A: prefetch 캐시 재사용`);
    }
    const ps = prefetched ?? await parsePageStructure(parentPageId);
    this.pageStructure = ps;
    buffer.setPageStructure(ps);

    for (const db of ps.databases) {
      this.dbIdMap.set(db.name, db.databaseId);
    }
    console.log(`[knowledge-session] Phase A 완료: DB ${ps.databases.length}개`);

    // ── Phase B ────────────────────────────────────────────────────
    let map: SemanticMap | null = null;

    // 구조 해시 계산 (Phase A 스키마 기반 — 캐시 무효화 판단에 사용)
    const structureHash = hashStructure(ps);

    // 캐시 히트 → 해시 검증 (프리페치 진행 중이면 최대 20초 대기)
    let cached = await getCachedSemanticMap(parentPageId);
    if (!cached) {
      const inflight = waitForPrefetch(parentPageId);
      if (inflight) {
        console.log(`[knowledge-session] Phase B: 프리페치 대기 중...`);
        await Promise.race([inflight, new Promise<void>((r) => setTimeout(r, 20_000))]);
        cached = await getCachedSemanticMap(parentPageId);
      }
    }

    if (cached) {
      if (cached._structureHash && cached._structureHash !== structureHash) {
        // 스키마 변경 감지 → 캐시 무효화 후 재생성
        console.log(`[knowledge-session] Phase B 스키마 변경 감지 → 캐시 무효화 (${parentPageId})`);
        invalidateSemanticMap(parentPageId).catch(() => { /* non-critical */ });
      } else {
        map = cached;
        console.log(`[knowledge-session] Phase B 캐시 히트: ${parentPageId}`);
      }
    }

    if (map === null) {
      const sampleItems = await fetchSampleItems(ps.databases);
      let generated = await generateSemanticMap(ps, sampleItems);

      // Phase B 결과가 비어있으면 (Haiku 실패 등) → Phase A 구조 기반 폴백
      if (Object.keys(generated.databases).length === 0) {
        console.warn('[knowledge-session] Phase B 결과 비어있음 → 폴백 맵 사용');
        generated = buildFallbackSemanticMap(ps);
      }

      // 해시 첨부 후 캐시 저장 + Notion 기록 — 비동기, 세션 초기화 블로킹하지 않음
      generated._structureHash = structureHash;
      cacheSemanticMap(parentPageId, generated).catch((err) =>
        console.warn('[knowledge-session] 캐시 저장 실패 (non-critical):', String(err)),
      );
      // Notion 시맨틱 맵 페이지 저장은 enrichment 후로 이동 (statusFlow 반영 위해)
      map = generated;
    }

    const fromCache = cached !== null && map === cached;
    // map은 위 분기에서 반드시 할당됨 (null 불가)
    const resolvedMap = map!;

    // PageStructure의 status 그룹으로 statusFlow 보강
    // Phase A의 Notion API groups가 ground truth — AI가 생성한 빈 배열을 항상 덮어씀
    for (const db of ps.databases) {
      const dbEntry = resolvedMap.databases[db.name];
      if (!dbEntry) continue;
      const statusProp = db.properties.find((p) => p.groups);
      if (!statusProp?.groups) continue;

      const phaseAFlow = {
        notStarted: statusProp.groups.to_do,
        inProgress: statusProp.groups.in_progress,
        done:       statusProp.groups.complete,
      };

      // AI가 생성한 statusFlow가 비어있거나 없으면 Phase A로 덮어씀
      const existing = dbEntry.statusFlow;
      const isEmptyFlow = !existing ||
        (existing.notStarted.length === 0 && existing.inProgress.length === 0 && existing.done.length === 0);

      if (isEmptyFlow) {
        dbEntry.statusFlow = phaseAFlow;
        console.log(
          `[knowledge-session] statusFlow 보강: "${db.name}" → ` +
          `notStarted=[${phaseAFlow.notStarted.join(',')}], ` +
          `inProgress=[${phaseAFlow.inProgress.join(',')}], ` +
          `done=[${phaseAFlow.done.join(',')}]`,
        );
      }
    }

    this.semanticMap  = resolvedMap;
    buffer.setSemanticMap(resolvedMap); // resolves knowledgeReadyPromise with null
    console.log(
      `[knowledge-session] Phase B 완료 (${fromCache ? '캐시' : 'Haiku'}): ` +
      `DB ${Object.keys(resolvedMap.databases).length}개, ` +
      `어휘 ${Object.keys(resolvedMap.vocabulary).length}개, ` +
      `팀원 ${Object.keys(resolvedMap.members).length}명`,
    );

    // 시맨틱 맵 페이지 저장은 Phase C 완료 후로 연기 (항목 통계 포함)

    // Phase B 완료 시그널 (회의록 DB 탐색 등 후속 작업 트리거)
    this.phaseBResolve();

    // SemanticMap members를 먼저 teamMembers에 반영 (ATTENDEE 감지 즉시 활용)
    const mapMembers: TeamMember[] = Object.entries(resolvedMap.members).map(([name]) => ({
      userId: '', name,
    }));
    if (mapMembers.length > 0) {
      this.teamMembers = mapMembers;
      console.log(`[knowledge-session] 팀원 조기 로드 (semanticMap): ${mapMembers.length}명`);
    }

    // ── 팀원 조회 (Phase C와 병렬) ─────────────────────────────────
    const [, members] = await Promise.all([
      // ── Phase C ────────────────────────────────────────────────────
      (async () => {
        const index = new ItemIndex();
        index.setSemanticMap(resolvedMap);
        this.itemIndex = index;

        // relation이 없는 DB 먼저 로드 (titleCache 채움)
        const hasRelation = (db: typeof ps.databases[0]) =>
          db.properties.some((p) => p.type === 'relation');
        const noDeps   = ps.databases.filter((db) => !hasRelation(db));
        const withDeps = ps.databases.filter((db) =>  hasRelation(db));

        // 1단계: 비-relation DB 병렬 로드 → titleCache에 항목 제목 등록
        if (noDeps.length > 0) {
          await Promise.allSettled(
            noDeps.map((db) =>
              index.loadFromDataSource(db.dataSourceId, db.name, db.databaseId),
            ),
          );
        }

        // 2단계: relation DB 순차 로드 (titleCache 활용해 제목 resolve)
        for (const db of withDeps) {
          await index.loadFromDataSource(db.dataSourceId, db.name, db.databaseId)
            .catch((err) => console.warn(`[knowledge-session] DB 로드 실패 (${db.name}):`, String(err)));
        }

        // 3단계: 하위 페이지 내부 DB 로드 (순차 — API 부하 분산)
        for (const subPage of ps.subPages) {
          for (const childDb of subPage.childDatabases ?? []) {
            this.dbIdMap.set(childDb.name, childDb.databaseId);
            await index.loadFromDataSource(childDb.dataSourceId, childDb.name, childDb.databaseId)
              .catch((err) => console.warn(`[knowledge-session] 하위 DB 로드 실패 (${childDb.name}):`, String(err)));
          }
        }

        this.phaseCComplete = true;
        console.log(`[knowledge-session] Phase C 완료:`, index.stats());
        // drain은 resolver 생성 후 (Promise.all 이후)에 실행

        // Phase C 완료 후 시맨틱 맵 페이지 저장 (enrichment + 항목 통계 포함)
        saveSemanticMapToNotion(parentPageId, resolvedMap, ps, index).catch((err) =>
          console.warn('[knowledge-session] Notion 맵 저장 실패 (non-critical):', String(err)),
        );
      })(),

      fetchWorkspaceUsers().catch(() => [] as TeamMember[]),
    ]);

    this.teamMembers = members;

    // ── CommandResolver ─────────────────────────────────────────────
    this.resolver = new CommandResolver(map, this.itemIndex!, this.teamMembers, this.pageStructure ?? undefined);
    console.log(`[knowledge-session] 초기화 완료 — resolver ready`);

    // Phase C 완료 + resolver 생성 후 대기 명령 재실행
    this._drainPendingQueue();
  }

  // ── 상태 조회 ────────────────────────────────────────────────────

  /** Phase C 완료 — 모든 기능 사용 가능 */
  isReady(): boolean {
    return this.resolver !== null;
  }

  /** Phase B 완료 — semanticMap 있음, 명령 수신 가능 (Phase C 대기 중일 수 있음) */
  hasSemanticMap(): boolean {
    return this.semanticMap !== null;
  }

  getSemanticMap(): SemanticMap | null {
    return this.semanticMap;
  }

  getItemIndex(): ItemIndex | null {
    return this.itemIndex;
  }

  getTeamMembers(): TeamMember[] {
    return this.teamMembers;
  }

  getPageStructure(): PageStructure | null {
    return this.pageStructure;
  }

  // ── 회의록 DB 탐색 ────────────────────────────────────────────────

  findMeetingNotesDb(): MeetingDbInfo | null {
    return findMeetingNotesDb(this.semanticMap, this.pageStructure);
  }

  // ── 명령 실행 ────────────────────────────────────────────────────

  /**
   * ParsedCommand → ResolvedCommand (LLM 없음) → 실행 (Notion API)
   * - Phase C 미완료 + 항목 기반 명령 → 큐에 보관 후 "대기 중" 결과 즉시 반환
   * - Phase C 완료 후 자동으로 재실행하여 onResult 콜백으로 최종 결과 전달
   */
  async executeCommand(
    cmd:           ParsedCommand,
    meetingPageId: string,
    commandId?:    string,
  ): Promise<SessionExecutionResult> {
    if (!this.semanticMap) {
      return {
        ok:          false,
        commandType: cmd.commandType,
        summary:     'KnowledgeSession 초기화 미완료 (Phase B 대기)',
        error:       'semantic map not ready',
      };
    }

    // Phase C 미완료 + 항목이 필요한 명령 → 큐에 보관
    if (!this.phaseCComplete && commandNeedsItems(cmd.commandType)) {
      console.log(`[knowledge-session] 명령 대기 (Phase C 로딩 중): ${cmd.commandType} (id=${commandId ?? '-'})`);
      if (commandId) {
        this.pendingCommands.push({ commandId, cmd, meetingPageId, timestamp: Date.now() });
      }
      return {
        ok:          true,
        commandType: cmd.commandType,
        summary:     '데이터 로딩 중... 완료 후 자동 실행됩니다.',
      };
    }

    if (!this.resolver) {
      return {
        ok:          false,
        commandType: cmd.commandType,
        summary:     'KnowledgeSession 초기화 미완료 (resolver 없음)',
        error:       'resolver not ready',
      };
    }

    // query_sub_db + summary → 최근 회의록 fetch & 요약 (resolver 우회)
    if (cmd.commandType === 'query_sub_db' && cmd.displayFormat === 'summary') {
      return this._executeMeetingSummary(meetingPageId);
    }

    const resolved = this.resolver.resolve(cmd);
    if (resolved.warnings.length > 0) {
      console.log(`[knowledge-session] resolve warnings:`, resolved.warnings);
    }

    return this._executeResolved(resolved, meetingPageId);
  }

  // ── 대기 큐 drain (Phase C 완료 시 호출) ─────────────────────────

  private _drainPendingQueue(): void {
    const pending = this.pendingCommands.splice(0);
    console.log(`[knowledge-session] 대기 명령 ${pending.length}건 재실행`);

    for (const p of pending) {
      if (Date.now() - p.timestamp > PENDING_TTL_MS) {
        console.warn(`[knowledge-session] 대기 명령 만료 스킵: ${p.cmd.commandType} (id=${p.commandId})`);
        this.onResult?.({
          type:        'command_result',
          commandId:   p.commandId,
          ok:          false,
          commandType: p.cmd.commandType,
          summary:     '명령 대기 시간 초과 (15초)',
          error:       'timeout',
        });
        continue;
      }

      this.executeCommand(p.cmd, p.meetingPageId, p.commandId)
        .then((result) => {
          this.onResult?.({
            type:        'command_result',
            commandId:   p.commandId,
            ok:          result.ok,
            commandType: result.commandType,
            summary:     result.summary,
            ...(result.detail ? { detail: result.detail } : {}),
            ...(result.error  ? { error:  result.error  } : {}),
          });
        })
        .catch((err) => {
          this.onResult?.({
            type:        'command_result',
            commandId:   p.commandId,
            ok:          false,
            commandType: p.cmd.commandType,
            summary:     '재실행 실패',
            error:       String(err),
          });
        });
    }
  }

  // ── ResolvedCommand 실행 ─────────────────────────────────────────

  private async _executeResolved(
    cmd:           ResolvedCommand,
    meetingPageId: string,
  ): Promise<SessionExecutionResult> {
    try {
      switch (cmd.commandType) {
        case 'query_and_display': return await this._queryAndDisplay(cmd, meetingPageId);
        case 'move_items':        return await this._moveItems(cmd, meetingPageId);
        case 'create_items':      return await this._createItems(cmd, meetingPageId);
        case 'update_properties': return await this._updateProperties(cmd, meetingPageId);
        case 'summarize':         return await this._summarize(cmd, meetingPageId);
        case 'navigate':          return this._navigate(cmd);
        case 'fetch_page':        return await this._fetchPage(cmd, meetingPageId);
        case 'query_sub_db':      return await this._querySubDb(cmd, meetingPageId);
        default:
          return {
            ok:          false,
            commandType: cmd.commandType,
            summary:     `알 수 없는 명령: ${cmd.commandType}`,
            error:       'unknown commandType',
          };
      }
    } catch (err) {
      return {
        ok:          false,
        commandType: cmd.commandType,
        summary:     '실행 중 오류 발생',
        error:       String(err),
      };
    }
  }

  // ── 1. query_and_display ─────────────────────────────────────────

  private async _queryAndDisplay(
    cmd:           ResolvedCommand,
    meetingPageId: string,
  ): Promise<SessionExecutionResult> {
    const { targetItems, displayFormat, targetDb, filters } = cmd;
    const format = displayFormat ?? 'table';

    const filterDesc = filters.length > 0
      ? filters.map((f) => {
          if (f.dateRange) {
            const { from, to } = f.dateRange;
            if (from && to) return `${f.prop}: ${from}~${to}`;
            if (from)       return `${f.prop} ≥ ${from}`;
            if (to)         return `${f.prop} ≤ ${to}`;
          }
          if (f.semantic) return `${f.prop}(${f.semantic})`;
          if (f.op && ['after', 'before', 'on_or_after', 'on_or_before'].includes(f.op)) {
            return `${f.prop} ${f.op} ${f.value ?? ''}`;
          }
          return `${f.prop}=${f.value ?? ''}`;
        }).join(', ')
      : '전체';

    const heading  = `### [${nowKR()}] 조회: ${targetDb?.name ?? 'DB'} (${filterDesc})`;
    const countStr = `_총 ${targetItems.length}개 항목_`;
    const body     = formatItemsMarkdown(targetItems, format);
    const markdown = [heading, countStr, '', body].join('\n');

    await appendToLiveSection(meetingPageId, markdown);

    // 마지막 표시된 쿼리 추적 (업데이트 시 테이블 교체용)
    if (targetDb) {
      this.lastDisplayedQuery = {
        meetingPageId,
        markdown,
        dbName:    targetDb.name,
        filters,
        format,
        timestamp: Date.now(),
      };
    }

    const result: SessionExecutionResult = {
      ok:          true,
      commandType: 'query_and_display',
      summary:     `${targetDb?.name ?? 'DB'}에서 ${targetItems.length}개 항목 조회 후 회의록에 삽입`,
    };
    result.markdown = markdown;
    return result;
  }

  // ── 2. move_items ────────────────────────────────────────────────

  private async _moveItems(cmd: ResolvedCommand, meetingPageId: string): Promise<SessionExecutionResult> {
    const { targetItems, targetRelation, resetStatus, targetDb } = cmd;

    if (!targetRelation) {
      return {
        ok:          false,
        commandType: 'move_items',
        summary:     'targetRelation이 없음',
        error:       'targetRelation required',
      };
    }

    if (targetItems.length === 0) {
      return {
        ok:          true,
        commandType: 'move_items',
        summary:     '조건에 맞는 항목이 없음 (0개)',
      };
    }

    const dbName = targetDb?.name ?? (targetItems[0]?.dbName ?? '');
    const dbInfo = this.semanticMap?.databases[dbName];

    // lifecycle 속성명 찾기 (status/select role)
    const statusEntry = Object.entries(dbInfo?.properties ?? {})
      .find(([, p]) => p.role === 'lifecycle');
    const statusPropName = statusEntry?.[0];
    const statusPropType = statusEntry?.[1].type ?? 'status';

    let successCount = 0;
    const errors: string[] = [];

    for (const item of targetItems) {
      try {
        const restProps: Record<string, unknown> = {
          [targetRelation.prop]: { relation: [{ id: targetRelation.pageId }] },
        };
        if (resetStatus && statusPropName) {
          restProps[statusPropName] = buildPropPayload(statusPropType, resetStatus);
        }

        await notionFetch(`/pages/${item.pageId}`, {
          method: 'PATCH',
          body:   JSON.stringify({ properties: restProps }),
        });

        // ItemIndex 즉시 동기화
        item.properties[targetRelation.prop] = targetRelation.title;
        if (resetStatus && statusPropName) {
          item.properties[statusPropName] = resetStatus;
        }

        successCount++;
      } catch (err) {
        errors.push(`${item.title}: ${String(err)}`);
      }
    }

    const summary = `${targetItems.length}개 항목 → "${targetRelation.title}"으로 이동 (성공: ${successCount}개)`;

    const lines = [
      `### [${nowKR()}] ➡️ 이동: ${successCount}건`,
      ...targetItems.map((i) => `- ${i.title} → ${targetRelation.title}`),
    ];
    await appendToLiveSection(meetingPageId, lines.join('\n'));

    const result: SessionExecutionResult = {
      ok:          errors.length === 0,
      commandType: 'move_items',
      summary,
    };
    if (errors.length > 0) result.error = errors.join('\n');
    return result;
  }

  // ── 3. create_items ──────────────────────────────────────────────

  private async _createItems(cmd: ResolvedCommand, meetingPageId: string): Promise<SessionExecutionResult> {
    const { items, targetDb, defaultProperties } = cmd;

    if (!items?.length) {
      return {
        ok:          false,
        commandType: 'create_items',
        summary:     '생성할 항목 목록이 없음',
        error:       'items array is empty',
      };
    }
    if (!targetDb) {
      return {
        ok:          false,
        commandType: 'create_items',
        summary:     'targetDb가 없음',
        error:       'targetDb required',
      };
    }

    const databaseId = this.dbIdMap.get(targetDb.name) ?? targetDb.dataSourceId;
    const dbInfo     = this.semanticMap?.databases[targetDb.name];

    // title 속성명
    const titlePropName = Object.entries(dbInfo?.properties ?? {})
      .find(([, p]) => p.role === 'title')?.[0] ?? '이름';

    // lifecycle 속성 기본값: notStarted[0]
    const statusEntry    = Object.entries(dbInfo?.properties ?? {})
      .find(([, p]) => p.role === 'lifecycle');
    const statusPropName = statusEntry?.[0];
    const statusPropType = statusEntry?.[1].type ?? 'status';
    const defaultStatus  = dbInfo?.statusFlow?.notStarted?.[0];

    // base REST props
    const baseProps: Record<string, unknown> = {};
    if (defaultStatus && statusPropName) {
      baseProps[statusPropName] = buildPropPayload(statusPropType, defaultStatus);
    }
    if (defaultProperties) {
      for (const [prop, value] of Object.entries(defaultProperties)) {
        const propType = dbInfo?.properties[prop]?.type ?? 'rich_text';
        baseProps[prop] = buildPropPayload(propType, value);
      }
    }

    let successCount = 0;
    const errors: string[] = [];

    for (const itemTitle of items) {
      try {
        await notionFetch<{ id: string }>('/pages', {
          method: 'POST',
          body:   JSON.stringify({
            parent:     { type: 'database_id', database_id: databaseId },
            properties: {
              ...baseProps,
              [titlePropName]: { title: [{ text: { content: itemTitle } }] },
            },
          }),
        });
        successCount++;
      } catch (err) {
        errors.push(`${itemTitle}: ${String(err)}`);
      }
    }

    const summary = `${targetDb.name}에 ${successCount}개 항목 생성`;

    const lines = [
      `### [${nowKR()}] ➕ 생성: ${successCount}건`,
      ...(items ?? []).map((title) => `- ${title}`),
    ];
    await appendToLiveSection(meetingPageId, lines.join('\n'));

    const result: SessionExecutionResult = {
      ok:          errors.length === 0,
      commandType: 'create_items',
      summary,
    };
    if (errors.length > 0) result.error = errors.join('\n');
    return result;
  }

  // ── 4. update_properties ─────────────────────────────────────────

  private async _updateProperties(cmd: ResolvedCommand, meetingPageId: string): Promise<SessionExecutionResult> {
    const { targetItems, updates, targetDb } = cmd;

    if (!updates?.length) {
      return {
        ok:          false,
        commandType: 'update_properties',
        summary:     '업데이트할 속성 정보가 없음',
        error:       'updates is empty',
      };
    }

    if (targetItems.length === 0) {
      const filterDesc = cmd.filters.map((f) => `${f.prop}=${f.value ?? f.semantic ?? ''}`).join(', ');
      return {
        ok:          false,
        commandType: 'update_properties',
        summary:     `대상 항목을 찾을 수 없음 (DB: ${targetDb?.name ?? '-'}, 필터: ${filterDesc})`,
        error:       'no matching items',
      };
    }

    console.log(
      `[executor] update_properties: ${targetItems.length}개 대상, ` +
      `items=[${targetItems.map((i) => `${i.title}(${i.pageId.slice(0, 8)})`).join(', ')}], ` +
      `updates=[${updates.map((u) => `${u.prop}=${u.value}`).join(', ')}]`,
    );

    const dbName = targetDb?.name ?? (targetItems[0]?.dbName ?? '');
    const dbInfo = this.semanticMap?.databases[dbName];

    let successCount = 0;
    const errors: string[] = [];

    for (const item of targetItems) {
      try {
        const restProps: Record<string, unknown> = {};
        for (const upd of updates) {
          // SemanticMap → PageStructure fallback (SemanticMap properties가 비어있을 수 있음)
          const propType =
            dbInfo?.properties[upd.prop]?.type
            ?? this.pageStructure?.databases.find((d) => d.name === dbName)
                ?.properties.find((p) => p.name === upd.prop)?.type
            ?? 'rich_text';
          console.log(`[executor] prop="${upd.prop}" type="${propType}" value="${upd.value}"`);
          restProps[upd.prop] = buildPropPayload(propType, upd.value);
        }
        await notionFetch(`/pages/${item.pageId}`, {
          method: 'PATCH',
          body:   JSON.stringify({ properties: restProps }),
        });
        // ItemIndex 즉시 동기화
        for (const upd of updates) item.properties[upd.prop] = upd.value;
        successCount++;
      } catch (err) {
        console.error(`[executor] update_properties 실패 - ${item.title}:`, String(err));
        errors.push(`${item.title}: ${String(err)}`);
      }
    }

    const summary = `${targetItems.length}개 항목 속성 변경 (성공: ${successCount}개)`;

    const changeDesc = (updates ?? []).map((u) => `${u.prop}: ${u.value}`).join(', ');

    // 변경 내역 노트 append
    // (Notion markdown update_content API는 이모지 정규화로 old_str 불일치 발생 → 교체 불안정)
    const line = `> ✏️ [${nowKR()}] ${targetItems.map((i) => i.title).join(', ')}: ${changeDesc}`;
    await appendToLiveSection(meetingPageId, line);

    const result: SessionExecutionResult = {
      ok:          errors.length === 0,
      commandType: 'update_properties',
      summary,
    };
    if (errors.length > 0) result.error = errors.join('\n');
    return result;
  }

  // ── 5. summarize ─────────────────────────────────────────────────

  private async _summarize(
    cmd:           ResolvedCommand,
    meetingPageId: string,
  ): Promise<SessionExecutionResult> {
    const { targetItems, groupBy, scope, targetDb } = cmd;
    const sprintValue = scope?.['sprint'];

    const lines: string[] = [
      `### [${nowKR()}] 📊 현황 요약${sprintValue ? ` (${sprintValue})` : ''}`,
      '',
    ];

    if (targetItems.length === 0) {
      lines.push('_(집계 결과 없음)_');
    } else {
      const dbName = targetDb?.name ?? '전체';
      lines.push(`### ${dbName}`, `전체 ${targetItems.length}개`);

      if (groupBy) {
        const counts = new Map<string, number>();
        for (const item of targetItems) {
          const val = item.properties[groupBy] ?? '미분류';
          counts.set(val, (counts.get(val) ?? 0) + 1);
        }
        for (const [k, v] of counts.entries()) {
          lines.push(`- ${k}: ${v}개`);
        }
      }

      // temporal 통계 추가
      const staleItems  = targetItems.filter((i) => i.temporal?.isStale);
      const recentItems = targetItems.filter((i) => i.temporal?.isRecent);
      if (staleItems.length > 0) {
        lines.push('', `⚠️ **주의**: ${staleItems.length}건이 정체 중`);
        for (const item of staleItems.slice(0, 3)) {
          const status = item.properties['상태'] ?? '';
          lines.push(`- ${item.title} (${item.temporal!.ageInDays}일째 ${status})`);
        }
        if (staleItems.length > 3) lines.push(`- _외 ${staleItems.length - 3}건_`);
      }
      if (recentItems.length > 0) {
        lines.push(``, `🆕 최근 3일 내 추가: ${recentItems.length}건`);
      }
    }

    const markdown = lines.join('\n');
    await appendToLiveSection(meetingPageId, markdown);

    const result: SessionExecutionResult = {
      ok:          true,
      commandType: 'summarize',
      summary:     `현황 요약 완료 — 회의록에 삽입`,
    };
    result.markdown = markdown;
    return result;
  }

  // ── 6. navigate ──────────────────────────────────────────────────

  private _navigate(cmd: ResolvedCommand): SessionExecutionResult {
    const query = cmd.targetQuery ?? '';
    const result: SessionExecutionResult = {
      ok:          true,
      commandType: 'navigate',
      summary:     `"${query}" 검색`,
    };
    if (query) result.detail = query;
    return result;
  }

  // ── 7. fetch_page ─────────────────────────────────────────────────

  private async _fetchPage(
    cmd:           ResolvedCommand,
    meetingPageId: string,
  ): Promise<SessionExecutionResult> {
    const { targetPageId, targetPageTitle } = cmd;

    if (!targetPageId) {
      return {
        ok:          false,
        commandType: 'fetch_page',
        summary:     '대상 페이지를 찾을 수 없음',
        error:       'targetPageId not resolved',
      };
    }

    // 페이지 블록 조회
    type RawBlock = { type: string; [key: string]: unknown };
    type RichItem = { plain_text?: string };
    const res = await notionFetch<{ results: RawBlock[] }>(
      `/blocks/${targetPageId}/children?page_size=100`,
    );
    const blocks = res.results ?? [];

    // 텍스트 블록 → 마크다운 변환
    const TEXT_TYPES = new Set([
      'paragraph', 'heading_1', 'heading_2', 'heading_3',
      'callout', 'quote', 'bulleted_list_item', 'numbered_list_item',
    ]);
    const lines: string[] = [];
    for (const block of blocks) {
      if (!TEXT_TYPES.has(block.type)) continue;
      const content = block[block.type] as { rich_text?: RichItem[] } | undefined;
      const text    = content?.rich_text?.map((r) => r.plain_text ?? '').join('') ?? '';
      if (!text) continue;

      if      (block.type === 'heading_1')            lines.push(`## ${text}`);
      else if (block.type === 'heading_2')            lines.push(`### ${text}`);
      else if (block.type === 'heading_3')            lines.push(`#### ${text}`);
      else if (block.type === 'bulleted_list_item')   lines.push(`- ${text}`);
      else if (block.type === 'numbered_list_item')   lines.push(`1. ${text}`);
      else                                            lines.push(text);
    }

    const pageContent = lines.join('\n') || '_(내용 없음)_';
    const title       = targetPageTitle ?? targetPageId;
    const heading     = `### [${nowKR()}] 📄 페이지: ${title}`;
    const markdown    = [heading, '', pageContent].join('\n');

    await appendToLiveSection(meetingPageId, markdown);

    const result: SessionExecutionResult = {
      ok:          true,
      commandType: 'fetch_page',
      summary:     `"${title}" 페이지 내용 삽입`,
    };
    result.markdown = markdown;
    return result;
  }

  // ── 8. query_sub_db ───────────────────────────────────────────────

  private async _querySubDb(
    cmd:           ResolvedCommand,
    meetingPageId: string,
  ): Promise<SessionExecutionResult> {
    // 하위 페이지 DB 조회는 query_and_display와 동일 — targetDb가 sub-page DB로 해결됨
    if (!cmd.targetDb) {
      return {
        ok:          false,
        commandType: 'query_sub_db',
        summary:     '대상 DB를 찾을 수 없음',
        error:       'targetDb not resolved (sub-page DB not found)',
      };
    }
    // commandType만 원복해서 _queryAndDisplay 재사용
    const result = await this._queryAndDisplay(cmd, meetingPageId);
    return { ...result, commandType: 'query_sub_db' };
  }

  // ── 9. 최근 회의록 요약 ────────────────────────────────────────────

  private async _executeMeetingSummary(meetingPageId: string): Promise<SessionExecutionResult> {
    if (!this.itemIndex) {
      return { ok: false, commandType: 'query_sub_db', summary: '아이템 인덱스 없음', error: 'no index' };
    }

    // 회의록 전체 항목 조회 (현재 세션 회의록 제외 — 방금 생성된 빈 페이지)
    const items = this.itemIndex.getByFilter('회의록', [])
      .filter(item => item.pageId !== meetingPageId);
    if (items.length === 0) {
      return { ok: false, commandType: 'query_sub_db', summary: '회의록 항목 없음', error: 'no items' };
    }

    // 날짜 속성 내림차순 정렬 → 가장 최근 1건
    const DATE_PROPS = ['날짜', '일자', '회의일', '일시', '시작일', 'Date'];
    const sorted = [...items].sort((a, b) => {
      for (const p of DATE_PROPS) {
        const da = String(a.properties[p] ?? '');
        const db = String(b.properties[p] ?? '');
        if (da || db) return db.localeCompare(da);
      }
      return 0;
    });
    const target = sorted[0];
    if (!target) return { ok: false, commandType: 'query_sub_db', summary: '회의록 항목 없음', error: 'no items' };

    console.log(`[knowledge-session] 회의록 요약 대상: "${target.title}" (${target.pageId.slice(0, 8)})`);

    // 페이지 블록 텍스트 추출
    let pageText = '';
    try {
      const res = await notionFetch(`/blocks/${target.pageId}/children?page_size=100`) as { results: unknown[] };
      const textTypes = new Set(['paragraph','heading_1','heading_2','heading_3','bulleted_list_item','numbered_list_item','quote','callout']);
      const lines: string[] = [];
      for (const block of (res.results ?? [])) {
        const b    = block as Record<string, unknown>;
        const type = b['type'] as string | undefined;
        if (!type || !textTypes.has(type)) continue;
        const content  = b[type] as Record<string, unknown> | undefined;
        const richText = (content?.['rich_text'] as Array<Record<string, unknown>> | undefined) ?? [];
        const text     = richText.map((rt) => String((rt['plain_text'] as string | undefined) ?? '')).join('');
        if (text.trim()) lines.push(type.startsWith('heading') ? `### ${text}` : text);
      }
      pageText = lines.join('\n');
    } catch (err) {
      return { ok: false, commandType: 'query_sub_db', summary: '페이지 내용 조회 실패', error: String(err) };
    }

    if (!pageText.trim()) {
      return { ok: true, commandType: 'query_sub_db', summary: `${target.title} — 내용 없음` };
    }

    // Haiku 요약
    const client = new Anthropic({ apiKey: process.env['ANTHROPIC_API_KEY']! });
    const haiku   = await client.messages.create({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 512,
      messages: [{
        role:    'user',
        content: `다음 회의록을 3~5줄로 간결하게 요약해줘. 핵심 결정사항과 다음 액션 위주로.\n\n제목: ${target.title}\n\n${pageText.slice(0, 3_000)}`,
      }],
    });
    const summaryText = haiku.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text).join('');

    // 회의록 페이지에 요약 append
    const markdown = `\n**[지난 회의 요약] ${target.title}**\n${summaryText}\n`;
    try {
      await appendToLiveSection(meetingPageId, markdown);
    } catch (err) {
      console.warn('[knowledge-session] 요약 append 실패:', String(err));
    }

    return {
      ok:          true,
      commandType: 'query_sub_db',
      summary:     `[${target.title}] 요약 완료`,
      detail:      summaryText,
      markdown,
    };
  }

}
