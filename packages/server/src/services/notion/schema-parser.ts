import { notionFetch } from './client.js';

// ── 공개 타입 ─────────────────────────────────────────────────────

export interface PropertySchema {
  name:          string;
  type:          string;           // title, status, select, multi_select, person, date, relation, …
  options?:      string[];         // status / select / multi_select 옵션 목록
  groups?: {                       // status 그룹 분류
    to_do:       string[];
    in_progress: string[];
    complete:    string[];
  };
  relationTarget?: string;         // collection://… URL
  description?:    string;
}

export interface DatabaseSchema {
  name:          string;
  databaseId:    string;
  dataSourceId:  string;
  dataSourceUrl: string;           // "collection://{dataSourceId}"
  sqlDefinition: string;           // 컴팩트 CREATE TABLE (AI 컨텍스트용)
  properties:    PropertySchema[];
}

export interface SubPageInfo {
  pageId:          string;
  title:           string;
  icon?:           string;            // emoji 또는 external URL
  childDatabases?: DatabaseSchema[];  // 1단계 하위 DB (있을 때만)
  contentPreview?: string;            // 텍스트 블록 첫 200자
}

export interface PageStructure {
  parentPageId: string;
  parentTitle:  string;
  databases:    DatabaseSchema[];
  subPages:     SubPageInfo[];
}

// ── 내부 raw 타입 ─────────────────────────────────────────────────

type RichTextItem = { plain_text?: string };
type TextBlockContent = { rich_text?: RichTextItem[] };

type RawBlock = {
  id:              string;
  type:            string;
  child_database?: { title: string };
  child_page?:     { title: string };
  [key: string]:   unknown;           // paragraph, heading_1, … 등 텍스트 블록
};

type RawPage = {
  icon?: | { type: 'emoji';    emoji:    string              }
         | { type: 'external'; external: { url: string }     }
         | { type: 'file';     file:     { url: string }     }
         | null;
  properties?: Record<string, Record<string, unknown>>;
};

type RawStatusGroup = {
  id:         string;
  name:       string;
  color:      string;
  option_ids: string[];
};

type RawProp = {
  id:   string;
  name: string;
  type: string;
  status?: {
    options: Array<{ id: string; name: string; color: string }>;
    groups?: RawStatusGroup[];
  };
  select?:       { options: Array<{ id?: string; name: string; color?: string }> };
  multi_select?: { options: Array<{ id?: string; name: string; color?: string }> };
  relation?: {
    database_id?:    string;
    data_source_id?: string;
  };
};

// ── SQL 정의 생성 ─────────────────────────────────────────────────
//
// 속성 스키마 → 컴팩트 CREATE TABLE SQL.
// AI에게 전달하는 컨텍스트용이므로 표준 SQL이 아니어도 무방.
// 실제 Notion data-source-state SQL이 있으면 교체 가능.

function buildSqlDefinition(tableName: string, props: PropertySchema[]): string {
  const cols = props.map((p) => {
    const q = `"${p.name}"`;
    switch (p.type) {
      case 'title':
        return `  ${q} TEXT NOT NULL`;
      case 'status': {
        const opts = (p.options ?? []).map((o) => `"${o}"`).join(', ');
        return `  ${q} STATUS(${opts})`;
      }
      case 'select': {
        const opts = (p.options ?? []).map((o) => `"${o}"`).join(', ');
        return opts ? `  ${q} ENUM(${opts})` : `  ${q} TEXT`;
      }
      case 'multi_select': {
        const opts = (p.options ?? []).map((o) => `"${o}"`).join(', ');
        return opts ? `  ${q} ENUM[](${opts})` : `  ${q} TEXT[]`;
      }
      case 'date':         return `  ${q} DATE`;
      case 'people':       return `  ${q} PERSON[]`;
      case 'relation':
        return p.relationTarget
          ? `  ${q} RELATION → ${p.relationTarget}`
          : `  ${q} RELATION`;
      case 'number':       return `  ${q} NUMBER`;
      case 'checkbox':     return `  ${q} BOOLEAN`;
      case 'rich_text':    return `  ${q} TEXT`;
      case 'url':          return `  ${q} URL`;
      case 'email':        return `  ${q} EMAIL`;
      case 'formula':      return `  ${q} FORMULA`;
      case 'rollup':       return `  ${q} ROLLUP`;
      default:             return `  ${q} ${p.type.toUpperCase()}`;
    }
  });

  return `CREATE TABLE "${tableName}" (\n${cols.join(',\n')}\n);`;
}

