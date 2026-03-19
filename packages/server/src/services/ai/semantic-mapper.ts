import Anthropic from '@anthropic-ai/sdk';
import type { PageStructure } from '../notion/schema-parser.js';
import { extractJson } from '../../utils/extract-json.js';

// ── 모델 ──────────────────────────────────────────────────────────
const MODEL = 'claude-haiku-4-5-20251001';

// ── 공개 타입 ─────────────────────────────────────────────────────

type PropertyRole =
  | 'title'
  | 'lifecycle'
  | 'category'
  | 'assignee'
  | 'timeline'
  | 'parent'
  | 'score'
  | 'description'
  | 'metric'
  | string;  // 미지 역할에 대한 폴백

export interface DbPropertyInfo {
  type:       string;
  role:       PropertyRole;
  userTerms?: string[];
}

export interface DbRelationInfo {
  property: string;   // 속성명 (예: "🚀 Sprint Board")
  targetDb: string;   // 대상 DB명
  meaning:  string;   // 관계의 의미 설명
}

export interface DbSemanticInfo {
  dataSourceId:  string;
  dataSourceUrl: string;
  purpose:       string;
  userTerms:     string[];
  properties:    Record<string, DbPropertyInfo>;
  statusFlow?:   {
    notStarted: string[];
    inProgress: string[];
    done:       string[];
  };
  relations: DbRelationInfo[];
}

export interface VocabularyEntry {
  type:       'status_filter' | 'category_filter' | 'person' | 'item_alias' | 'db_alias';
  resolves_to: string;
  context?:   string;
}

export interface SubPageSemanticInfo {
  pageId:          string;
  purpose:         string;
  userTerms:       string[];
  contentType:     'document' | 'database_container' | 'reference' | 'empty';
  childDatabases?: string[];   // 하위 DB 이름 목록 (있을 때만)
}

export interface SemanticMap {
  projectName:     string;
  databases:       Record<string, DbSemanticInfo>;
  vocabulary:      Record<string, VocabularyEntry>;
  members:         Record<string, { aliases: string[] }>;
  subPages:        Record<string, SubPageSemanticInfo>;
  _structureHash?: string;
}

// ── Haiku 호출 헬퍼 ────────────────────────────────────────────────

