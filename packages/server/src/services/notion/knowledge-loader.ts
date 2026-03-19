import { notionFetch } from './client.js';
import type { PageSnapshot, SnapshotDb, SnapshotItem } from './page-snapshot.js';
import type { DbSchema } from '@notion-ai/shared';

// ── 공개 타입 ─────────────────────────────────────────────────────

export interface PropertyDef {
  name: string;
  id:   string;
  type: string;
}

export interface StatusPropertyDef {
  name:    string;
  id:      string;
  type:    'status' | 'select';
  options: string[];
  groups?: {
    to_do:       string[];
    in_progress: string[];
    complete:    string[];
  };
}

export interface RelationPropDef {
  name:               string;
  targetDatabaseId:   string;
  targetDataSourceUrl?: string;
  targetDbName:       string;
}

export interface KnowledgeItem {
  pageId:     string;
  title:      string;
  status?:    string;
  properties: Record<string, string | string[] | null>;
}

export interface DatabaseKnowledge {
  name:          string;
  databaseId:    string;
  dataSourceId:  string;
  dataSourceUrl: string;   // "collection://{dataSourceId}"

  schema: {
    properties:   PropertyDef[];
    titleProp:    string;
    statusProp?:  StatusPropertyDef;
    dateProp?:    string;
    personProp?:  string;
    selectProps:  Array<{ name: string; options: string[] }>;
    relationProps: RelationPropDef[];
  };

  items: KnowledgeItem[];
  /** 스프린트/보드 DB의 경우 최근 2개 페이지 본문 */
  recentPageContents?: Array<{ pageId: string; title: string; content: string }>;
}

export interface TeamMember {
  userId: string;
  name:   string;
  email?: string;
}

export interface ProjectKnowledge {
  projectName:    string;
  projectPageId:  string;
  loadedAt:       Date;
  databases:      DatabaseKnowledge[];
  subPages:       Array<{ pageId: string; title: string; type: 'page' | 'meeting' }>;
  teamMembers:    TeamMember[];
}

// ── 내부 원시 타입 ────────────────────────────────────────────────

type RawBlock = {
  id:              string;
  type:            string;
  child_database?: { title: string };
  child_page?:     { title: string };
};

type RawStatusGroup = {
  id:         string;
  name:       string;
  color:      string;
  option_ids: string[];
};

type RawSchemaProp = {
  id:   string;
  name: string;
  type: string;
  status?: {
    options: Array<{ id: string; name: string; color: string }>;
    groups?:  RawStatusGroup[];
  };
  select?: { options: Array<{ id?: string; name: string; color?: string }> };
  multi_select?: { options: Array<{ id?: string; name: string; color?: string }> };
  relation?: {
    database_id?:   string;
    data_source_id?: string;
    type?:          string;
  };
};

// ── 속성값 추출 ──────────────────────────────────────────────────

function extractPropValue(
  propVal:         Record<string, unknown>,
  type:            string,
  relationTitleMap: Map<string, string>,
): string | string[] | null {
  switch (type) {
    case 'title':
    case 'rich_text': {
      const arr = propVal[type] as Array<{ plain_text?: string }> | undefined;
      return arr?.map((t) => t.plain_text ?? '').join('') || null;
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
      const vals = arr?.map((s) => s.name) ?? [];
      return vals.length ? vals : null;
    }
    case 'people': {
      const arr = propVal['people'] as Array<{ name?: string }> | undefined;
      const vals = arr?.map((p) => p.name ?? '').filter(Boolean) ?? [];
      return vals.length ? vals : null;
    }
    case 'date': {
      const d = propVal['date'] as { start?: string } | null | undefined;
      return d?.start ?? null;
    }
    case 'relation': {
      const arr = propVal['relation'] as Array<{ id: string }> | undefined;
      if (!arr?.length) return null;
      const resolved = arr.map((r) => relationTitleMap.get(r.id) ?? r.id);
      return resolved.length === 1 ? (resolved[0] ?? null) : resolved;
    }
    case 'formula': {
      const f = propVal['formula'] as Record<string, unknown> | undefined;
      const v = f?.['string'] ?? f?.['number'] ?? f?.['boolean'];
      return v != null ? String(v) : null;
    }
    case 'rollup': {
      const r = propVal['rollup'] as Record<string, unknown> | undefined;
      const v = r?.['number'];
      return v != null ? String(v) : null;
    }
    case 'number': {
      const n = propVal['number'];
      return n != null ? String(n) : null;
    }
    case 'checkbox':
      return propVal['checkbox'] != null ? String(propVal['checkbox']) : null;
    case 'url':
      return (propVal['url'] as string | null) ?? null;
    case 'email':
      return (propVal['email'] as string | null) ?? null;
    default:
      return null;
  }
}

