/**
 * 데모용 텍스트 명령 실행 엔드포인트 (기존 코드 영향 없음)
 *
 * POST /api/commands/init     — KnowledgeSession 초기화
 * POST /api/commands/execute  — 텍스트 → parse → resolve → Notion API 직접 실행
 * GET  /api/commands/status   — 활성 세션 확인
 *
 * 회의록 페이지 append 없이 DB 속성 변경/항목 생성만 수행합니다.
 */

import { Hono } from 'hono';
import Anthropic from '@anthropic-ai/sdk';
import { KnowledgeSession } from '../services/notion/knowledge-session.js';
import { TranscriptBuffer } from '../services/transcription/buffer.js';
import { parseCommand } from '../services/ai/command-parser.js';
import { notionFetch } from '../services/notion/client.js';
import type { ResolvedCommand } from '../services/ai/command-resolver.js';
import type { IndexedItem } from '../services/notion/item-index.js';
import type { SemanticMap } from '../services/ai/semantic-mapper.js';
import type { ParsedCommand } from '@notion-ai/shared';

const commands = new Hono();

// ── 지난 회의 요약 헬퍼 ──────────────────────────────────────────────

/** Notion 블록 배열에서 플레인 텍스트 추출 */
function extractBlockText(blocks: unknown[]): string {
  const lines: string[] = [];
  const headingTypes = new Set(['heading_1', 'heading_2', 'heading_3']);
  const textTypes    = new Set([
    'paragraph', 'heading_1', 'heading_2', 'heading_3',
    'bulleted_list_item', 'numbered_list_item', 'quote', 'callout', 'toggle',
  ]);

  for (const block of blocks) {
    const b    = block as Record<string, unknown>;
    const type = b['type'] as string | undefined;
    if (!type || !textTypes.has(type)) continue;

    const content  = b[type] as Record<string, unknown> | undefined;
    const richText = (content?.['rich_text'] as Array<Record<string, unknown>> | undefined) ?? [];
    const text     = richText
      .map((rt) => (rt['plain_text'] as string | undefined) ?? '')
      .join('');
    if (!text.trim()) continue;

    lines.push(headingTypes.has(type) ? `### ${text}` : text);
  }
  return lines.join('\n');
}