// ── 속성 스키마 파싱 ──────────────────────────────────────────────

function parseProperties(
  rawProps:  Record<string, RawProp>,
  dsUrlMap:  Map<string, string>,  // databaseId → collection:// URL
): PropertySchema[] {
  return Object.entries(rawProps).map(([rawName, raw]): PropertySchema => {
    // Notion API가 NBSP(U+00A0)를 속성명에 사용하는 경우 → 일반 공백으로 정규화
    const name = rawName.replace(/\u00a0/g, ' ');
    const prop: PropertySchema = { name, type: raw.type };

    switch (raw.type) {
      case 'status': {
        prop.options = (raw.status?.options ?? []).map((o) => o.name);

        const optionIdToName = new Map(
          (raw.status?.options ?? []).map((o) => [o.id, o.name]),
        );
        const groups: NonNullable<PropertySchema['groups']> = {
          to_do: [], in_progress: [], complete: [],
        };
        const allGroups = raw.status?.groups ?? [];

        for (const grp of allGroups) {
          const names = grp.option_ids
            .map((id) => optionIdToName.get(id) ?? '')
            .filter(Boolean);
          const gn = grp.name.toLowerCase().replace(/[\s_-]/g, '');
          if (gn.includes('todo') || gn.includes('시작전') || gn.includes('tbd') || grp.color === 'gray') {
            groups.to_do.push(...names);
          } else if (gn.includes('inprogress') || gn.includes('진행') || grp.color === 'blue') {
            groups.in_progress.push(...names);
          } else if (gn.includes('complete') || gn.includes('완료') || gn.includes('done') || grp.color === 'green') {
            groups.complete.push(...names);
          } else {
            const idx = allGroups.indexOf(grp);
            if (idx === 0)                         groups.to_do.push(...names);
            else if (idx === allGroups.length - 1) groups.complete.push(...names);
            else                                   groups.in_progress.push(...names);
          }
        }
        if (prop.options.length) prop.groups = groups;
        break;
      }

      case 'select': {
        prop.options = (raw.select?.options ?? []).map((o) => o.name);
        break;
      }

      case 'multi_select': {
        prop.options = (raw.multi_select?.options ?? []).map((o) => o.name);
        break;
      }

      case 'relation': {
        const dsId = raw.relation?.data_source_id;
        const dbId = raw.relation?.database_id;
        if (dsId) {
          prop.relationTarget = `collection://${dsId}`;
        } else if (dbId) {
          prop.relationTarget = dsUrlMap.get(dbId) ?? `db://${dbId}`;
        }
        break;
      }
    }

    return prop;
  });
}

// ── 텍스트 미리보기 추출 ──────────────────────────────────────────

const PREVIEW_TYPES = new Set([
  'paragraph', 'heading_1', 'heading_2', 'heading_3', 'callout', 'quote',
]);

function extractTextPreview(blocks: RawBlock[]): string {
  return blocks
    .filter((b) => PREVIEW_TYPES.has(b.type))
    .map((b) => {
      const content = b[b.type] as TextBlockContent | undefined;
      return content?.rich_text?.map((r) => r.plain_text ?? '').join('') ?? '';
    })
    .filter(Boolean)
    .join(' ')
    .substring(0, 200);
}

// ── 아이콘 문자열 추출 ────────────────────────────────────────────