// ── 스키마 파싱 (Rich) ────────────────────────────────────────────

function buildRichSchema(
  props:     Record<string, RawSchemaProp>,
  dbNameMap: Map<string, string>,
): DatabaseKnowledge['schema'] {
  const schema: DatabaseKnowledge['schema'] = {
    properties:   [],
    titleProp:    '이름',
    selectProps:  [],
    relationProps: [],
  };

  for (const [rawName, prop] of Object.entries(props)) {
    // Notion API NBSP(U+00A0) → 일반 공백
    const name = rawName.replace(/\u00a0/g, ' ');
    schema.properties.push({ name, id: prop.id, type: prop.type });

    switch (prop.type) {
      case 'title':
        schema.titleProp = name;
        break;

      case 'status': {
        const options = (prop.status?.options ?? []).map((o) => o.name);
        const optionIdToName = new Map(
          (prop.status?.options ?? []).map((o) => [o.id, o.name]),
        );
        const groups: StatusPropertyDef['groups'] = { to_do: [], in_progress: [], complete: [] };
        const allGroups = prop.status?.groups ?? [];

        for (const grp of allGroups) {
          const grpNames = grp.option_ids
            .map((id) => optionIdToName.get(id) ?? '')
            .filter(Boolean);
          const gn = grp.name.toLowerCase().replace(/[\s_\-]/g, '');
          // 이름 기반 우선, 폴백은 color, 최후 폴백은 순서(첫=to_do, 마지막=complete)
          if (gn.includes('todo') || gn.includes('시작전') || gn.includes('tbd') || grp.color === 'gray') {
            groups.to_do.push(...grpNames);
          } else if (gn.includes('inprogress') || gn.includes('진행') || grp.color === 'blue') {
            groups.in_progress.push(...grpNames);
          } else if (gn.includes('complete') || gn.includes('완료') || gn.includes('done') || grp.color === 'green') {
            groups.complete.push(...grpNames);
          } else {
            const idx = allGroups.indexOf(grp);
            if (idx === 0)                   groups.to_do.push(...grpNames);
            else if (idx === allGroups.length - 1) groups.complete.push(...grpNames);
            else                             groups.in_progress.push(...grpNames);
          }
        }

        schema.statusProp = { name, id: prop.id, type: 'status', options, groups };
        break;
      }

      case 'select': {
        const options = (prop.select?.options ?? []).map((o) => o.name);
        const n = name.toLowerCase().replace(/[\s_\-]/g, '');
        if (!schema.statusProp && (n.includes('상태') || n === 'status' || n === 'state')) {
          schema.statusProp = { name, id: prop.id, type: 'select', options };
        } else {
          schema.selectProps.push({ name, options });
        }
        break;
      }

      case 'date':
        if (!schema.dateProp) schema.dateProp = name;
        break;

      case 'people':
        if (!schema.personProp) schema.personProp = name;
        break;

      case 'relation': {
        const targetDbId   = prop.relation?.database_id ?? '';
        const targetDsId   = prop.relation?.data_source_id;
        const targetDbName = dbNameMap.get(targetDbId) ?? targetDbId;
        schema.relationProps.push({
          name,
          targetDatabaseId: targetDbId,
          ...(targetDsId ? { targetDataSourceUrl: `collection://${targetDsId}` } : {}),
          targetDbName,
        });
        break;
      }
    }
  }

  return schema;
}

// ── 항목 변환 ─────────────────────────────────────────────────────

function convertItems(
  rawItems:         Array<Record<string, unknown>>,
  schema:           DatabaseKnowledge['schema'],
  relationTitleMap: Map<string, string>,
): KnowledgeItem[] {
  return rawItems.map((raw) => {
    const page  = raw as { id: string; properties?: Record<string, Record<string, unknown>> };
    const props = page.properties ?? {};

    const item: KnowledgeItem = { pageId: page.id, title: '', properties: {} };

    for (const [rawPropName, propVal] of Object.entries(props)) {
      const propName = rawPropName.replace(/\u00a0/g, ' ');
      const type = propVal['type'] as string;
      const val  = extractPropValue(propVal, type, relationTitleMap);
      if (val !== null) item.properties[propName] = val;

      if (propName === schema.titleProp && typeof val === 'string') item.title = val;
      if (propName === schema.statusProp?.name && typeof val === 'string') item.status = val;
    }

    return item;
  });
}

// ── relation ID → title 해결 ─────────────────────────────────────

