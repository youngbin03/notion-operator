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
  projectName: string;
  databases:   Record<string, DbSemanticInfo>;
  vocabulary:  Record<string, VocabularyEntry>;
  members:     Record<string, { aliases: string[] }>;
  subPages:    Record<string, SubPageSemanticInfo>;
}

// ── 시스템 프롬프트 ────────────────────────────────────────────────

const SYSTEM_PROMPT = `너는 Notion 워크스페이스 분석기다.
아래 SQL 스키마와 샘플 데이터를 보고,
이 워크스페이스의 구조를 분석하여 시맨틱 맵을 JSON으로 생성하라.

규칙:
1. DB 이름이나 속성 이름에 대한 가정을 하지 마라. 실제 데이터에서 의미를 추론하라.
2. 유저가 대화에서 이 DB를 언급할 때 쓸 수 있는 용어를 추론하라.
3. DB 간 relation이 있으면 그 관계의 의미를 설명하라.
4. status 속성의 흐름(to_do → in_progress → complete)을 해석하라.
5. "미완료", "끝난", "진행중인" 같은 자연어 표현이 어떤 상태 옵션에 매핑되는지 정리하라.
6. 숫자 약칭("2차", "3차")이 어떤 항목을 가리킬 수 있는지 추론하라.

반드시 아래 JSON 형식만 반환하라.
{ 로 시작하고 } 로 끝나는 순수 JSON만 출력하라.
코드 펜스(\`\`\`)를 절대 사용하지 마라. 설명 텍스트를 포함하지 마라.`;

// ── 유저 메시지 빌더 ───────────────────────────────────────────────

function buildUserMessage(
  structure:   PageStructure,
  sampleItems: Map<string, unknown[]>,
): string {
  const lines: string[] = [];

  lines.push(`프로젝트: ${structure.parentTitle}`);
  lines.push('');

  for (const db of structure.databases) {
    lines.push(db.sqlDefinition);
    lines.push('');

    const samples =
      sampleItems.get(db.databaseId) ??
      sampleItems.get(db.name) ??
      [];
    if (samples.length > 0) {
      lines.push(`샘플 데이터 (${db.name}):`);
      lines.push(JSON.stringify(samples.slice(0, 5)));
      lines.push('');
    }
  }

  // 팀원: person 속성 샘플에서 수집한 이름이 있으면 포함
  const personNames = new Set<string>();
  for (const db of structure.databases) {
    const samples = sampleItems.get(db.databaseId) ?? sampleItems.get(db.name) ?? [];
    for (const item of samples) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      for (const [, val] of Object.entries(record)) {
        if (Array.isArray(val)) {
          val.forEach((v) => { if (typeof v === 'string') personNames.add(v); });
        }
      }
    }
  }

  if (personNames.size > 0) {
    lines.push(`팀원: ${[...personNames].join(', ')}`);
  }

  // 하위 페이지 정보 (딥 인덱싱 결과)
  if (structure.subPages.length > 0) {
    lines.push('');
    lines.push('하위 페이지:');
    for (const sp of structure.subPages) {
      const icon  = sp.icon ? `${sp.icon} ` : '';
      const dbStr = sp.childDatabases?.length
        ? ` — 하위 DB: ${sp.childDatabases.map((d) => `"${d.name}"`).join(', ')}`
        : '';
      const preview = sp.contentPreview
        ? `\n  미리보기: "${sp.contentPreview}"`
        : '';
      lines.push(`- ${icon}${sp.title} (pageId: ${sp.pageId})${dbStr}${preview}`);
    }
  }

  return lines.join('\n');
}

// ── 출력 형식 예시 (프롬프트에 주입) ─────────────────────────────
//
// 별도 유저 메시지 끝에 스키마 힌트를 추가한다.

const OUTPUT_SCHEMA_HINT = `
출력 JSON 형식:
{
  "projectName": "프로젝트명",
  "databases": {
    "DB명": {
      "dataSourceId": "...",
      "dataSourceUrl": "collection://...",
      "purpose": "한 줄 목적",
      "userTerms": ["별칭1", "별칭2"],
      "properties": {
        "속성명": {
          "type": "title|status|select|multi_select|person|date|relation|number|...",
          "role": "title|lifecycle|category|assignee|timeline|parent|score|description|metric",
          "userTerms": ["호칭1"]
        }
      },
      "statusFlow": {
        "notStarted": ["상태값"],
        "inProgress": ["상태값"],
        "done": ["상태값"]
      },
      "relations": [
        { "property": "속성명", "targetDb": "대상DB명", "meaning": "관계 의미" }
      ]
    }
  },
  "vocabulary": {
    "자연어 표현": {
      "type": "status_filter|category_filter|person|item_alias|db_alias",
      "resolves_to": "실제 값 (예: !완료, 선택=프론트, 스프린트명)",
      "context": "적용 DB명 또는 all_dbs"
    }
  },
  "members": {
    "실제이름": { "aliases": ["성만", "이름만", "닉네임"] }
  },
  "subPages": {
    "페이지명": {
      "pageId": "...",
      "purpose": "이 페이지의 한 줄 목적",
      "userTerms": ["유저가 이 페이지를 언급할 때 쓸 표현들"],
      "contentType": "document|database_container|reference|empty",
      "childDatabases": ["하위 DB명 (있을 때만)"]
    }
  }
}`;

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

  // ── databases ─────────────────────────────────────────────────
  if (raw['databases'] && typeof raw['databases'] === 'object') {
    const dbs = raw['databases'] as Record<string, unknown>;

    for (const [dbName, info] of Object.entries(dbs)) {
      if (!info || typeof info !== 'object') continue;
      const d   = info as Record<string, unknown>;
      const ref = dbByName.get(dbName);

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

// ── 메인: SemanticMap 생성 ─────────────────────────────────────────
//
// Phase B: PageStructure(Phase A 결과) + DB별 샘플 5개 → Haiku 1회 → SemanticMap

export async function generateSemanticMap(
  structure:   PageStructure,
  sampleItems: Map<string, unknown[]>,
): Promise<SemanticMap> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client = new Anthropic({ apiKey });

  const userMessage = buildUserMessage(structure, sampleItems) + '\n' + OUTPUT_SCHEMA_HINT;
  console.log(`[semantic-mapper] "${structure.parentTitle}" 분석 시작 (DB ${structure.databases.length}개)`);

  try {
    const response = await client.messages.create({
      model:      MODEL,
      max_tokens: 4096,
      system:     SYSTEM_PROMPT,
      messages:   [{ role: 'user', content: userMessage }],
    });

    const raw = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const parsed = extractJson(raw);
    if (!parsed) {
      console.error(`[semantic-mapper] JSON 추출 실패, 원본:\n${raw.substring(0, 200)}`);
      return emptyMap(structure.parentTitle);
    }

    const map = normalizeResponse(parsed, structure);
    console.log(
      `[semantic-mapper] 완료: DB ${Object.keys(map.databases).length}개,` +
      ` 하위페이지 ${Object.keys(map.subPages).length}개,` +
      ` 어휘 ${Object.keys(map.vocabulary).length}개,` +
      ` 팀원 ${Object.keys(map.members).length}명`,
    );
    return map;
  } catch (err) {
    console.warn('[semantic-mapper] 오류 — 빈 맵 반환:', err);
    return emptyMap(structure.parentTitle);
  }
}
