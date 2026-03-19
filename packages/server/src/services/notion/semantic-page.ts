import { notionFetch } from './client.js';
import { createPageWithMarkdown, replacePageMarkdown } from './pages.js';
import type { SemanticMap } from '../ai/semantic-mapper.js';
import type { PageStructure } from './schema-parser.js';
import type { ItemIndex, IndexedItem } from './item-index.js';

// ── 상수 ──────────────────────────────────────────────────────────

const PAGE_TITLE = 'AI Semantic Map (auto-generated)';

// ── 구조 해시 ─────────────────────────────────────────────────────

/**
 * PageStructure → 결정론적 해시 문자열
 * DB 이름 + 속성명:타입을 정렬하여 직렬화
 * 스키마 변경 감지에 사용 (캐시 무효화 트리거)
 */
export function hashStructure(structure: PageStructure): string {
  const parts = structure.databases
    .map((db) => {
      const props = db.properties
        .map((p) => `${p.name}:${p.type}`)
        .sort()
        .join(',');
      return `${db.name}[${props}]`;
    })
    .sort()
    .join('|');
  return parts;
}

// ── 기존 페이지 검색 ──────────────────────────────────────────────

interface BlockChild {
  id:         string;
  type:       string;
  child_page?: { title: string };
  in_trash?:  boolean;
}

/**
 * parentPageId의 block children 중 제목이 PAGE_TITLE인 child_page 반환
 * /search API 대신 block children을 사용 (권한 범위 최소화)
 */
export async function findExistingSemanticPage(
  parentPageId: string,
): Promise<string | null> {
  try {
    const res = await notionFetch<{ results: BlockChild[] }>(
      `/blocks/${parentPageId}/children?page_size=100`,
    );
    const page = res.results.find(
      (b) =>
        b.type === 'child_page' &&
        !b.in_trash &&
        b.child_page?.title === PAGE_TITLE,
    );
    return page?.id ?? null;
  } catch {
    return null;
  }
}

// ── 마크다운 빌더 ─────────────────────────────────────────────────

/**
 * 풍부한 시맨틱 맵 마크다운 생성
 * Phase C 완료 후 호출 — 모든 데이터가 확정된 상태
 */