async function resolveRelationTitles(
  ids:        string[],
  titleCache: Map<string, string>,
): Promise<void> {
  const toFetch = [...new Set(ids)].filter((id) => !titleCache.has(id)).slice(0, 30);
  if (!toFetch.length) return;

  await Promise.allSettled(
    toFetch.map(async (id) => {
      try {
        const page = await notionFetch<{
          properties?: Record<string, Record<string, unknown>>;
        }>(`/pages/${id}`);
        for (const val of Object.values(page.properties ?? {})) {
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

// ── 페이지 블록 텍스트 추출 ──────────────────────────────────────

function blockToText(block: Record<string, unknown>): string {
  const type  = block['type'] as string;
  const inner = block[type] as Record<string, unknown> | undefined;
  if (!inner) return '';
  const rt = inner['rich_text'] as Array<{ plain_text?: string }> | undefined;
  if (rt) return rt.map((t) => t.plain_text ?? '').join('');
  const title = inner['title'];
  if (typeof title === 'string') return title;
  if (Array.isArray(title)) return (title as Array<{ plain_text?: string }>).map((t) => t.plain_text ?? '').join('');
  return '';
}

async function fetchPageContent(pageId: string, maxChars = 2000): Promise<string> {
  try {
    const res = await notionFetch<{ results: Array<Record<string, unknown>> }>(
      `/blocks/${pageId}/children?page_size=50`,
    );
    return (res.results ?? []).map(blockToText).filter(Boolean).join('\n').slice(0, maxChars);
  } catch {
    return '';
  }
}

// ── DB 항목 쿼리 ─────────────────────────────────────────────────

async function fetchDbItems(
  dataSourceId: string,
  databaseId:   string,
  maxItems:     number,
): Promise<{ rawItems: Array<Record<string, unknown>>; relationIds: string[] }> {
  let rawItems: Array<Record<string, unknown>> = [];

  // data_source 우선, 폴백 database
  try {
    const res = await notionFetch<{ results: Array<Record<string, unknown>> }>(
      `/data_sources/${dataSourceId}/query`,
      { method: 'POST', body: JSON.stringify({ page_size: maxItems }) },
    );
    rawItems = (res.results ?? []).filter((p) => !(p as { in_trash?: boolean }).in_trash);
  } catch {
    try {
      const res = await notionFetch<{ results: Array<Record<string, unknown>> }>(
        `/databases/${databaseId}/query`,
        { method: 'POST', body: JSON.stringify({ page_size: maxItems }) },
      );
      rawItems = (res.results ?? []).filter((p) => !(p as { in_trash?: boolean }).in_trash);
    } catch {
      return { rawItems: [], relationIds: [] };
    }
  }

  // relation IDs 수집
  const relationIds: string[] = [];
  for (const item of rawItems) {
    const props = (item as { properties?: Record<string, Record<string, unknown>> }).properties ?? {};
    for (const propVal of Object.values(props)) {
      if (propVal['type'] === 'relation') {
        const arr = propVal['relation'] as Array<{ id: string }> | undefined;
        arr?.forEach((r) => relationIds.push(r.id));
      }
    }
  }

  return { rawItems, relationIds };
}

// ── 팀원 조회 ────────────────────────────────────────────────────

export async function fetchWorkspaceUsers(): Promise<TeamMember[]> {
  try {
    const res = await notionFetch<{
      results: Array<{ id: string; type: string; name?: string; person?: { email?: string } }>;
    }>('/users');
    return (res.results ?? [])
      .filter((u) => u.type === 'person')
      .map((u) => ({
        userId: u.id,
        name:   u.name ?? '',
        ...(u.person?.email ? { email: u.person.email } : {}),
      }))
      .filter((m) => m.name);
  } catch {
    return [];
  }
}

// ── 캐시 ─────────────────────────────────────────────────────────

const CACHE_TTL_MS    = 10 * 60 * 1000;
const knowledgeCache  = new Map<string, ProjectKnowledge>();

export function getCachedKnowledge(projectPageId: string): ProjectKnowledge | null {
  const cached = knowledgeCache.get(projectPageId);
  if (!cached) return null;
  if (Date.now() - cached.loadedAt.getTime() > CACHE_TTL_MS) {
    knowledgeCache.delete(projectPageId);
    return null;
  }
  return cached;
}

export function invalidateKnowledge(projectPageId: string): void {
  knowledgeCache.delete(projectPageId);
}

// ── 메인: 프로젝트 지식 로드 ─────────────────────────────────────

export async function loadProjectKnowledge(
  projectPageId: string,
): Promise<ProjectKnowledge> {
  console.log(`[knowledge] 로드 시작: ${projectPageId}`);

  // Step 1: 프로젝트 페이지 title + 하위 블록 조회
  let projectName = projectPageId;
  try {
    const page = await notionFetch<{
      properties?: Record<string, Record<string, unknown>>;
    }>(`/pages/${projectPageId}`);
    for (const val of Object.values(page.properties ?? {})) {
      if (val['type'] === 'title') {
        const arr = val['title'] as Array<{ plain_text?: string }> | undefined;
        const t   = arr?.map((x) => x.plain_text ?? '').join('') ?? '';
        if (t) { projectName = t; break; }
      }
    }
  } catch { /* 이름 실패해도 계속 */ }

  let children: RawBlock[] = [];
  try {
    const res = await notionFetch<{ results: RawBlock[] }>(
      `/blocks/${projectPageId}/children?page_size=100`,
    );
    children = res.results ?? [];
  } catch (err) {
    console.warn(`[knowledge] 블록 조회 실패 (${projectPageId}):`, err);
  }

  const dbBlocks   = children.filter((b) => b.type === 'child_database');
  const pageBlocks = children.filter((b) => b.type === 'child_page');
  console.log(`[knowledge] DB: ${dbBlocks.length}개, 페이지: ${pageBlocks.length}개`);

  // Step 1-b: 서브페이지 분류
  const subPages: ProjectKnowledge['subPages'] = pageBlocks.map((b) => ({
    pageId: b.id,
    title:  b.child_page?.title ?? '',
    type:   (b.child_page?.title ?? '').replace(/\s/g, '').includes('회의') ? 'meeting' as const : 'page' as const,
  }));

  // databaseId → dbName 맵 (relation 해결용)
  const dbNameMap = new Map<string, string>(
    dbBlocks.map((b) => [b.id, b.child_database?.title ?? b.id]),
  );

  // Step 2: 각 DB 메타 + 스키마 조회
  type DbEntry = {
    block:        RawBlock;
    databaseId:   string;
    dataSourceId: string;
    rawSchema:    Record<string, RawSchemaProp>;
  };
  const dbEntries: DbEntry[] = [];

  for (const block of dbBlocks) {
    const databaseId = block.id;
    try {
      const dbMeta = await notionFetch<{
        data_sources?: Array<{ id: string }>;
        properties?:   Record<string, RawSchemaProp>;
      }>(`/databases/${databaseId}`);

      const dataSourceId = dbMeta.data_sources?.[0]?.id ?? databaseId;

      // data_source 스키마 우선, 폴백 database 스키마
      let rawSchema: Record<string, RawSchemaProp> = {};
      if (dataSourceId !== databaseId) {
        try {
          const ds = await notionFetch<{ properties?: Record<string, RawSchemaProp> }>(
            `/data_sources/${dataSourceId}`,
          );
          rawSchema = ds.properties ?? {};
        } catch { /* fallthrough */ }
      }
      if (!Object.keys(rawSchema).length) {
        rawSchema = dbMeta.properties ?? {};
      }

      dbEntries.push({ block, databaseId, dataSourceId, rawSchema });
    } catch (err) {
      console.warn(`[knowledge] DB 메타 실패 (${databaseId}):`, String(err));
    }
  }

  // relation의 targetDatabaseId를 dbNameMap에 보완
  for (const { rawSchema } of dbEntries) {
    for (const prop of Object.values(rawSchema)) {
      if (prop.type === 'relation' && prop.relation?.database_id) {
        const tid = prop.relation.database_id;
        if (!dbNameMap.has(tid)) {
          const matched = dbBlocks.find((b) => b.id === tid);
          if (matched) dbNameMap.set(tid, matched.child_database?.title ?? tid);
        }
      }
    }
  }

  // Step 3 + 4: 항목 쿼리 + relation 해결 + 스프린트 본문
  const databases: DatabaseKnowledge[] = [];
  const globalRelationTitleMap         = new Map<string, string>();

  for (const { block, databaseId, dataSourceId, rawSchema } of dbEntries) {
    const dbName  = block.child_database?.title ?? databaseId;
    const schema  = buildRichSchema(rawSchema, dbNameMap);

    const { rawItems, relationIds } = await fetchDbItems(dataSourceId, databaseId, 100);

    if (relationIds.length) {
      await resolveRelationTitles(relationIds, globalRelationTitleMap);
    }

    const items = convertItems(rawItems, schema, globalRelationTitleMap);
    console.log(`[knowledge] "${dbName}": ${items.length}개 항목`);

    // Step 4: 스프린트/보드 DB → 최근 2개 페이지 본문
    let recentPageContents: DatabaseKnowledge['recentPageContents'];
    const nameLower = dbName.toLowerCase().replace(/\s/g, '');
    const isSprintLike =
      nameLower.includes('스프린트') || nameLower.includes('sprint') ||
      nameLower.includes('board')   || nameLower.includes('보드');

    if (isSprintLike && items.length > 0) {
      const recent = items.slice(-2);
      recentPageContents = [];
      for (const item of recent) {
        const content = await fetchPageContent(item.pageId, 2000);
        if (content) recentPageContents.push({ pageId: item.pageId, title: item.title, content });
      }
    }

    databases.push({
      name: dbName, databaseId, dataSourceId,
      dataSourceUrl: `collection://${dataSourceId}`,
      schema, items,
      ...(recentPageContents?.length ? { recentPageContents } : {}),
    });
  }

  // Step 5: 팀원 (팀원 DB 우선, 폴백 /users)
  let teamMembers: TeamMember[] = [];
  const teamDb = databases.find((db) => {
    const n = db.name.toLowerCase().replace(/\s/g, '');
    return n.includes('팀원') || n.includes('team') || n.includes('member');
  });

  if (teamDb) {
    teamMembers = teamDb.items
      .map((item): TeamMember => {
        const m: TeamMember = { userId: item.pageId, name: item.title };
        const email = typeof item.properties['이메일'] === 'string' ? item.properties['이메일'] : undefined;
        if (email) m.email = email;
        return m;
      })
      .filter((m) => m.name);
    console.log(`[knowledge] 팀원 DB에서 ${teamMembers.length}명 로드`);
  } else {
    teamMembers = await fetchWorkspaceUsers();
    console.log(`[knowledge] /users에서 ${teamMembers.length}명 로드`);
  }

  const knowledge: ProjectKnowledge = {
    projectName, projectPageId,
    loadedAt: new Date(),
    databases, subPages, teamMembers,
  };

  knowledgeCache.set(projectPageId, knowledge);
  console.log(
    `[knowledge] 완료: ${databases.length}개 DB, ${teamMembers.length}명, ${subPages.length}개 서브페이지`,
  );
  return knowledge;
}

// ── 스냅샷 어댑터 ─────────────────────────────────────────────────
// executor.ts의 PageSnapshot 형태로 변환 → 기존 fuzzy match 등이 그대로 동작

function inferSnapshotRole(name: string): SnapshotDb['role'] {
  const n = name.toLowerCase().replace(/\s/g, '');
  if (n.includes('칸반') || n.includes('보드') || n.includes('board') ||
      n.includes('kanban') || n.includes('sprint') || n.includes('스프린트')) return 'kanban';
  if (n.includes('액션') || n.includes('action') || n.includes('할일') ||
      n.includes('todo')  || n.includes('task')   || n.includes('백로그') || n.includes('backlog')) return 'action_items';
  return 'general';
}

function toDbSchema(kSchema: DatabaseKnowledge['schema']): DbSchema {
  const schema: DbSchema = { titleProp: kSchema.titleProp };

  if (kSchema.statusProp) {
    schema.statusProp = {
      name:      kSchema.statusProp.name,
      valueType: kSchema.statusProp.type,
      options:   kSchema.statusProp.options,
    };
  }
  if (kSchema.dateProp) schema.dateProp = kSchema.dateProp;

  // selectProps에서 우선순위 속성 추론
  const prioritySel = kSchema.selectProps.find((s) => {
    const n = s.name.toLowerCase().replace(/\s/g, '');
    return n.includes('우선순위') || n.includes('priority') || n.includes('중요도');
  });
  if (prioritySel) {
    schema.priorityProp    = prioritySel.name;
    schema.priorityOptions = prioritySel.options;
  }

  return schema;
}

/**
 * ProjectKnowledge → PageSnapshot 변환.
 * executor.ts의 fuzzy matching, DB ID 해결, 스냅샷 캐시 등이 그대로 동작.
 */
export function knowledgeToSnapshot(knowledge: ProjectKnowledge): PageSnapshot {
  return {
    parentPageId: knowledge.projectPageId,
    takenAt:      knowledge.loadedAt.getTime(),
    databases:    knowledge.databases.map((db) => ({
      name:        db.name,
      databaseId:  db.databaseId,
      dataSourceId: db.dataSourceId,
      role:        inferSnapshotRole(db.name),
      schema:      toDbSchema(db.schema),
      items:       db.items.map((item): SnapshotItem => ({
        pageId: item.pageId,
        title:  item.title,
        status: item.status ?? '',
      })),
    } satisfies SnapshotDb)),
    subPages: knowledge.subPages.map((p) => ({ pageId: p.pageId, title: p.title })),
  };
}
