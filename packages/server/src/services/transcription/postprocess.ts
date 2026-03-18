/**
 * 전사 후처리 파이프라인
 * - 반복 단어 제거
 * - 한국어 날짜/숫자 치환
 * - 일반적인 전사 오류 교정
 */

// ── 반복 단어 제거 ─────────────────────────────────────────────────
// "그 그 그러니까" → "그러니까"
function removeStutters(text: string): string {
  return text.replace(/\b(\S+)\s+(?:\1\s+)+/g, '$1 ');
}

// ── 한국어 날짜 표현 정규화 ────────────────────────────────────────
function normalizeKoreanDates(text: string): string {
  // "삼월 이십삼일" → "3월 23일" (한글 숫자가 이미 아라비아로 변환된 경우는 skip)
  const korNum: Record<string, string> = {
    '일': '1', '이': '2', '삼': '3', '사': '4', '오': '5',
    '육': '6', '칠': '7', '팔': '8', '구': '9', '십': '10',
    '이십': '20', '삼십': '30',
  };

  // "삼월" → "3월"
  text = text.replace(/(일|이|삼|사|오|육|칠|팔|구|십|이십)월/g, (_, m) => `${korNum[m] ?? m}월`);

  // "이십삼일" → "23일" (날짜)
  text = text.replace(/(이십|삼십|십)?(\S)?일(?=까지|에|부터|날|까지|$|\s)/g, (match, tens, ones) => {
    if (!tens && !ones) return match;
    const t = korNum[tens ?? ''] ?? '';
    const o = korNum[ones ?? ''] ?? '';
    const num = t && o ? `${parseInt(t) + parseInt(o)}` : t || o;
    return num ? `${num}일` : match;
  });

  return text;
}

// ── 일반적인 전사 오류 교정 매핑 ──────────────────────────────────
const SIMPLE_CORRECTIONS: Array<[RegExp, string]> = [
  // 흔한 전사 오류
  [/네노선지금이제/g, '네, 노선 지금 이제'],
  [/어\s*요약/g, '요약'],
  [/됐고\s*요/g, '됐고요'],
  // 띄어쓰기 보정: 붙어서 전사되는 패턴
  [/(\S)완료/g, '$1 완료'],
  [/(\S)진행중/g, '$1 진행중'],
];

function applyCorrections(text: string): string {
  for (const [pattern, replacement] of SIMPLE_CORRECTIONS) {
    text = text.replace(pattern, replacement);
  }
  // 함수형 교정: "시작" 앞에 띄어쓰기 (조사 뒤 제외)
  text = text.replace(/(\S)시작/g, (m: string, p1: string) =>
    /^[를을다이]$/.test(p1) ? m : `${p1} 시작`,
  );
  return text;
}

// ── 공개 API ───────────────────────────────────────────────────────

export function postprocessTranscript(text: string): string {
  let result = text;
  result = removeStutters(result);
  result = normalizeKoreanDates(result);
  result = applyCorrections(result);
  // 다중 공백 정리
  result = result.replace(/\s{2,}/g, ' ').trim();
  return result;
}
