/**
 * 공유 상수: 회의록 페이지에서 sentinel/banner 문자열로 사용
 * HTML 주석 없이 Notion Markdown API에서 안전하게 매칭 가능한 값
 */

/** 회의록 페이지 하단 sentinel — 최종 요약 삽입 기준점 */
export const FOOTER_SENTINEL = '---\nAI Meeting Notes에 의해 자동 생성됨';

/** 녹음 중 상태 배너 (blockquote 전체 줄) */
export const BANNER_RECORDING = '> 🔴 녹음 진행 중...';

/** 참석자 섹션 placeholder */
export const ATTENDEE_PLACEHOLDER = '(자동 감지 시 업데이트)';
