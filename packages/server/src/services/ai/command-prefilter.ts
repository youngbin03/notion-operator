import type { ProjectKnowledge } from '../notion/knowledge-loader.js';
import type { SemanticMap } from './semantic-mapper.js';

// ── 도구 지칭어 ────────────────────────────────────────────────────
const TOOL_KEYWORDS = [
  '백로그', '스프린트', '보드', 'DB', '데이터베이스', '회의록', '페이지',
];

// ── 행동 동사 ──────────────────────────────────────────────────────
const ACTION_VERBS = [
  '정리해', '정리해줘', '정리해주세요',
  '옮겨', '옮겨줘', '옮겨주세요',
  '넘겨', '넘겨줘', '넘겨주세요',
  '추가해', '추가해줘', '추가해주세요',
  '만들어', '만들어줘', '만들어주세요',
  '업데이트', '업데이트해줘', '업데이트해주세요',
  '변경해', '변경해줘', '변경해주세요',
  '삭제해', '삭제해줘', '삭제해주세요',
  '보여줘', '보여주세요',
  '요약해', '요약해줘', '요약해주세요',
  '열어줘', '열어주세요',
  // 상태 변경 / 처리 동사
  '처리해', '처리해줘', '처리해주세요', '처리하겠습니다',
  '완료로', '진행중으로', '시작으로',
  // 조회 / 출력 동사
  '뽑아', '뽑아줘', '뽑아주세요',
  '출력해', '출력해줘', '출력해주세요',
  '조회해', '조회해줘', '조회해주세요',
  '검색해', '검색해줘', '검색해주세요',
  '가져와', '가져와줘', '가져와주세요',
  // 수정 / 교체 동사
  '바꿔', '바꿔줘', '바꿔주세요',
  '수정해', '수정해줘', '수정해주세요',
  '등록해', '등록해줘', '등록해주세요',
  '넣어줘', '넣어주세요',
];

// ── 요청 접미사 (단독으로는 통과 안 됨) ─────────────────────────────
const REQUEST_SUFFIXES = ['해줘', '해주세요', '해줘요'];

/**
 * 명령 키워드 프리필터 — LLM 없이 동기적으로 실행.
 * recall 100% 목표: false negative는 허용 불가, false positive는 OK.
 *
 * 통과 조건 (하나 이상 만족):
 *  1) 도구 지칭어 포함
 *  2) 행동 동사 포함
 *  3) 요청 접미사 + 행동 기저 (부분 매치)
 *  4) knowledge DB명 / 스프린트명 포함
 */
export function checkCommandKeyword(
  text:        string,
  knowledge:   ProjectKnowledge | null | undefined,
  semanticMap: SemanticMap | null | undefined = undefined,
): boolean {
  // 1. 도구 지칭어
  if (TOOL_KEYWORDS.some((k) => text.includes(k))) return true;

  // 2. 행동 동사 (접미 포함 버전)
  if (ACTION_VERBS.some((v) => text.includes(v))) return true;

  // 3. 요청 접미사 + 동작 기저 단어 결합
  const hasRequest = REQUEST_SUFFIXES.some((s) => text.includes(s));
  if (hasRequest) {
    const ACTION_ROOTS = ['정리', '옮기', '넘기', '추가', '만들', '변경', '삭제', '보여', '요약', '열어', '처리', '뽑아', '출력', '조회', '검색', '가져', '바꿔', '수정', '등록', '넣어'];
    if (ACTION_ROOTS.some((r) => text.includes(r))) return true;
  }

  // 4. knowledge DB명 (최소 2자 이상)
  if (knowledge) {
    for (const db of knowledge.databases) {
      if (db.name.length >= 2 && text.includes(db.name)) return true;
    }
    // 스프린트/보드형 DB 항목명 (스프린트 이름 — 길이 4자 이상만)
    for (const db of knowledge.databases) {
      const n = db.name.toLowerCase().replace(/\s/g, '');
      const isSprintLike = n.includes('스프린트') || n.includes('sprint') || n.includes('보드') || n.includes('board');
      if (!isSprintLike) continue;
      for (const item of db.items) {
        if (item.title.length >= 4 && text.includes(item.title)) return true;
      }
    }
  }

  // 4b. semanticMap DB명 (새 경로 — knowledge 없을 때)
  if (semanticMap) {
    for (const dbName of Object.keys(semanticMap.databases)) {
      if (dbName.length >= 2 && text.includes(dbName)) return true;
    }
  }

  return false;
}