export function buildSemanticMapMarkdown(
  map:        SemanticMap,
  structure:  PageStructure,
  itemIndex?: ItemIndex | null,
): string {
  const lines: string[] = [];
  const now = new Date().toISOString();

  lines.push(`> AI Meeting Notes가 자동 생성 — ${now.split('T')[0]}`);
  lines.push('');

  // ═══ 프로젝트 개요 ═══════════════════════════════════════════════
  lines.push('## 프로젝트 개요');
  lines.push(`**이름**: ${map.projectName}`);
  lines.push(`**DB**: ${Object.keys(map.databases).length}개`);
  lines.push(`**하위 페이지**: ${Object.keys(map.subPages ?? {}).length}개`);
  lines.push(`**용어 사전**: ${Object.keys(map.vocabulary ?? {}).length}개`);

  // temporal 총계
  if (itemIndex) {
    const allItems    = itemIndex.getAllItems();
    const staleCount  = allItems.filter((i) => i.temporal?.isStale).length;
    const recentCount = allItems.filter((i) => i.temporal?.isRecent).length;
    const totalCount  = allItems.length;
    if (totalCount > 0) {
      lines.push(`**총 항목**: ${totalCount}개`);
      if (staleCount > 0)  lines.push(`**⚠️ 정체 항목**: ${staleCount}개 (14일+ 미진행)`);
      if (recentCount > 0) lines.push(`**🆕 최근 추가**: ${recentCount}개 (3일 이내)`);
    }
  }
  lines.push('');

  // ═══ DB 관계 구조 ═══════════════════════════════════════════════
  lines.push('---');
  lines.push('## DB 관계 구조');
  lines.push('');

  const dbsWithRelations = new Set<string>();
  for (const [dbName, dbInfo] of Object.entries(map.databases)) {
    if (dbInfo.relations?.length) {
      for (const rel of dbInfo.relations) {
        lines.push(`- **${dbName}** →(\`${rel.property}\`)→ **${rel.targetDb}**: ${rel.meaning || '관계'}`);
        dbsWithRelations.add(dbName);
        dbsWithRelations.add(rel.targetDb);
      }
    }
  }

  // relation이 없는 독립 DB 표시
  const noRelationDbs = Object.keys(map.databases)
    .filter((name) => !dbsWithRelations.has(name));
  if (noRelationDbs.length > 0) {
    lines.push(`- **${noRelationDbs.join('**, **')}**: 독립 DB`);
  }
  lines.push('');

  // ═══ DB 상세 ════════════════════════════════════════════════════
  lines.push('---');
  lines.push('## DB 상세');
  lines.push('');

  for (const [dbName, dbInfo] of Object.entries(map.databases)) {
    lines.push(`### ${dbName}`);
    lines.push(`**목적**: ${dbInfo.purpose || '(없음)'}`);
    if (dbInfo.userTerms?.length) {
      lines.push(`**별칭**: ${dbInfo.userTerms.join(', ')}`);
    }

    // statusFlow — enrichment된 실제 값
    if (dbInfo.statusFlow) {
      const ns = dbInfo.statusFlow.notStarted?.join(', ') || '—';
      const ip = dbInfo.statusFlow.inProgress?.join(', ') || '—';
      const dn = dbInfo.statusFlow.done?.join(', ') || '—';
      if (ns !== '—' || ip !== '—' || dn !== '—') {
        lines.push('**상태 흐름**:');
        lines.push(`- 시작 전: ${ns}`);
        lines.push(`- 진행 중: ${ip}`);
        lines.push(`- 완료: ${dn}`);
      }
    }

    // 속성 목록 (인라인)
    const structDb = structure.databases.find((d) => d.name === dbName);
    if (structDb?.properties?.length) {
      const propList = structDb.properties
        .map((p) => `${p.name}(${p.type})`)
        .join(', ');
      lines.push(`**속성**: ${propList}`);
    }

    // 관계
    if (dbInfo.relations?.length) {
      lines.push('**관계**:');
      for (const rel of dbInfo.relations) {
        lines.push(`- \`${rel.property}\` → ${rel.targetDb}: ${rel.meaning || ''}`);
      }
    }

    // temporal 통계 (이 DB의 항목들)
    if (itemIndex) {
      const dbItems = itemIndex.getAll(dbName);
      if (dbItems.length > 0) {
        const dbStale  = dbItems.filter((i) => i.temporal?.isStale).length;
        const dbRecent = dbItems.filter((i) => i.temporal?.isRecent).length;
        lines.push(`**항목**: ${dbItems.length}개`);
        if (dbStale > 0)  lines.push(`  - ⚠️ 정체: ${dbStale}건`);
        if (dbRecent > 0) lines.push(`  - 🆕 최근: ${dbRecent}건`);

        // 상태별 분포
        const statusGroups = buildStatusDistribution(dbItems);
        if (Object.keys(statusGroups).length > 1) {
          const dist = Object.entries(statusGroups)
            .map(([s, c]) => `${s}: ${c}`)
            .join(' | ');
          lines.push(`  - 분포: ${dist}`);
        }
      }
    }

    lines.push('');
  }

  // ═══ 하위 페이지 상세 ═══════════════════════════════════════════
  const subPageEntries = Object.entries(map.subPages ?? {});
  if (subPageEntries.length) {
    lines.push('---');
    lines.push('## 하위 페이지');
    lines.push('');

    for (const [pageName, pageInfo] of subPageEntries) {
      const icon = pageInfo.contentType === 'database_container' ? '🗄️' :
                   pageInfo.contentType === 'document' ? '📄' :
                   pageInfo.contentType === 'empty' ? '📝' : '📁';

      lines.push(`### ${icon} ${pageName}`);
      lines.push(`**목적**: ${pageInfo.purpose || '(없음)'}`);
      if (pageInfo.userTerms?.length) {
        lines.push(`**별칭**: ${pageInfo.userTerms.join(', ')}`);
      }
      lines.push(`**타입**: ${pageInfo.contentType || 'unknown'}`);

      // child DB 스키마 + 항목 수
      if (pageInfo.childDatabases?.length) {
        lines.push('**포함된 DB**:');
        for (const childDbName of pageInfo.childDatabases) {
          // structure에서 child DB 스키마 찾기
          const subPage = structure.subPages?.find((sp) => sp.title === pageName);
          const childDb = subPage?.childDatabases?.find((cd) => cd.name === childDbName);
          if (childDb?.properties?.length) {
            const propList = childDb.properties
              .map((p) => `${p.name}(${p.type})`)
              .join(', ');
            lines.push(`  - **${childDbName}**: ${propList}`);
          } else {
            lines.push(`  - **${childDbName}**`);
          }

          // child DB 항목 수
          if (itemIndex) {
            const childItems = itemIndex.getAll(childDbName);
            if (childItems.length > 0) {
              lines.push(`    - ${childItems.length}개 항목`);
            }
          }
        }
      }

      lines.push('');
    }
  }

  // ═══ 용어 사전 (타입별 그룹화) ══════════════════════════════════
  const vocabEntries = Object.entries(map.vocabulary ?? {});
  if (vocabEntries.length) {
    lines.push('---');
    lines.push(`## 용어 사전 (${vocabEntries.length}개)`);
    lines.push('');

    // 타입별 그룹화
    const vocabByType: Record<string, Array<[string, typeof vocabEntries[0][1]]>> = {};
    for (const [term, info] of vocabEntries) {
      const type = info.type || 'other';
      if (!vocabByType[type]) vocabByType[type] = [];
      vocabByType[type].push([term, info]);
    }

    const typeLabels: Record<string, string> = {
      status_filter:   '상태 필터',
      category_filter: '카테고리 필터',
      item_alias:      '항목 별칭',
      db_alias:        'DB 별칭',
    };

    for (const [type, entries] of Object.entries(vocabByType)) {
      lines.push(`**${typeLabels[type] || type}**`);
      for (const [term, info] of entries) {
        const ctx = info.context ? ` _(${info.context})_` : '';
        lines.push(`- "${term}" → ${info.resolves_to || '(없음)'}${ctx}`);
      }
      lines.push('');
    }
  }

  // ═══ 팀원 ══════════════════════════════════════════════════════
  const memberEntries = Object.entries(map.members ?? {});
  if (memberEntries.length) {
    lines.push('---');
    lines.push(`## 팀원 (${memberEntries.length})`);
    lines.push(`| 이름 | 별칭 |`);
    lines.push(`| --- | --- |`);
    for (const [name, info] of memberEntries) {
      const aliases = info.aliases?.length ? info.aliases.join(', ') : '—';
      lines.push(`| ${name} | ${aliases} |`);
    }
    lines.push('');
  }

  // ═══ 시간 통계 테이블 ═══════════════════════════════════════════
  if (itemIndex) {
    const dbNames = itemIndex.getDbNames();
    const statsRows: string[] = [];

    for (const dbName of dbNames) {
      const items       = itemIndex.getAll(dbName);
      if (items.length === 0) continue;
      const staleCount  = items.filter((i) => i.temporal?.isStale).length;
      const recentCount = items.filter((i) => i.temporal?.isRecent).length;
      const withAge     = items.filter((i) => i.temporal);
      const avgAge      = withAge.length > 0
        ? withAge.reduce((sum, i) => sum + i.temporal!.ageInDays, 0) / withAge.length
        : 0;

      statsRows.push(
        `| ${dbName} | ${items.length} | ` +
        `${staleCount > 0 ? `⚠️ ${staleCount}` : '0'} | ` +
        `${recentCount > 0 ? `🆕 ${recentCount}` : '0'} | ` +
        `${avgAge.toFixed(1)} |`,
      );
    }

    if (statsRows.length) {
      lines.push('---');
      lines.push('## 시간 통계');
      lines.push(`| DB | 항목 수 | 정체 | 최근 | 평균 경과일 |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: |`);
      lines.push(...statsRows);
      lines.push('');
    }
  }

  // ═══ 푸터 ══════════════════════════════════════════════════════
  lines.push('---');
  if (map._structureHash) {
    lines.push(`_structureHash: \`${map._structureHash}\`_`);
  }

  return lines.join('\n');
}

