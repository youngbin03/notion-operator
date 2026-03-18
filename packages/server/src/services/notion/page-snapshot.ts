import { notionFetch } from './client.js';
import { extractSchemaFromDb, extractSchemaFromDataSource } from './setup.js';
import type { DbSchema } from '@notion-ai/shared';

// ── 스냅샷 타입 ───────────────────────────────────────────────────

export interface SnapshotItem {
  pageId: string;
  title:  string;
  status: string;
}

export interface SnapshotDb {
  name:          string;
  databaseId:    string;
  dataSourceId?: string;
  role:          'kanban' | 'action_items' | 'general';
  schema:        DbSchema;
  items:         SnapshotItem[];
}

export interface PageSnapshot {
  parentPageId: string;
  takenAt:      number;
  databases:    SnapshotDb[];
  subPages:     Array<{ pageId: string; title: string }>;
}

// ── 캐시 (parentPageId → snapshot) ──────────────────────────────

const CACHE_TTL_MS   = 10 * 60 * 1000; // 10분
const snapshotCache  = new Map<string, PageSnapshot>();

export function getCachedSnapshot(parentPageId: string): PageSnapshot | null {
  const snap = snapshotCache.get(parentPageId);
  if (!snap) return null;
  if (Date.now() - snap.takenAt > CACHE_TTL_MS) {
    snapshotCache.delete(parentPageId);
    return null;
  }
  return snap;
}

export function invalidateSnapshot(parentPageId: string): void {
  snapshotCache.delete(parentPageId);
}

/** 상태 변경 후 스냅샷 인메모리 동기화 */
export function updateSnapshotItemStatus(
  parentPageId: string,
  dbRole:       SnapshotDb['role'],
  pageId:       string,
  newStatus:    string,
): void {
  const snap = snapshotCache.get(parentPageId);
  const db   = snap?.databases.find((d) => d.role === dbRole);
  const item = db?.items.find((i) => i.pageId === pageId);
  if (item) item.status = newStatus;
}

/** 신규 항목 생성 후 스냅샷 인메모리 동기화 */
export function addSnapshotItem(
  parentPageId: string,
  dbRole:       SnapshotDb['role'],
  item:         SnapshotItem,
): void {
  const snap = snapshotCache.get(parentPageId);
  const db   = snap?.databases.find((d) => d.role === dbRole);
  if (db && !db.items.some((i) => i.pageId === item.pageId)) {
    db.items.push(item);
  }
}

// ── 내부 유틸 ────────────────────────────────────────────────────

function extractBlockTitle(block: Record<string, unknown>): string {
  const type  = block['type'] as string;
  const inner = (block as Record<string, unknown>)[type] as Record<string, unknown> | undefined;
  if (!inner) return '';
  if (typeof inner['title'] === 'string') return inner['title'];
  if (Array.isArray(inner['title'])) {
    return (inner['title'] as Array<{ plain_text?: string; text?: { content?: string } }>)
      .map((t) => t.plain_text ?? t.text?.content ?? '')
      .join('');
  }
  return '';
}

function inferRole(
  name:                  string,
  savedKanbanDbId?:      string,
  savedActionDbId?:      string,
  databaseId?:           string,
  dataSourceId?:         string,
): SnapshotDb['role'] {
  // 1순위: saved config에 명시된 ID
  if (savedKanbanDbId) {
    if (databaseId === savedKanbanDbId || dataSourceId === savedKanbanDbId) return 'kanban';
  }
  if (savedActionDbId) {
    if (databaseId === savedActionDbId || dataSourceId === savedActionDbId) return 'action_items';
  }
  // 2순위: 이름 기반 휴리스틱
  const n = name.toLowerCase().replace(/\s/g, '');
  if (n.includes('칸반') || n.includes('보드') || n.includes('board') || n.includes('kanban') || n.includes('sprint')) return 'kanban';
  if (n.includes('액션') || n.includes('action') || n.includes('할일') || n.includes('todo') || n.includes('task')) return 'action_items';
  return 'general';
}