function extractIcon(icon: RawPage['icon']): string | undefined {
  if (!icon) return undefined;
  if (icon.type === 'emoji')    return icon.emoji;
  if (icon.type === 'external') return icon.external.url;
  if (icon.type === 'file')     return icon.file.url;
  return undefined;
}

// ── 하위 DB 파싱 (1단계, 공유 dsUrlMap 사용) ─────────────────────

async function fetchChildDatabases(
  childBlocks: RawBlock[],
  dsUrlMap:    Map<string, string>,
): Promise<DatabaseSchema[]> {
  const schemas: DatabaseSchema[] = [];

  for (const block of childBlocks.filter((b) => b.type === 'child_database')) {
    const databaseId = block.id;
    try {
      const dbMeta = await notionFetch<{
        data_sources?: Array<{ id: string }>;
        properties?:   Record<string, RawProp>;
      }>(`/databases/${databaseId}`);

      const dataSourceId  = dbMeta.data_sources?.[0]?.id ?? databaseId;
      const dataSourceUrl = `collection://${dataSourceId}`;
      dsUrlMap.set(databaseId, dataSourceUrl);

      let rawProps: Record<string, RawProp> = {};
      if (dataSourceId !== databaseId) {
        try {
          const ds = await notionFetch<{ properties?: Record<string, RawProp> }>(
            `/data_sources/${dataSourceId}`,
          );
          rawProps = ds.properties ?? {};
        } catch { /* fallback */ }
      }
      if (!Object.keys(rawProps).length) rawProps = dbMeta.properties ?? {};

      const name       = block.child_database?.title ?? databaseId;
      const properties = parseProperties(rawProps, dsUrlMap);
      schemas.push({
        name, databaseId, dataSourceId, dataSourceUrl,
        sqlDefinition: buildSqlDefinition(name, properties),
        properties,
      });
      console.log(`[schema-parser] child DB "${name}": ${properties.length}개 속성`);
    } catch (err) {
      console.warn(`[schema-parser] child DB 파싱 실패 (${block.id}):`, String(err));
    }
  }

  return schemas;
}

// ── 메인: 페이지 구조 파싱 ────────────────────────────────────────
//
// REST API만 사용, AI 호출 없음.
// 2-pass 처리: 1) DB 메타 수집 + dsUrlMap 구성 → 2) 속성 파싱 + SQL 생성