// ── 상태 분포 헬퍼 ────────────────────────────────────────────────

function buildStatusDistribution(items: IndexedItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    // "상태" 속성 또는 status/select 타입 속성 찾기
    const status = item.properties['상태'] ?? item.properties['Status'] ?? '(없음)';
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

// ── 공개 API ──────────────────────────────────────────────────────

/**
 * SemanticMap을 Notion 하위 페이지에 저장 (생성 또는 갱신)
 * Phase C 완료 후 호출 — 모든 데이터가 확정된 시점
 * @returns 저장된 페이지 ID, 실패 시 null
 */
export async function saveSemanticMapToNotion(
  parentPageId: string,
  map:          SemanticMap,
  structure:    PageStructure,
  itemIndex?:   ItemIndex | null,
): Promise<string | null> {
  // statusFlow 포함 여부 검증 로그
  const dbsWithFlow = Object.entries(map.databases)
    .filter(([, db]) => db.statusFlow && (db.statusFlow.notStarted.length + db.statusFlow.inProgress.length + db.statusFlow.done.length) > 0)
    .map(([name, db]) => `${name}=[${[...db.statusFlow!.notStarted, ...db.statusFlow!.inProgress, ...db.statusFlow!.done].join(', ')}]`);
  if (dbsWithFlow.length) {
    console.log(`[semantic-page] statusFlow 포함: ${dbsWithFlow.join(', ')}`);
  }

  const markdown = buildSemanticMapMarkdown(map, structure, itemIndex);
  const itemCount = itemIndex?.getAllItems().length ?? 0;

  try {
    const existingId = await findExistingSemanticPage(parentPageId);

    if (existingId) {
      await replacePageMarkdown(existingId, markdown);
      console.log(`[semantic-page] 갱신: ${existingId} (항목: ${itemCount}개)`);
      return existingId;
    } else {
      const newPage = await createPageWithMarkdown(parentPageId, PAGE_TITLE, markdown);
      console.log(`[semantic-page] 생성: ${newPage.id} (항목: ${itemCount}개)`);
      return newPage.id;
    }
  } catch (err) {
    console.warn(`[semantic-page] 저장 실패 (non-critical): ${String(err)}`);
    return null;
  }
}
