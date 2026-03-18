import { parsePageStructure, type PageStructure } from './schema-parser.js';
import { generateSemanticMap, buildFallbackSemanticMap, type SemanticMap } from '../ai/semantic-mapper.js';
import { getCachedSemanticMap, cacheSemanticMap, invalidateSemanticMap } from './semantic-cache.js';
import { saveSemanticMapToNotion, hashStructure } from './semantic-page.js';
import { waitForPrefetch } from './prefetch-registry.js';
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

  // table: title column + up to 3 non-null property columns
  const sample   = items[0];
  const propCols = sample
    ? Object.keys(sample.properties)
        .filter((k) => sample.properties[k] !== null)
        .slice(0, 3)
    : [];
  const cols   = ['제목', ...propCols];
  const header = '| ' + cols.join(' | ') + ' |';
  const sep    = '| ' + cols.map(() => '---').join(' | ') + ' |';
  const rows   = items.map((item) => {
    const cells = [
      item.title,
      ...propCols.map((p) => item.properties[p] ?? ''),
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

export class KnowledgeSession {
  private semanticMap:     SemanticMap | null     = null;
  private pageStructure:   PageStructure | null   = null;
  private itemIndex:       ItemIndex | null        = null;
  private resolver:        CommandResolver | null  = null;
  private teamMembers:     TeamMember[]            = [];
  /** dbName → actual Notion database UUID (for page creation) */
  private dbIdMap:         Map<string, string>     = new Map();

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
    const ps = await parsePageStructure(parentPageId);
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
      saveSemanticMapToNotion(parentPageId, generated, ps).catch((err) =>
        console.warn('[knowledge-session] Notion 맵 저장 실패 (non-critical):', String(err)),
      );
      map = generated;
    }

    const fromCache = cached !== null && map === cached;
    // map은 위 분기에서 반드시 할당됨 (null 불가)
    const resolvedMap = map!;

    this.semanticMap  = resolvedMap;
    buffer.setSemanticMap(resolvedMap); // resolves knowledgeReadyPromise with null
    console.log(
      `[knowledge-session] Phase B 완료 (${fromCache ? '캐시' : 'Haiku'}): ` +
      `DB ${Object.keys(resolvedMap.databases).length}개, ` +
      `어휘 ${Object.keys(resolvedMap.vocabulary).length}개, ` +
      `팀원 ${Object.keys(resolvedMap.members).length}명`,
    );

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
        this._drainPendingQueue();
      })(),

      fetchWorkspaceUsers().catch(() => [] as TeamMember[]),
    ]);

    this.teamMembers = members;

    // ── CommandResolver ─────────────────────────────────────────────
    this.resolver = new CommandResolver(map, this.itemIndex!, this.teamMembers, this.pageStructure ?? undefined);
    console.log(`[knowledge-session] 초기화 완료 — resolver ready`);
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

    const dbName = targetDb?.name ?? (targetItems[0]?.dbName ?? '');
    const dbInfo = this.semanticMap?.databases[dbName];

    let successCount = 0;
    const errors: string[] = [];

    for (const item of targetItems) {
      try {
        const restProps: Record<string, unknown> = {};
        for (const upd of updates) {
          const propType     = dbInfo?.properties[upd.prop]?.type ?? 'rich_text';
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
        errors.push(`${item.title}: ${String(err)}`);
      }
    }

    const summary = `${targetItems.length}개 항목 속성 변경 (성공: ${successCount}개)`;

    const changeDesc = (updates ?? []).map((u) => `${u.prop}: ${u.value}`).join(', ');
    const lines = [
      `### [${nowKR()}] ✏️ 업데이트`,
      ...targetItems.map((i) => `- ${i.title}: ${changeDesc}`),
    ];
    await appendToLiveSection(meetingPageId, lines.join('\n'));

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

}