/** Haiku로 회의록 본문을 3~5줄 요약 */
async function summarizeWithHaiku(title: string, content: string): Promise<string> {
  const client = new Anthropic({ apiKey: process.env['ANTHROPIC_API_KEY']! });
  const res    = await client.messages.create({
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 512,
    messages: [{
      role:    'user',
      content: `다음 회의록을 3~5줄로 간결하게 요약해줘. 핵심 결정사항과 다음 액션 위주로.\n\n제목: ${title}\n\n${content.slice(0, 3_000)}`,
    }],
  });
  return res.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/** query_sub_db + displayFormat="summary" → 최근 회의록 fetch & 요약 */
async function executeLastMeetingSummary(
  session: KnowledgeSession,
): Promise<{ ok: boolean; summary: string; detail?: string; error?: string }> {
  const index = session.getItemIndex();
  if (!index) return { ok: false, summary: '아이템 인덱스 없음', error: 'no index' };

  // 회의록 DB 항목 (필터 없음 = 전체)
  const items = index.getByFilter('회의록', []);
  if (items.length === 0) return { ok: false, summary: '회의록 항목 없음', error: 'no items' };

  // 날짜 속성 내림차순 정렬 (없으면 인덱스 마지막 = 가장 최근 추가)
  const DATE_PROPS = ['날짜', '일자', '회의일', '일시', '시작일', 'Date'];
  const sorted = [...items].sort((a, b) => {
    for (const p of DATE_PROPS) {
      const da = a.properties[p] ?? '';
      const db = b.properties[p] ?? '';
      if (da || db) return String(db).localeCompare(String(da));
    }
    return 0;
  });
  const target = sorted[0];
  if (!target) return { ok: false, summary: '회의록 항목 없음', error: 'no items after sort' };
  console.log(`[commands] 회의록 요약 대상: "${target.title}" (${target.pageId.slice(0, 8)})`);

  // 페이지 블록 fetch
  let pageText = '';
  try {
    const res = await notionFetch(`/blocks/${target.pageId}/children?page_size=100`) as { results: unknown[] };
    pageText = extractBlockText(res.results ?? []);
  } catch (err) {
    return { ok: false, summary: '페이지 내용 조회 실패', error: String(err) };
  }

  if (!pageText.trim()) {
    return { ok: true, summary: `${target.title} — 내용 없음`, detail: '(빈 페이지)' };
  }

  const summary = await summarizeWithHaiku(target.title, pageText);
  return {
    ok:      true,
    summary: `[${target.title}] 요약 완료`,
    detail:  summary,
  };
}

// ── Notion 속성 페이로드 빌더 (knowledge-session 내부와 동일) ────────

function buildPropPayload(propType: string, value: string): Record<string, unknown> {
  switch (propType) {
    case 'status':       return { status:       { name: value } };
    case 'select':       return { select:       { name: value } };
    case 'multi_select': return { multi_select: [{ name: value }] };
    case 'relation':     return { relation:     [{ id: value }] };
    case 'people':       return { people:       [{ object: 'user', id: value }] };
    case 'date':         return { date:         { start: value } };
    case 'title':        return { title:        [{ text: { content: value } }] };
    default:             return { rich_text:    [{ text: { content: value } }] };
  }
}

// ── 경량 실행기: resolve 결과 → Notion API 직접 호출 ─────────────

/** PageStructure에서 속성 타입을 조회 (SemanticMap에 없을 때 fallback) */
function getPropTypeFromStructure(
  ps: import('../services/notion/schema-parser.js').PageStructure | null,
  dbName: string,
  propName: string,
): string | undefined {
  if (!ps) return undefined;
  const db = ps.databases.find((d) => d.name === dbName);
  if (!db) return undefined;
  const prop = db.properties.find((p) => p.name === propName);
  return prop?.type;
}

async function executeDirect(
  resolved: ResolvedCommand,
  semanticMap: SemanticMap,
  dbIdMap: Map<string, string>,
  pageStructure: import('../services/notion/schema-parser.js').PageStructure | null,
): Promise<{ ok: boolean; summary: string; detail?: string; error?: string }> {
  const { commandType, targetItems, updates, targetDb, items, defaultProperties } = resolved;

  // ── update_properties ──────────────────────────────────────────
  if (commandType === 'update_properties') {
    if (!updates?.length) return { ok: false, summary: '업데이트할 속성 없음', error: 'no updates' };
    if (targetItems.length === 0) {
      const filterDesc = resolved.filters.map((f) => `${f.prop}=${f.value ?? f.semantic ?? ''}`).join(', ');
      return { ok: false, summary: `대상 항목 없음 (${targetDb?.name ?? '-'}, ${filterDesc})`, error: 'no items' };
    }

    const dbName = targetDb?.name ?? targetItems[0]?.dbName ?? '';
    const dbInfo = semanticMap.databases[dbName];
    let successCount = 0;
    const errors: string[] = [];

    for (const item of targetItems) {
      try {
        const restProps: Record<string, unknown> = {};
        for (const upd of updates) {
          const propInfo = dbInfo?.properties[upd.prop];
          const propType = propInfo?.type
            ?? getPropTypeFromStructure(pageStructure, dbName, upd.prop)
            ?? 'rich_text';
          console.log(`[commands] buildPropPayload: prop="${upd.prop}" type="${propType}" value="${upd.value}"`);
          restProps[upd.prop] = buildPropPayload(propType, upd.value);
        }
        console.log(`[commands] PATCH /pages/${item.pageId}: ${JSON.stringify(restProps)}`);
        await notionFetch(`/pages/${item.pageId}`, {
          method: 'PATCH',
          body:   JSON.stringify({ properties: restProps }),
        });
        for (const upd of updates) item.properties[upd.prop] = upd.value;
        successCount++;
      } catch (err) {
        errors.push(`${item.title}: ${String(err)}`);
      }
    }

    const changeDesc = updates.map((u) => `${u.prop}: ${u.value}`).join(', ');
    const res: { ok: boolean; summary: string; detail?: string; error?: string } = {
      ok:      errors.length === 0,
      summary: `${targetItems.map((i) => i.title).join(', ')}: ${changeDesc} (${successCount}/${targetItems.length} 성공)`,
    };
    if (errors.length > 0) res.error = errors.join('\n');
    return res;
  }

  // ── create_items ───────────────────────────────────────────────
  if (commandType === 'create_items') {
    if (!items?.length) return { ok: false, summary: '생성할 항목 없음', error: 'no items' };
    if (!targetDb) return { ok: false, summary: 'targetDb 없음', error: 'no db' };

    const databaseId = dbIdMap.get(targetDb.name) ?? targetDb.dataSourceId;
    const dbInfo     = semanticMap.databases[targetDb.name];
    // SemanticMap에서 title 속성 찾기 → 없으면 PageStructure에서 fallback
    const titlePropName = Object.entries(dbInfo?.properties ?? {})
      .find(([, p]) => p.role === 'title')?.[0]
      ?? pageStructure?.databases.find((d) => d.name === targetDb.name)
          ?.properties.find((p) => p.type === 'title')?.name
      ?? '이름';
    const statusEntry = Object.entries(dbInfo?.properties ?? {})
      .find(([, p]) => p.role === 'lifecycle');
    const statusPropName = statusEntry?.[0];
    const statusPropType = statusEntry?.[1]?.type ?? 'status';
    const defaultStatus  = dbInfo?.statusFlow?.notStarted?.[0];

    const baseProps: Record<string, unknown> = {};
    if (defaultStatus && statusPropName) {
      baseProps[statusPropName] = buildPropPayload(statusPropType, defaultStatus);
    }
    if (defaultProperties) {
      for (const [prop, value] of Object.entries(defaultProperties)) {
        const propType = dbInfo?.properties[prop]?.type
          ?? getPropTypeFromStructure(pageStructure, targetDb.name, prop)
          ?? 'rich_text';
        baseProps[prop] = buildPropPayload(propType, value);
      }
    }

    let successCount = 0;
    const errors: string[] = [];
    const created: string[] = [];

    for (const itemName of items) {
      try {
        const props = {
          ...baseProps,
          [titlePropName]: { title: [{ text: { content: itemName } }] },
        };
        await notionFetch('/pages', {
          method: 'POST',
          body:   JSON.stringify({ parent: { database_id: databaseId }, properties: props }),
        });
        created.push(itemName);
        successCount++;
      } catch (err) {
        errors.push(`${itemName}: ${String(err)}`);
      }
    }

    const res: { ok: boolean; summary: string; detail?: string; error?: string } = {
      ok:      errors.length === 0,
      summary: `${targetDb.name}에 ${successCount}개 항목 생성: ${created.join(', ')}`,
    };
    if (errors.length > 0) res.error = errors.join('\n');
    return res;
  }

  // ── query_and_display ──────────────────────────────────────────
  if (commandType === 'query_and_display' || commandType === 'query_sub_db') {
    const count = targetItems.length;
    const titles = targetItems.slice(0, 10).map((i) => i.title);
    return {
      ok:      true,
      summary: `${targetDb?.name ?? 'DB'}에서 ${count}개 항목 조회`,
      detail:  titles.join(', ') + (count > 10 ? ` 외 ${count - 10}개` : ''),
    };
  }

  // ── 기타 (navigate, summarize 등) ──────────────────────────────
  return {
    ok:      true,
    summary: `${commandType} 처리됨 (데모 모드: DB 조작만 지원)`,
  };
}

// ── 세션 싱글턴 ──────────────────────────────────────────────────

const sessions = new Map<string, {
  session:   KnowledgeSession;
  buffer:    TranscriptBuffer;
  ready:     Promise<void>;
  dbIdMap:   Map<string, string>;
}>();

function getOrCreateSession(parentPageId: string) {
  const existing = sessions.get(parentPageId);
  if (existing) return existing;

  const session = new KnowledgeSession();
  const buffer  = new TranscriptBuffer(() => {}, undefined, undefined);
  const dbIdMap = new Map<string, string>();

  const ready = session.initialize(parentPageId, buffer)
    .then(() => {
      // DB ID 맵 구축 (PageStructure에서)
      const ps = session.getPageStructure();
      if (ps) {
        for (const db of ps.databases) {
          dbIdMap.set(db.name, db.databaseId);
        }
      }
      console.log(`[commands] 세션 초기화 완료: ${parentPageId}`);
    })
    .catch((err) => {
      console.error(`[commands] 세션 초기화 실패:`, err);
      sessions.delete(parentPageId);
      throw err;
    });

  const entry = { session, buffer, ready, dbIdMap };
  sessions.set(parentPageId, entry);
  return entry;
}

// ── POST /api/commands/init ────────────────────────────────────────

commands.post('/init', async (c) => {
  const { parentPageId } = await c.req.json<{ parentPageId: string }>();
  if (!parentPageId) return c.json({ ok: false, error: 'parentPageId 필수' }, 400);

  const entry = getOrCreateSession(parentPageId);
  try {
    await entry.ready;
    return c.json({
      ok: true, status: 'ready',
      info: {
        databases:  Object.keys(entry.session.getSemanticMap()?.databases ?? {}),
        vocabulary: Object.keys(entry.session.getSemanticMap()?.vocabulary ?? {}).length,
        members:    entry.session.getTeamMembers().map((m) => m.name),
        itemCount:  entry.session.getItemIndex()?.stats(),
      },
    });
  } catch (err) {
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

// ── POST /api/commands/execute ─────────────────────────────────────

commands.post('/execute', async (c) => {
  const { text, parentPageId } = await c.req.json<{
    text:         string;
    parentPageId: string;
  }>();

  if (!text || !parentPageId) return c.json({ ok: false, error: 'text, parentPageId 필수' }, 400);

  const entry = getOrCreateSession(parentPageId);
  try { await entry.ready; } catch (err) {
    return c.json({ ok: false, error: `세션 초기화 실패: ${String(err)}` }, 500);
  }

  const session = entry.session;
  const map     = session.getSemanticMap()!;
  const ps      = session.getPageStructure()!;

  // ── Step 1: parseCommand (Haiku) ──────────────────────────────
  console.log(`\n[commands] ────────────────────────────────────────`);
  console.log(`[commands] 입력: "${text}"`);

  const parsed = await parseCommand({
    text,
    sqlSchemas:  ps.databases.map((d) => d.sqlDefinition).join('\n\n'),
    vocabulary:  map.vocabulary,
    memberNames: Object.keys(map.members),
  });

  console.log(
    `[commands] parsed: ${parsed.commandType} (conf=${parsed.confidence.toFixed(2)}) ` +
    `db=${parsed.targetDb ?? '-'} ` +
    `filters=${JSON.stringify(parsed.filterConditions ?? [])} ` +
    `updates=${JSON.stringify(parsed.updates ?? [])}`,
  );

  if (parsed.confidence < 0.5) {
    return c.json({ ok: false, error: `신뢰도 부족 (${parsed.confidence.toFixed(2)})`, parsed });
  }

  // ── Step 2: 지난 회의 요약 단축 경로 ──────────────────────────
  if (parsed.commandType === 'query_sub_db' && parsed.displayFormat === 'summary') {
    console.log(`[commands] → 지난 회의 요약 경로`);
    const result = await executeLastMeetingSummary(session);
    console.log(`[commands] result: ok=${result.ok} summary="${result.summary}"`);
    console.log(`[commands] ────────────────────────────────────────\n`);
    return c.json({
      ok: result.ok,
      result,
      parsed: { commandType: parsed.commandType, confidence: parsed.confidence, displayFormat: parsed.displayFormat },
      resolved: { commandType: 'query_sub_db', note: '회의록 요약 경로 (resolver 생략)' },
    });
  }

  // ── Step 3: resolve (CommandResolver) ─────────────────────────
  const resolved = session['resolver']!.resolve(parsed);
  if (resolved.warnings.length > 0) {
    console.log(`[commands] warnings:`, resolved.warnings);
  }

  // ── Step 4: execute (Notion API 직접) ─────────────────────────
  const result = await executeDirect(resolved, map, entry.dbIdMap, ps);

  console.log(`[commands] result: ok=${result.ok} summary="${result.summary}"`);
  console.log(`[commands] ────────────────────────────────────────\n`);

  return c.json({
    ok:     result.ok,
    result,
    parsed: {
      commandType:      parsed.commandType,
      confidence:       parsed.confidence,
      targetDb:         parsed.targetDb,
      filterConditions: parsed.filterConditions,
      updates:          parsed.updates,
      displayFormat:    parsed.displayFormat,
    },
    resolved: {
      commandType:  resolved.commandType,
      targetDb:     resolved.targetDb?.name,
      itemCount:    resolved.targetItems.length,
      items:        resolved.targetItems.map((i) => ({ title: i.title, pageId: i.pageId.slice(0, 8) })),
      updates:      resolved.updates,
      warnings:     resolved.warnings,
    },
  });
});

// ── GET /api/commands/debug/:parentPageId ───────────────────────────
// SemanticMap 디버그 (데모 기간 한정)

commands.get('/debug/:parentPageId', (c) => {
  const pid = c.req.param('parentPageId');
  const entry = sessions.get(pid);
  if (!entry) return c.json({ error: 'session not found' }, 404);
  const map = entry.session.getSemanticMap();
  return c.json({
    databases: Object.fromEntries(
      Object.entries(map?.databases ?? {}).map(([name, db]) => [
        name,
        { properties: db.properties, statusFlow: db.statusFlow, dataSourceId: db.dataSourceId },
      ]),
    ),
    vocabulary: map?.vocabulary,
    members: map?.members,
  });
});

// ── GET /api/commands/status ───────────────────────────────────────

commands.get('/status', (c) => {
  const list = Array.from(sessions.entries()).map(([id, entry]) => ({
    parentPageId: id,
    ready:        entry.session.isReady(),
    hasMap:       entry.session.hasSemanticMap(),
  }));
  return c.json({ ok: true, sessions: list });
});

export default commands;
