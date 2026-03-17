/**
 * Claude AI Agent PoC 테스트 스크립트
 *
 * 실행:
 *   pnpm --filter server test:ai-agent
 *
 * 필요 환경변수 (.env):
 *   ANTHROPIC_API_KEY=sk-ant-...
 */

import { runMeetingAgent } from '../src/services/ai/agent.js';

const TRANSCRIPT = `
김철수: 안녕하세요, 오늘 주간 회의 시작하겠습니다. 참석자는 저 김철수, 이영희, 박민수입니다.
이영희: 네, 안녕하세요.
박민수: 안녕하세요.
김철수: 먼저 스프린트 3 진행상황부터 봐볼까요. 이영희님, 대시보드 어떻게 되고 있나요?
이영희: 대시보드 와이어프레임은 확정했고요, 지금 차트 컴포넌트 개발 중입니다. 이번 주 금요일까지는 완료할 수 있을 것 같아요.
김철수: 좋습니다. 저는 로그인 기능 기본 구현 완료했고, OAuth 소셜 로그인만 남았습니다. 수요일까지 끝내겠습니다.
박민수: QA 쪽은 테스트 시나리오 작성 중인데, 목요일까지 완료하겠습니다.
김철수: 네, 그러면 릴리즈 일정은 3월 28일 목표로 하고, QA 기간은 24일부터 27일로 잡겠습니다.
이영희: 아, 그리고 유저 인터뷰 공유드릴게요. 지금까지 5명 완료했고 3명 더 남았어요. 주요 피드백은 온보딩 플로우를 좀 더 단순화해달라는 거였어요.
`.trim();

// ── 포맷팅 헬퍼 ────────────────────────────────────────────────

function formatToolCall(name: string, input: Record<string, unknown>, index: number): void {
  const icons: Record<string, string> = {
    create_meeting_note: '📝',
    update_kanban_status: '🔄',
    add_action_item: '✅',
  };
  const icon = icons[name] ?? '🔧';

  console.log(`\n${icon} Tool Call #${index + 1}: ${name}`);
  console.log('─'.repeat(50));

  switch (name) {
    case 'create_meeting_note': {
      const i = input as { title: string; attendees: string[]; summary: string; sections: Array<{ heading: string; content_markdown: string }> };
      console.log(`  제목      : ${i.title}`);
      console.log(`  참석자    : ${i.attendees.join(', ')}`);
      console.log(`  요약      : ${i.summary}`);
      console.log(`  섹션 (${i.sections.length}개):`);
      for (const s of i.sections) {
        console.log(`    • ${s.heading}`);
        const preview = s.content_markdown.replace(/\n/g, ' ').slice(0, 80);
        console.log(`      ${preview}${s.content_markdown.length > 80 ? '...' : ''}`);
      }
      break;
    }
    case 'update_kanban_status': {
      const i = input as { item_title: string; old_status: string; new_status: string; assignee: string };
      console.log(`  작업      : ${i.item_title}`);
      console.log(`  상태 변경 : ${i.old_status} → ${i.new_status}`);
      console.log(`  담당자    : ${i.assignee}`);
      break;
    }
    case 'add_action_item': {
      const i = input as { title: string; assignee: string; due_date: string; priority: string };
      const priorityEmoji = i.priority === 'high' ? '🔴' : i.priority === 'medium' ? '🟡' : '🟢';
      console.log(`  내용      : ${i.title}`);
      console.log(`  담당자    : ${i.assignee}`);
      console.log(`  마감일    : ${i.due_date}`);
      console.log(`  우선순위  : ${priorityEmoji} ${i.priority}`);
      break;
    }
    default:
      console.log(JSON.stringify(input, null, 2));
  }
}

// ── 실행 ───────────────────────────────────────────────────────

console.log('━'.repeat(60));
console.log('  Claude AI Agent — 회의 전사 구조화 PoC');
console.log('━'.repeat(60));
console.log('\n📄 입력 전사 텍스트:');
console.log('─'.repeat(50));
for (const line of TRANSCRIPT.split('\n')) {
  console.log(`  ${line}`);
}

console.log('\n\n⏳ Claude 분석 중...\n');

const result = await runMeetingAgent(TRANSCRIPT);

console.log('━'.repeat(60));
console.log(`  Tool 호출 결과 (총 ${result.toolCalls.length}회)`);
console.log('━'.repeat(60));

result.toolCalls.forEach((call, i) => {
  formatToolCall(call.name, call.input, i);
});

if (result.finalText) {
  console.log('\n\n💬 Claude 최종 응답:');
  console.log('─'.repeat(50));
  console.log(result.finalText);
}

console.log('\n' + '━'.repeat(60));
console.log('  완료');
console.log('━'.repeat(60) + '\n');