function extractItemFromPage(
  page:   Record<string, unknown>,
  schema: DbSchema,
): SnapshotItem {
  const props     = (page as { properties?: Record<string, Record<string, unknown>> }).properties ?? {};

  // title
  const titleRaw = (props[schema.titleProp]?.['title'] as Array<{ plain_text?: string; text?: { content?: string } }> | undefined) ?? [];
  const title    = titleRaw.map((t) => t.plain_text ?? t.text?.content ?? '').join('');

  // status / select
  const statusField = schema.statusProp?.name ?? '상태';
  const statusType  = schema.statusProp?.valueType ?? 'select';
  const sProp       = props[statusField] as Record<string, { name?: string }> | undefined;
  const status      = statusType === 'status'
    ? (sProp?.['status']?.name ?? '')
    : (sProp?.['select']?.name ?? '');

  return { pageId: (page as { id: string }).id, title, status };
}

// ── 메인: 페이지 스냅샷 취득 ─────────────────────────────────────

export async function takePageSnapshot(
  parentPageId:     string,
  savedKanbanDbId?: string,
  savedActionDbId?: string,
): Promise<PageSnapshot> {
  const snapshot: PageSnapshot = {
    parentPageId,
    takenAt:   Date.now(),
    databases: [],
    subPages:  [],
  };

  // 1단계: 부모 페이지 하위 블록 목록
  let children: Array<Record<string, unknown>> = [];
  try {
    const res = await notionFetch<{ results: Array<Record<string, unknown>> }>(
      `/blocks/${parentPageId}/children?page_size=100`,
    );
    children = res.results ?? [];
  } catch (err) {
    console.warn(`[snapshot] 블록 조회 실패 (parentPageId=${parentPageId}):`, String(err));
    snapshotCache.set(parentPageId, snapshot);
    return snapshot;
  }

  // 서브페이지
  snapshot.subPages = children
    .filter((b) => b['type'] === 'child_page')
    .map((b)    => ({ pageId: b['id'] as string, title: extractBlockTitle(b) }));

  const dbBlocks = children.filter((b) => b['type'] === 'child_database');
  console.log(`[snapshot] child_database ${dbBlocks.length}개 발견 (parent=${parentPageId})`);

  // 2단계: 각 DB → 스키마 + 항목
  for (const block of dbBlocks) {
    const databaseId = block['id'] as string;
    const dbName     = extractBlockTitle(block);

    try {
      // database_id로 메타 조회 → data_source_id 획득
      const dbMeta       = await notionFetch<{ data_sources?: Array<{ id: string }> }>(`/databases/${databaseId}`);
      const dataSourceId = dbMeta.data_sources?.[0]?.id;

      // 스키마: data_source 우선, 폴백 database
      const schema = dataSourceId
        ? await extractSchemaFromDataSource(dataSourceId, databaseId)
        : await extractSchemaFromDb(databaseId);

      if (!schema) {
        console.warn(`[snapshot] 스키마 없음 → 스킵 (db=${databaseId})`);
        continue;
      }

      const role = inferRole(dbName, savedKanbanDbId, savedActionDbId, databaseId, dataSourceId);

      // 3단계: 기존 항목 조회 (최대 50개, in_trash 제외)
      let items: SnapshotItem[] = [];
      try {
        const endpoint = dataSourceId
          ? `/data_sources/${dataSourceId}/query`
          : `/databases/${databaseId}/query`;
        const qRes = await notionFetch<{ results: Array<Record<string, unknown>> }>(
          endpoint,
          { method: 'POST', body: JSON.stringify({ page_size: 50 }) },
        );
        items = (qRes.results ?? [])
          .filter((p) => !(p as { in_trash?: boolean }).in_trash)
          .map((p)    => extractItemFromPage(p, schema));
        console.log(`[snapshot] "${dbName}"(${role}): ${items.length}개, db=${databaseId}, ds=${dataSourceId ?? 'none'}`);
      } catch (err) {
        console.warn(`[snapshot] "${dbName}" 항목 조회 실패:`, String(err));
      }

      snapshot.databases.push({
        name: dbName,
        databaseId,
        ...(dataSourceId ? { dataSourceId } : {}),
        role,
        schema,
        items,
      });
    } catch (err) {
      console.warn(`[snapshot] DB "${dbName}"(${databaseId}) 처리 실패:`, String(err));
    }
  }

  snapshotCache.set(parentPageId, snapshot);
  console.log(`[snapshot] 완료: ${snapshot.databases.length}개 DB (parent=${parentPageId})`);
  return snapshot;
}
