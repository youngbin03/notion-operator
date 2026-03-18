/**
 * Knowledge Executor 통합 테스트
 *
 * 실행:
 *   NOTION_API_KEY=ntn_... ANTHROPIC_API_KEY=sk-ant-... \
 *     NOTION_TEST_MEETING_PAGE_ID=<회의록 페이지 ID> \
 *     pnpm --filter server tsx scripts/test-knowledge-executor.ts
 *
 * NOTE: 테스트 중 Notion 페이지 수정이 발생합니다.
 *       별도 테스트용 페이지를 사용하세요.
 */

import { loadProjectKnowledge } from '../src/services/notion/knowledge-loader.js';
import { KnowledgeExecutor }    from '../src/services/ai/knowledge-executor.js';
import type { ParsedCommand }   from '@notion-ai/shared';

// ── 환경변수 ──────────────────────────────────────────────────────

const PROJECT_PAGE_ID  = process.env['NOTION_TEST_PROJECT_PAGE_ID']
  ?? '2a55447f-39d4-805a-ae5e-e753a3ab92aa';
const MEETING_PAGE_ID  = process.env['NOTION_TEST_MEETING_PAGE_ID']
  ?? PROJECT_PAGE_ID; // fallback: 프로젝트 페이지에 직접 append

// ── 카운터 ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  [OK]   ${label}${detail ? ` — ${detail}` : ''}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

// ── 테스트 케이스 ─────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('=== Knowledge Executor 통합 테스트 ===\n');

  // 0. Knowledge 로드
  console.log('[0] ProjectKnowledge 로드...');
  const knowledge = await loadProjectKnowledge(PROJECT_PAGE_ID).catch((err) => {
    console.error('  Knowledge 로드 실패:', err);
    process.exit(1);
  });
  console.log(`    OK: ${knowledge.databases.length}개 DB, ${knowledge.teamMembers.length}명 팀원`);

  const executor = new KnowledgeExecutor(knowledge, MEETING_PAGE_ID);

  // ── 1. query_and_display ────────────────────────────────────────
  console.log('\n[1] query_and_display');
  const q1: ParsedCommand = {
    commandType:      'query_and_display',
    targetDb:         knowledge.databases[0]?.name ?? '백로그',
    filterConditions: [],
    displayFormat:    'table',
    confidence:       0.95,
    ambiguous:        false,
  };
  const r1 = await executor.execute(q1);
  check('query_and_display ok', r1.ok, r1.summary);
  if (!r1.ok) console.error('    error:', r1.error);

  // ── 2. summarize ────────────────────────────────────────────────
  console.log('\n[2] summarize');
  const q2: ParsedCommand = {
    commandType: 'summarize',
    scope:       {},
    groupBy:     knowledge.databases[0]?.schema.statusProp?.name,
    confidence:  0.9,
    ambiguous:   false,
  };
  const r2 = await executor.execute(q2);
  check('summarize ok', r2.ok, r2.summary);
  if (!r2.ok) console.error('    error:', r2.error);

  // ── 3. navigate ─────────────────────────────────────────────────
  console.log('\n[3] navigate');
  const firstPage = knowledge.subPages[0];
  if (firstPage) {
    const q3: ParsedCommand = {
      commandType:  'navigate',
      targetQuery:  firstPage.title,
      confidence:   0.9,
      ambiguous:    false,
    };
    const r3 = await executor.execute(q3);
    check('navigate ok', r3.ok, r3.summary);
    if (r3.detail) console.log(`    link: ${r3.detail}`);
  } else {
    console.log('  [SKIP] navigate — subPages 없음');
  }

  // ── 4. create_items ─────────────────────────────────────────────
  console.log('\n[4] create_items');
  const targetDb = knowledge.databases.find((d) => {
    const n = d.name.toLowerCase();
    return n.includes('백로그') || n.includes('action') || n.includes('task');
  }) ?? knowledge.databases[0];

  if (targetDb) {
    // defaultProperties: 관계 있는 경우 첫 번째 relation 대상으로 설정
    const defaultProps: Record<string, string> = {};
    if (targetDb.schema.statusProp?.options[0]) {
      defaultProps[targetDb.schema.statusProp.name] = targetDb.schema.statusProp.options[0];
    }

    const q4: ParsedCommand = {
      commandType:       'create_items',
      targetDb:          targetDb.name,
      items:             ['[테스트] Executor 검증 항목 A', '[테스트] Executor 검증 항목 B'],
      defaultProperties: Object.keys(defaultProps).length > 0 ? defaultProps : undefined,
      confidence:        0.9,
      ambiguous:         false,
    };
    const r4 = await executor.execute(q4);
    check('create_items ok', r4.ok, r4.summary);
    if (!r4.ok) console.error('    error:', r4.error);
  } else {
    console.log('  [SKIP] create_items — 적합한 DB 없음');
  }

  // ── 5. update_properties ────────────────────────────────────────
  console.log('\n[5] update_properties (상태 변경, 방금 생성한 항목)');
  // 방금 생성된 항목을 knowledge에서 찾을 수 없으므로 기존 항목을 사용
  const itemForUpdate = targetDb?.items[0];
  if (targetDb && itemForUpdate && targetDb.schema.statusProp?.options.length) {
    const newStatus = targetDb.schema.statusProp.options[0]!;
    const q5: ParsedCommand = {
      commandType: 'update_properties',
      targets: [{
        filter: { prop: targetDb.schema.titleProp, value: itemForUpdate.title },
        db:     targetDb.name,
      }],
      updates: [{ prop: targetDb.schema.statusProp.name, value: newStatus }],
      confidence: 0.85,
      ambiguous:  false,
    };
    const r5 = await executor.execute(q5);
    check('update_properties ok', r5.ok, r5.summary);
    if (!r5.ok) console.error('    error:', r5.error);
  } else {
    console.log('  [SKIP] update_properties — 항목 없음');
  }

  // ── 6. move_items ───────────────────────────────────────────────
  console.log('\n[6] move_items');
  // relation 속성이 있는 DB 탐색
  const dbWithRelation = knowledge.databases.find(
    (d) => d.schema.relationProps.length > 0 && d.items.length > 0,
  );
  if (dbWithRelation) {
    const relProp = dbWithRelation.schema.relationProps[0]!;
    const targetRelDb = knowledge.databases.find(
      (d) => d.databaseId === relProp.targetDatabaseId,
    );
    const targetRelItem = targetRelDb?.items[0];

    if (targetRelItem) {
      const sourceItem = dbWithRelation.items[0]!;
      const q6: ParsedCommand = {
        commandType:      'move_items',
        targetDb:         dbWithRelation.name,
        filterConditions: [{
          prop:  dbWithRelation.schema.titleProp,
          op:    'equals',
          value: sourceItem.title,
        }],
        targetRelation: {
          prop:  relProp.name,
          value: targetRelItem.title,
        },
        confidence: 0.85,
        ambiguous:  false,
      };
      const r6 = await executor.execute(q6);
      check('move_items ok', r6.ok, r6.summary);
      if (!r6.ok) console.error('    error:', r6.error);
    } else {
      console.log('  [SKIP] move_items — relation 대상 항목 없음');
    }
  } else {
    console.log('  [SKIP] move_items — relation 속성 있는 DB 없음');
  }

  // ── 결과 ──────────────────────────────────────────────────────
  console.log(`\n=== 결과: ${passed}/${passed + failed} 통과 ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[오류]', err);
  process.exit(1);
});