async function callHaiku(
  client:    Anthropic,
  prompt:    string,
  maxTokens: number = 4096,
): Promise<string> {
  const response = await client.messages.create({
    model:      MODEL,
    max_tokens: maxTokens,
    messages:   [{ role: 'user', content: prompt }],
  });
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

// ── 샘플 아이템 포맷팅 ─────────────────────────────────────────────

function formatSampleItems(
  structure:   PageStructure,
  sampleItems: Map<string, unknown[]>,
): string {
  const lines: string[] = [];
  for (const db of structure.databases) {
    const samples =
      sampleItems.get(db.databaseId) ??
      sampleItems.get(db.name) ??
      [];
    if (samples.length > 0) {
      lines.push(`[${db.name}]`);
      lines.push(JSON.stringify(samples.slice(0, 5)));
    }
  }
  return lines.join('\n');
}

// ── person 이름 수집 ──────────────────────────────────────────────

function collectPersonNames(
  structure:   PageStructure,
  sampleItems: Map<string, unknown[]>,
): string[] {
  const names = new Set<string>();
  for (const db of structure.databases) {
    const samples = sampleItems.get(db.databaseId) ?? sampleItems.get(db.name) ?? [];
    for (const item of samples) {
      if (!item || typeof item !== 'object') continue;
      for (const val of Object.values(item as Record<string, unknown>)) {
        if (Array.isArray(val)) {
          val.forEach((v) => { if (typeof v === 'string') names.add(v); });
        }
      }
    }
  }
  return [...names];
}

// ── 빈 SemanticMap 팩토리 ─────────────────────────────────────────

function emptyMap(projectName: string): SemanticMap {
  return {
    projectName,
    databases:  {},
    vocabulary: {},
    members:    {},
    subPages:   {},
  };
}

// ── Phase A 데이터로 ID 보강 ──────────────────────────────────────

function enrichWithPhaseAData(map: SemanticMap, structure: PageStructure): void {
  // DB에 dataSourceId/dataSourceUrl 채움
  for (const db of structure.databases) {
    const entry = map.databases[db.name];
    if (entry) {
      if (!entry.dataSourceId)  entry.dataSourceId  = db.dataSourceId;
      if (!entry.dataSourceUrl) entry.dataSourceUrl = db.dataSourceUrl;
    }
  }

  // 하위 페이지에 pageId + childDatabases 채움
  for (const subPage of structure.subPages) {
    const entry = map.subPages[subPage.title];
    if (entry) {
      if (!entry.pageId) entry.pageId = subPage.pageId;
      if (!entry.childDatabases && subPage.childDatabases?.length) {
        entry.childDatabases = subPage.childDatabases.map((d) => d.name);
      }
    }
  }
}

// ── Phase A 폴백 맵 생성 ──────────────────────────────────────────

export function buildFallbackSemanticMap(structure: PageStructure): SemanticMap {
  const map = emptyMap(structure.parentTitle);

  for (const db of structure.databases) {
    const dbEntry: DbSemanticInfo = {
      dataSourceId:  db.dataSourceId,
      dataSourceUrl: db.dataSourceUrl,
      purpose:       '',
      userTerms:     [db.name],
      properties:    {},
      relations:     [],
    };

    // status 그룹 자동 추출
    for (const prop of db.properties) {
      if (prop.groups) {
        dbEntry.statusFlow = {
          notStarted: prop.groups.to_do       ?? [],
          inProgress: prop.groups.in_progress ?? [],
          done:       prop.groups.complete    ?? [],
        };
        break;  // 첫 번째 status 속성만
      }
    }

    map.databases[db.name] = dbEntry;
  }

  for (const subPage of structure.subPages) {
    map.subPages[subPage.title] = {
      pageId:      subPage.pageId,
      purpose:     '',
      userTerms:   [subPage.title],
      contentType: subPage.childDatabases?.length ? 'database_container' : 'document',
      ...(subPage.childDatabases?.length
        ? { childDatabases: subPage.childDatabases.map((d) => d.name) }
        : {}),
    };
  }

  return map;
}

// ── 응답 정규화 ────────────────────────────────────────────────────

function normalizeResponse(
  raw:         Record<string, unknown>,
  structure:   PageStructure,
): SemanticMap {
  const map = emptyMap(
    typeof raw['projectName'] === 'string' ? raw['projectName'] : structure.parentTitle,
  );

  // dataSourceId/Url 룩업 테이블 (DB명 → DatabaseSchema)
  const dbByName = new Map(structure.databases.map((d) => [d.name, d]));

  // 정규화된 이름 → 원본 이름 매핑 (Haiku가 약간 다른 이름을 사용하는 경우 보정)
  const normName = (s: string) => s.normalize('NFC').toLowerCase().replace(/\s+/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  const normToOriginal = new Map(structure.databases.map((d) => [normName(d.name), d.name]));

  // ── databases ─────────────────────────────────────────────────
  if (raw['databases'] && typeof raw['databases'] === 'object') {
    const dbs = raw['databases'] as Record<string, unknown>;

    for (const [rawDbName, info] of Object.entries(dbs)) {
      if (!info || typeof info !== 'object') continue;
      const d   = info as Record<string, unknown>;

      // Haiku가 반환한 키가 PageStructure와 다를 수 있음 → 정규화 매칭으로 보정
      let ref = dbByName.get(rawDbName);
      let dbName = rawDbName;
      if (!ref) {
        const canonical = normToOriginal.get(normName(rawDbName));
        if (canonical) {
          ref    = dbByName.get(canonical)!;
          dbName = canonical;
          console.log(`[semantic-mapper] DB명 보정: "${rawDbName}" → "${canonical}"`);
        }
      }

      const dbInfo: DbSemanticInfo = {
        dataSourceId:  typeof d['dataSourceId'] === 'string'
          ? d['dataSourceId']
          : (ref?.dataSourceId ?? ''),
        dataSourceUrl: typeof d['dataSourceUrl'] === 'string'
          ? d['dataSourceUrl']
          : (ref?.dataSourceUrl ?? ''),
        purpose:       typeof d['purpose']   === 'string' ? d['purpose']   : '',
        userTerms:     Array.isArray(d['userTerms'])
          ? (d['userTerms'] as unknown[]).map(String)
          : [],
        properties:    {},
        relations:     [],
      };

      // properties
      if (d['properties'] && typeof d['properties'] === 'object') {
        const props = d['properties'] as Record<string, unknown>;
        for (const [pname, pinfo] of Object.entries(props)) {
          if (!pinfo || typeof pinfo !== 'object') continue;
          const p = pinfo as Record<string, unknown>;
          const entry: DbPropertyInfo = {
            type: typeof p['type'] === 'string' ? p['type'] : 'unknown',
            role: typeof p['role'] === 'string' ? p['role'] : 'description',
          };
          if (Array.isArray(p['userTerms'])) {
            entry.userTerms = (p['userTerms'] as unknown[]).map(String);
          }
          dbInfo.properties[pname] = entry;
        }
      }

      // statusFlow
      if (d['statusFlow'] && typeof d['statusFlow'] === 'object') {
        const sf = d['statusFlow'] as Record<string, unknown>;
        dbInfo.statusFlow = {
          notStarted: Array.isArray(sf['notStarted']) ? (sf['notStarted'] as unknown[]).map(String) : [],
          inProgress: Array.isArray(sf['inProgress']) ? (sf['inProgress'] as unknown[]).map(String) : [],
          done:       Array.isArray(sf['done'])       ? (sf['done']       as unknown[]).map(String) : [],
        };
      }

      // relations
      if (Array.isArray(d['relations'])) {
        for (const rel of d['relations'] as unknown[]) {
          if (!rel || typeof rel !== 'object') continue;
          const r = rel as Record<string, unknown>;
          if (typeof r['property'] === 'string' && typeof r['targetDb'] === 'string') {
            dbInfo.relations.push({
              property: r['property'],
              targetDb: r['targetDb'],
              meaning:  typeof r['meaning'] === 'string' ? r['meaning'] : '',
            });
          }
        }
      }

      map.databases[dbName] = dbInfo;
    }
  }

  // ── vocabulary ────────────────────────────────────────────────
  if (raw['vocabulary'] && typeof raw['vocabulary'] === 'object') {
    const vocab = raw['vocabulary'] as Record<string, unknown>;
    const VALID_TYPES = new Set([
      'status_filter', 'category_filter', 'person', 'item_alias', 'db_alias',
    ]);
    for (const [term, entry] of Object.entries(vocab)) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const type = typeof e['type'] === 'string' && VALID_TYPES.has(e['type'])
        ? e['type'] as VocabularyEntry['type']
        : 'item_alias';
      const ve: VocabularyEntry = {
        type,
        resolves_to: typeof e['resolves_to'] === 'string' ? e['resolves_to'] : '',
      };
      if (typeof e['context'] === 'string') ve.context = e['context'];
      if (ve.resolves_to) map.vocabulary[term] = ve;
    }
  }

  // ── members ───────────────────────────────────────────────────
  if (raw['members'] && typeof raw['members'] === 'object' && !Array.isArray(raw['members'])) {
    const mems = raw['members'] as Record<string, unknown>;
    for (const [name, info] of Object.entries(mems)) {
      if (!info || typeof info !== 'object') continue;
      const m = info as Record<string, unknown>;
      map.members[name] = {
        aliases: Array.isArray(m['aliases'])
          ? (m['aliases'] as unknown[]).map(String)
          : [],
      };
    }
  }

  // ── subPages ──────────────────────────────────────────────────
  if (raw['subPages'] && typeof raw['subPages'] === 'object' && !Array.isArray(raw['subPages'])) {
    const pages = raw['subPages'] as Record<string, unknown>;
    const VALID_CONTENT_TYPES = new Set(['document', 'database_container', 'reference', 'empty']);

    for (const [pageName, info] of Object.entries(pages)) {
      if (!info || typeof info !== 'object') continue;
      const p = info as Record<string, unknown>;

      const contentType = typeof p['contentType'] === 'string' && VALID_CONTENT_TYPES.has(p['contentType'])
        ? p['contentType'] as SubPageSemanticInfo['contentType']
        : 'document';

      const entry: SubPageSemanticInfo = {
        pageId:      typeof p['pageId']  === 'string' ? p['pageId']  : '',
        purpose:     typeof p['purpose'] === 'string' ? p['purpose'] : '',
        userTerms:   Array.isArray(p['userTerms']) ? (p['userTerms'] as unknown[]).map(String) : [],
        contentType,
      };

      if (Array.isArray(p['childDatabases']) && p['childDatabases'].length > 0) {
        entry.childDatabases = (p['childDatabases'] as unknown[]).map(String);
      }

      // pageId가 없으면 structure에서 보완 (AI가 생략한 경우)
      if (!entry.pageId) {
        const match = structure.subPages.find((sp) => sp.title === pageName);
        if (match) entry.pageId = match.pageId;
      }

      if (entry.pageId) map.subPages[pageName] = entry;
    }
  }

  return map;
}

// ── 메인: SemanticMap 생성 (2회 호출) ─────────────────────────────
//
// 요청 1: DB 분석 (databases)
// 요청 2: 용어 사전 + 팀원 + 하위 페이지 (vocabulary, members, subPages)
// → 합성 후 Phase A ID로 보강

export async function generateSemanticMap(
  structure:   PageStructure,
  sampleItems: Map<string, unknown[]>,
): Promise<SemanticMap> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client    = new Anthropic({ apiKey });
  const dbCount   = structure.databases.length;
  const personNames = collectPersonNames(structure, sampleItems);

  console.log(`[semantic-mapper] "${structure.parentTitle}" 분석 시작 (DB ${dbCount}개, 2단계)`);

  // ── 요청 1: DB 분석 ─────────────────────────────────────────────

  const dbPrompt = `아래 SQL 스키마와 샘플 데이터를 보고 각 DB를 분석하라.

## DB 스키마
${structure.databases.map((db) => db.sqlDefinition).join('\n\n')}

## 샘플 데이터
${formatSampleItems(structure, sampleItems) || '(없음)'}

각 DB에 대해 아래 필드를 채워라:
- purpose: DB의 용도 (10자 이내)
- userTerms: 유저가 부를 수 있는 별칭 (최대 3개)
- properties: 각 속성의 type + role (title/lifecycle/category/assignee/timeline/parent/score/description/metric 중 택1)
- statusFlow: status 속성이 있으면 { notStarted, inProgress, done } 그룹
- relations: relation 속성이 있으면 [{ property, targetDb, meaning }]

dataSourceId, dataSourceUrl은 생략하라 (서버가 채운다).

순수 JSON만 반환. 코드 펜스 금지. { 로 시작 } 로 끝.
형식: { "databases": { "DB명": { "purpose": "...", "userTerms": [...], "properties": {...}, "statusFlow": {...}, "relations": [...] } } }`;

  let dbResult: Record<string, unknown> | null = null;
  try {
    const raw1 = await callHaiku(client, dbPrompt, 4096);
    dbResult   = extractJson(raw1);
    if (!dbResult) console.warn(`[semantic-mapper] 요청 1 JSON 추출 실패, 원본:\n${raw1.substring(0, 200)}`);
  } catch (err) {
    console.warn('[semantic-mapper] 요청 1(DB 분석) 오류:', err);
  }

  // 요청 1 실패 → Phase A 폴백
  const dbsFromResult = dbResult?.['databases'];
  if (!dbsFromResult || typeof dbsFromResult !== 'object' || Object.keys(dbsFromResult).length === 0) {
    console.warn('[semantic-mapper] 요청 1(DB 분석) 실패 — Phase A 폴백');
    return buildFallbackSemanticMap(structure);
  }

  console.log(
    `[semantic-mapper] 요청 1/2: DB 분석 완료 (${Object.keys(dbsFromResult as object).length}개 DB)`,
  );

  // ── 요청 2: 용어 사전 + 팀원 + 하위 페이지 ────────────────────────

  const statusOptions = structure.databases.flatMap((db) =>
    db.properties
      .filter((p) => p.options && p.options.length > 0)
      .map((p) => `${db.name}.${p.name}: [${p.options!.join(', ')}]`),
  );

  const vocabPrompt = `프로젝트 "${structure.parentTitle}"의 용어 사전을 생성하라.

DB 목록: ${structure.databases.map((d) => d.name).join(', ')}

상태/선택 옵션:
${statusOptions.join('\n') || '(없음)'}

팀원: ${personNames.join(', ') || '(없음)'}

하위 페이지:
${structure.subPages.map((p) => {
  const dbInfo = p.childDatabases?.length ? `DB ${p.childDatabases.length}개 포함` : (p.contentPreview ? '문서' : '비어있음');
  return `- ${p.icon ?? ''} ${p.title} (${dbInfo})`;
}).join('\n') || '(없음)'}

생성할 것:
1. vocabulary: 유저가 쓸 수 있는 자연어 표현 → 실제 값 매핑
   - 상태 필터: "미완료", "끝난", "진행중인" 등
   - 카테고리: 선택 옵션의 변형
   - 숫자 약칭: "1차", "2차" 등 (스프린트/이터레이션 이름에서 추론)
   - DB 별칭: "할일"→"백로그" 등
2. members: 각 팀원의 aliases (이름 축약형, 닉네임)
3. subPages: 각 하위 페이지의 purpose, userTerms, contentType

pageId, childDatabases는 생략하라 (서버가 채운다).

순수 JSON만 반환. 코드 펜스 금지.
형식:
{
  "vocabulary": { "자연어표현": { "type": "status_filter|category_filter|person|item_alias|db_alias", "resolves_to": "값", "context": "DB명|all_dbs" } },
  "members": { "실제이름": { "aliases": ["별칭1", "별칭2"] } },
  "subPages": { "페이지명": { "purpose": "...", "userTerms": [...], "contentType": "document|database_container|reference|empty" } }
}`;

  let vocabResult: Record<string, unknown> | null = null;
  try {
    const raw2 = await callHaiku(client, vocabPrompt, 4096);
    vocabResult = extractJson(raw2);
    if (!vocabResult) console.warn(`[semantic-mapper] 요청 2 JSON 추출 실패, 원본:\n${raw2.substring(0, 200)}`);
  } catch (err) {
    console.warn('[semantic-mapper] 요청 2(용어 사전) 오류:', err);
  }

  if (!vocabResult) {
    console.warn('[semantic-mapper] 요청 2(용어 사전) 실패 — vocabulary 비어있음');
  } else {
    const vocabCount = Object.keys((vocabResult['vocabulary'] as object | undefined) ?? {}).length;
    const memberCount = Object.keys((vocabResult['members'] as object | undefined) ?? {}).length;
    const subPageCount = Object.keys((vocabResult['subPages'] as object | undefined) ?? {}).length;
    console.log(
      `[semantic-mapper] 요청 2/2: 용어 사전 완료` +
      ` (${vocabCount}개 어휘, ${memberCount}명 팀원, ${subPageCount}개 하위 페이지)`,
    );
  }

  // ── 합성 ─────────────────────────────────────────────────────────

  const merged: Record<string, unknown> = {
    projectName: structure.parentTitle,
    databases:   dbResult!['databases'],
    vocabulary:  vocabResult?.['vocabulary'] ?? {},
    members:     vocabResult?.['members']    ?? {},
    subPages:    vocabResult?.['subPages']   ?? {},
  };

  const map = normalizeResponse(merged, structure);

  // Phase A ID 보강
  enrichWithPhaseAData(map, structure);

  console.log(
    `[semantic-mapper] 완료: DB ${Object.keys(map.databases).length}개,` +
    ` 하위페이지 ${Object.keys(map.subPages).length}개,` +
    ` 어휘 ${Object.keys(map.vocabulary).length}개,` +
    ` 팀원 ${Object.keys(map.members).length}명`,
  );

  return map;
}
