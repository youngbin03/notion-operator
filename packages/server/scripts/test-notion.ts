/**
 * Notion API PoC 테스트 스크립트
 *
 * 실행:
 *   pnpm --filter server test:notion
 *
 * 필요 환경변수 (.env):
 *   NOTION_API_KEY=secret_...
 *   NOTION_TEST_PAGE_ID=<부모 페이지 ID>
 */

import {
  createPageWithMarkdown,
  updatePageMarkdown,
  appendTranscript,
  movePageToTrash,
} from '../src/services/notion/pages.js';

const parentPageId = process.env['NOTION_TEST_PAGE_ID'];
if (!parentPageId) {
  console.error('NOTION_TEST_PAGE_ID 환경변수를 설정해주세요.');
  process.exit(1);
}

const today = new Date().toLocaleDateString('ko-KR', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const title = `테스트 회의록 - ${today}`;

const markdown = [
  `# ${title}`,
  '',
  '## 참석자',
  '',
  '- 김철수 (PM)',
  '- 이영희 (개발)',
  '- 박민준 (디자인)',
  '',
  '## 논의사항',
  '',
  '1. AI 전사 기능 구현 현황 공유',
  '2. Notion 자동 문서화 연동 방식 결정',
  '3. Chrome Extension UI 검토',
  '',
  '## 액션 아이템',
  '',
  '| 담당자 | 항목 | 기한 |',
  '| --- | --- | --- |',
  '| 이영희 | Deepgram WebSocket 프록시 완성 | 3/20 |',
  '| 박민준 | Extension 팝업 UI 시안 제작 | 3/22 |',
  '| 김철수 | Notion 워크스페이스 통합 테스트 | 3/24 |',
].join('\n');

// ── Step 1: 페이지 생성 ──────────────────────────────────────────
console.log(`\n[1/4] 페이지 생성 중: "${title}"`);
const page = await createPageWithMarkdown(parentPageId, title, markdown);
console.log(`✅ 페이지 생성 완료 (in_trash: ${page.in_trash})`);
console.log(`   URL: ${page.url}`);

await new Promise((r) => setTimeout(r, 800));

// ── Step 2: 새 섹션 추가 (updatePageMarkdown) ────────────────────
const nextMeetingDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  .toLocaleDateString('ko-KR');

const additionalSection = [
  '',
  '## 다음 회의',
  '',
  `- 일시: ${nextMeetingDate}`,
  '- 안건: 액션 아이템 진행상황 점검',
].join('\n');

console.log('\n[2/4] 새 섹션 추가 중 (updatePageMarkdown → appendBlocks)...');
await updatePageMarkdown(page.id, markdown, '## 액션 아이템', additionalSection.trim());
console.log('✅ 섹션 추가 완료');

await new Promise((r) => setTimeout(r, 800));

// ── Step 3: meeting_notes 블록 추가 ──────────────────────────────
// 2026-03-11: transcription → meeting_notes 블록 타입
// appendBlocks 내부에서 position: { type: "end" } 사용 (after 파라미터 대체)
console.log('\n[3/4] 전사 내용 추가 중 (quote 블록)...');
await appendTranscript(
  page.id,
  '이영희: Deepgram 프록시 구현 완료했습니다.\n' +
  '김철수: Extension 연동은 언제 가능한가요?\n' +
  '이영희: 이번 주 내로 PR 올리겠습니다.',
);
console.log('✅ 전사 내용 추가 완료');
console.log('   (meeting_notes는 Notion AI 전용 읽기 전용 블록 → quote 블록으로 대체)');

await new Promise((r) => setTimeout(r, 800));

// ── Step 4: in_trash 확인 ────────────────────────────────────────
// 2026-03-11: archived → in_trash
// 실제 삭제하지 않고 API 호출 방식만 검증 (주석 처리)
console.log('\n[4/4] 완료 요약');
console.log(`   페이지 URL : ${page.url}`);
console.log(`   in_trash   : ${page.in_trash}`);
console.log('');
console.log('2026-03-11 Breaking Changes 적용 내역:');
console.log('  • archived  → in_trash (PageResponse 타입 및 movePageToTrash)');
console.log('  • after     → position: { type: "end" } (appendBlocks)');
console.log('  • meeting_notes 블록: Notion AI 전용 읽기 전용, API 생성 불가 → quote 블록 사용');
console.log('');
console.log('페이지 삭제(휴지통)가 필요하면:');
console.log(`  movePageToTrash("${page.id}")`);

// 아래 주석 해제 시 생성된 페이지를 휴지통으로 이동:
// const trashed = await movePageToTrash(page.id);
// console.log(`  → in_trash: ${trashed.in_trash}`);