export async function parsePageStructure(
  parentPageId: string,
): Promise<PageStructure> {
  // ── 부모 페이지 타이틀 ────────────────────────────────────────
  let parentTitle = parentPageId;
  try {
    const page = await notionFetch<{
      properties?: Record<string, Record<string, unknown>>;
    }>(`/pages/${parentPageId}`);
    for (const val of Object.values(page.properties ?? {})) {
      if (val['type'] === 'title') {
        const arr = val['title'] as Array<{ plain_text?: string }> | undefined;
        const t   = arr?.map((x) => x.plain_text ?? '').join('') ?? '';
        if (t) { parentTitle = t; break; }
      }
    }
  } catch { /* 타이틀 실패해도 계속 */ }

  // ── 하위 블록 조회 ────────────────────────────────────────────
  let children: RawBlock[] = [];
  try {
    const res = await notionFetch<{ results: RawBlock[] }>(
      `/blocks/${parentPageId}/children?page_size=100`,
    );
    children = res.results ?? [];
  } catch (err) {
    console.warn(`[schema-parser] 블록 조회 실패 (${parentPageId}):`, err);
  }

  const dbBlocks   = children.filter((b) => b.type === 'child_database');
  const pageBlocks = children.filter((b) => b.type === 'child_page');
  console.log(`[schema-parser] "${parentTitle}": DB ${dbBlocks.length}개, 페이지 ${pageBlocks.length}개`);

  // ── Pass 1: DB 메타 수집 + databaseId → dsUrl 맵 구성 ────────
  type DbEntry = {
    block:        RawBlock;
    databaseId:   string;
    dataSourceId: string;
    dataSourceUrl: string;
    rawProps:     Record<string, RawProp>;
  };

  const dbEntries: DbEntry[] = [];
  // relation target 해결용: databaseId → collection://... URL
  const dsUrlMap = new Map<string, string>();

  for (const block of dbBlocks) {
    const databaseId = block.id;
    try {
      const dbMeta = await notionFetch<{
        data_sources?: Array<{ id: string }>;
        properties?:   Record<string, RawProp>;
      }>(`/databases/${databaseId}`);

      const dataSourceId  = dbMeta.data_sources?.[0]?.id ?? databaseId;
      const dataSourceUrl = `collection://${dataSourceId}`;
      dsUrlMap.set(databaseId, dataSourceUrl);

      // 스키마 우선순위: data_source API > database API
      let rawProps: Record<string, RawProp> = {};
      if (dataSourceId !== databaseId) {
        try {
          const ds = await notionFetch<{ properties?: Record<string, RawProp> }>(
            `/data_sources/${dataSourceId}`,
          );
          rawProps = ds.properties ?? {};
        } catch { /* 폴백 */ }
      }
      if (!Object.keys(rawProps).length) {
        rawProps = dbMeta.properties ?? {};
      }

      dbEntries.push({ block, databaseId, dataSourceId, dataSourceUrl, rawProps });
    } catch (err) {
      const name = block.child_database?.title ?? databaseId;
      console.warn(`[schema-parser] DB 메타 실패 (${name}):`, String(err));
    }
  }

  // ── Pass 2: 속성 파싱 + SQL 생성 ─────────────────────────────
  // dsUrlMap이 완성된 상태에서 relation target을 정확히 해결
  const databases: DatabaseSchema[] = [];

  for (const { block, databaseId, dataSourceId, dataSourceUrl, rawProps } of dbEntries) {
    const name       = block.child_database?.title ?? databaseId;
    const properties = parseProperties(rawProps, dsUrlMap);
    const sqlDefinition = buildSqlDefinition(name, properties);

    databases.push({ name, databaseId, dataSourceId, dataSourceUrl, sqlDefinition, properties });
    console.log(`[schema-parser] "${name}": ${properties.length}개 속성`);
  }

  // ── 하위 페이지 처리 (1단계 딥 인덱싱) ──────────────────────────
  // dsUrlMap이 완성된 후 실행하여 relation 타겟을 정확히 해결
  const subPages: SubPageInfo[] = await Promise.all(
    pageBlocks.map(async (block): Promise<SubPageInfo> => {
      const pageId = block.id;
      const title  = block.child_page?.title ?? '';
      const info: SubPageInfo = { pageId, title };

      try {
        // 아이콘 조회
        const page = await notionFetch<RawPage>(`/pages/${pageId}`);
        const icon = extractIcon(page.icon);
        if (icon) info.icon = icon;
      } catch { /* 아이콘 없으면 스킵 */ }

      try {
        // 하위 블록 조회 (DB + 텍스트 미리보기)
        const res = await notionFetch<{ results: RawBlock[] }>(
          `/blocks/${pageId}/children?page_size=50`,
        );
        const childBlocks = res.results ?? [];

        // 1단계 하위 DB 파싱
        if (childBlocks.some((b) => b.type === 'child_database')) {
          const childDbs = await fetchChildDatabases(childBlocks, dsUrlMap);
          if (childDbs.length) info.childDatabases = childDbs;
        }

        // 텍스트 미리보기
        const preview = extractTextPreview(childBlocks);
        if (preview) info.contentPreview = preview;
      } catch (err) {
        console.warn(`[schema-parser] 하위 페이지 블록 조회 실패 (${title}):`, String(err));
      }

      console.log(
        `[schema-parser] subPage "${title}": ` +
        `DB ${info.childDatabases?.length ?? 0}개, ` +
        `preview ${info.contentPreview?.length ?? 0}자`,
      );
      return info;
    }),
  );

  return { parentPageId, parentTitle, databases, subPages };
}
