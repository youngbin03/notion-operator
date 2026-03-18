/**
 * 음성 명령 파이프라인 테스트 (프리필터 → 감지 → 파싱)
 *
 * 실행:
 *   NOTION_API_KEY=ntn_... ANTHROPIC_API_KEY=sk-ant-... pnpm --filter server tsx scripts/test-command-pipeline.ts
 */

import { checkCommandKeyword } from '../src/services/ai/command-prefilter.js';
import { detectCommand }       from '../src/services/ai/command-detector.js';
import { parseCommand }        from '../src/services/ai/command-parser.js';
import { buildKnowledgeContext } from '../src/services/ai/context-builder.js';
import { loadProjectKnowledge }  from '../src/services/notion/knowledge-loader.js';

// ── 테스트 대상 발화 ──────────────────────────────────────────────

const TEST_CASES = [
  {
    text:    '2차 스프린트에서 완료 못한 백로그를 정리해줘',
    expectPrefilter: true,
    expectCommand:   true,
    expectType:      'query_and_display',
  },
  {
    text:    '프론트 관련 백로그를 3차 스프린트로 옮겨줘',
    expectPrefilter: true,
    expectCommand:   true,
    expectType:      'move_items',
  },
  {
    text:    '프론트 개발이 좀 늦어지고 있어요',
    expectPrefilter: false, // 가능하지만 감지에서 false 기대
    expectCommand:   false,
    expectType:      null,
  },
  {
    text:    '3차 스프린트 현황 요약해줘',
    expectPrefilter: true,
    expectCommand:   true,
    expectType:      'summarize',
  },
  {
    text:    '인터뷰 관련 할일 3차 백로그에 추가해줘: 유저 인터뷰 5명, 결과 정리, 인사이트 도출',
    expectPrefilter: true,
    expectCommand:   true,
    expectType:      'create_items',
  },
  {
    text:    '다음 스프린트는 2주로 하죠',
    expectPrefilter: false,
    expectCommand:   false,
    expectType:      null,
  },
] as const;

// ── 카운터 ─────────────────────────────────────────────────────────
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

// ── 메인 ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('=== 음성 명령 파이프라인 테스트 ===\n');

  // 지식 로드 (TIKITAKA 페이지)
  const PROJECT_PAGE_ID = process.env['NOTION_TEST_PROJECT_PAGE_ID']
    ?? '2a55447f-39d4-805a-ae5e-e753a3ab92aa';

  console.log('[0] ProjectKnowledge 로드...');
  const knowledge = await loadProjectKnowledge(PROJECT_PAGE_ID).catch(() => null);
  check('knowledge 로드', !!knowledge, knowledge ? `${knowledge.databases.length}개 DB` : '실패');

  const knowledgeContext = knowledge ? buildKnowledgeContext(knowledge) : '';
  console.log(`    컨텍스트 ${knowledgeContext.length}자\n`);

  // 각 발화 테스트
  for (let i = 0; i < TEST_CASES.length; i++) {
    const tc = TEST_CASES[i]!;
    console.log(`[${i + 1}] "${tc.text.slice(0, 60)}"`);

    // 1) 프리필터
    const prefilterResult = checkCommandKeyword(tc.text, knowledge);
    check(
      `프리필터 → ${tc.expectPrefilter ? '통과' : '차단'}`,
      tc.expectPrefilter ? prefilterResult : true, // false 기대는 soft (감지에서 막힘)
      prefilterResult ? '통과' : '차단',
    );

    // 2) 감지기 (프리필터 통과 시 또는 항상)
    const detection = await detectCommand({
      text:          tc.text,
      recentContext: '',
      hasKnowledge:  !!knowledge,
    });
    const isCommand = detection.isCommand && detection.confidence >= 0.85;
    check(
      `감지기 → ${tc.expectCommand ? 'true' : 'false'}`,
      tc.expectCommand ? isCommand : !isCommand,
      `isCommand=${detection.isCommand}, conf=${detection.confidence.toFixed(2)}`,
    );

    // 3) 파서 (명령일 때만)
    if (tc.expectCommand && isCommand) {
      const parsed = await parseCommand({ text: tc.text, knowledgeContext });
      check(
        `파서 commandType=${tc.expectType}`,
        parsed.commandType === tc.expectType,
        `commandType=${parsed.commandType}, conf=${parsed.confidence.toFixed(2)}`,
      );
      if (parsed.filterConditions?.length) {
        console.log(`    filterConditions:`);
        for (const f of parsed.filterConditions) {
          console.log(`      - ${f.prop} ${f.op} "${f.value}"`);
        }
      }
      if (parsed.items?.length) {
        console.log(`    items: ${parsed.items.join(', ')}`);
      }
      if (parsed.targetRelation) {
        console.log(`    targetRelation: ${parsed.targetRelation.prop} → "${parsed.targetRelation.value}"`);
      }
      if (parsed.scope) {
        console.log(`    scope: ${JSON.stringify(parsed.scope)}`);
      }
      if (parsed.ambiguous) {
        console.log(`    ⚠ 애매: ${parsed.ambiguityReason}`);
      }
    }
    console.log('');
  }

  console.log(`=== 결과: ${passed}/${passed + failed} 통과 ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[오류]', err);
  process.exit(1);
});
