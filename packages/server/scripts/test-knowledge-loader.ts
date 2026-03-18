/**
 * Knowledge Loader 테스트
 *
 * 실행:
 *   pnpm --filter server tsx scripts/test-knowledge-loader.ts
 *
 * 필요 환경변수 (.env):
 *   NOTION_API_KEY=secret_...
 */

import {
  loadProjectKnowledge,
  knowledgeToSnapshot,
} from '../src/services/notion/knowledge-loader.js';
import { buildKnowledgeContext } from '../src/services/ai/context-builder.js';
import { findMatchingItem } from '../src/services/notion/executor.js';

// ── 시연 대상 ────────────────────────────────────────────────────
const PROJECT_PAGE_ID = process.env['NOTION_TEST_PROJECT_PAGE_ID']
  ?? '2a55447f-39d4-805a-ae5e-e753a3ab92aa';

// ── 결과 카운터 ──────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  [OK] ${label}${detail ? ` — ${detail}` : ''}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

// ── 메인 ─────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('=== Knowledge Loader 테스트 ===');
  console.log(`대상: ${PROJECT_PAGE_ID}\n`);

  // 1. 로드
  console.log('[1] loadProjectKnowledge() 호출...');
  const knowledge = await loadProjectKnowledge(PROJECT_PAGE_ID);

  console.log(`\n[결과]`);
  console.log(`  프로젝트: ${knowledge.projectName}`);
  console.log(`  DB: ${knowledge.databases.length}개`);
  console.log(`  팀원: ${knowledge.teamMembers.length}명`);
  console.log(`  서브페이지: ${knowledge.subPages.length}개`);

  check('지식 로드 성공', !!knowledge.projectName);

  // 2. 스프린트 보드 검증
  console.log('\n[2] 스프린트 보드 DB 검증...');
  const sprintDb = knowledge.databases.find((d) =>
    d.name.replace(/\s/g, '').includes('스프린트') || d.name.toLowerCase().includes('sprint'),
  );

  check('스프린트 보드 DB 발견', !!sprintDb, sprintDb?.name ?? '없음');

  if (sprintDb) {
    check('스프린트 항목 로드', sprintDb.items.length > 0, `${sprintDb.items.length}개`);
    check('스프린트 data_source URL', sprintDb.dataSourceUrl.startsWith('collection://'));
    check('스프린트 status 스키마', !!sprintDb.schema.statusProp, sprintDb.schema.statusProp?.name);

    console.log('  항목:');
    for (const item of sprintDb.items) {
      console.log(`    - "${item.title}" | ${item.status ?? '-'}`);
    }
  }

  // 3. 백로그 + relation 해결 검증
  console.log('\n[3] 백로그 DB + relation 해결 검증...');
  const backlogDb = knowledge.databases.find((d) =>
    d.name.replace(/\s/g, '').includes('백로그') || d.name.toLowerCase().includes('backlog'),
  );

  check('백로그 DB 발견', !!backlogDb, backlogDb?.name ?? '없음');

  if (backlogDb) {
    check('백로그 항목 로드', backlogDb.items.length > 0, `${backlogDb.items.length}개`);
    check('relation 속성 스키마 존재', backlogDb.schema.relationProps.length > 0,
      backlogDb.schema.relationProps.map((r) => r.name).join(', ') || '없음');

    // relation이 resolve됐는지 확인 (UUID가 아닌 제목이어야 함)
    const relProp = backlogDb.schema.relationProps[0];
    if (relProp) {
      const itemWithRel = backlogDb.items.find((i) => {
        const val = i.properties[relProp.name];
        return val !== null && val !== undefined;
      });
      if (itemWithRel) {
        const val = itemWithRel.properties[relProp.name];
        const isResolved = val && !String(val).match(/^[0-9a-f-]{36}$/);
        check('relation → title 해결', !!isResolved, String(val));
      }
    }

    console.log('  처음 5개 항목:');
    for (const item of backlogDb.items.slice(0, 5)) {
      const relVal = relProp ? item.properties[relProp.name] : undefined;
      console.log(
        `    - "${item.title}" | ${item.status ?? '-'}` +
        (relVal ? ` | Sprint: ${Array.isArray(relVal) ? relVal.join(', ') : relVal}` : ''),
      );
    }
  }

  // 4. 팀원 목록
  console.log('\n[4] 팀원 목록...');
  check('팀원 1명 이상', knowledge.teamMembers.length > 0, `${knowledge.teamMembers.length}명`);
  if (knowledge.teamMembers.length) {
    console.log(`  ${knowledge.teamMembers.map((m) => m.name).join(', ')}`);
  }

  // 5. context-builder 토큰 검증
  console.log('\n[5] buildKnowledgeContext() 토큰 검증...');
  const context      = buildKnowledgeContext(knowledge);
  const tokenEst     = Math.ceil(context.length / 3.5);
  check('컨텍스트 생성', context.length > 0);
  check('4000 토큰 이내', tokenEst <= 4000, `${tokenEst} 토큰 (${context.length}자)`);
  console.log(`  컨텍스트 길이: ${context.length}자, 추정 토큰: ${tokenEst}`);

  // 6. snapshot 어댑터 검증
  console.log('\n[6] knowledgeToSnapshot() 어댑터 검증...');
  const snapshot = knowledgeToSnapshot(knowledge);
  check('snapshot.databases 변환', snapshot.databases.length === knowledge.databases.length);
  check('snapshot.parentPageId', snapshot.parentPageId === PROJECT_PAGE_ID);

  for (const db of snapshot.databases) {
    console.log(`  - "${db.name}" | role: ${db.role} | items: ${db.items.length}`);
  }

  // executor fuzzy match 호환성
  const snapshotKanban = snapshot.databases.find((d) => d.role === 'kanban');
  if (snapshotKanban && snapshotKanban.items.length > 0) {
    const firstItem  = snapshotKanban.items[0]!;
    const typoTitle  = firstItem.title.slice(0, -1); // 마지막 글자 제거 → 오타 시뮬레이션
    const match      = findMatchingItem(typoTitle, snapshotKanban.items);
    check('fuzzy match 호환', !!match, `"${typoTitle}" → "${match?.title ?? '없음'}"`);
  }

  // 7. 스프린트 본문 (선택적)
  console.log('\n[7] 최근 스프린트 본문 (선택적)...');
  const sprintWithContent = knowledge.databases.find((d) => d.recentPageContents?.length);
  if (sprintWithContent?.recentPageContents) {
    check('스프린트 본문 로드', true, `${sprintWithContent.recentPageContents.length}개`);
    for (const s of sprintWithContent.recentPageContents) {
      console.log(`  - "${s.title}": ${s.content.length}자`);
    }
  } else {
    console.log('  (스프린트 본문 없음 — 스프린트 페이지가 비어있거나 DB 구조 상이)');
  }

  // ── 컨텍스트 미리보기
  console.log('\n=== 컨텍스트 미리보기 (첫 1200자) ===');
  console.log(context.slice(0, 1200));
  if (context.length > 1200) console.log('...(이하 생략)');

  // ── 최종 결과
  console.log(`\n=== 결과: ${passed}/${passed + failed} 통과 ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[오류]', err);
  process.exit(1);
});
