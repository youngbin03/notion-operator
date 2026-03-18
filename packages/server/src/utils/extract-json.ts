/**
 * LLM 응답에서 JSON 객체를 안전하게 추출한다.
 *
 * 처리하는 케이스:
 *  - 순수 JSON: { ... }
 *  - 코드 펜스: ```json\n{ ... }\n```
 *  - 설명 텍스트 앞뒤에 감싸진 JSON
 *  - 배열: [ {...}, ... ] → 첫 번째 객체 반환
 */
export function extractJson(raw: string): Record<string, unknown> | null {
  let text = raw.trim();

  // 1. 코드 펜스 제거 (```json ... ``` 또는 ``` ... ```)
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenceMatch?.[1]) {
    text = fenceMatch[1].trim();
  }

  // 2. 배열이면 첫 번째 요소 추출
  if (text.trimStart().startsWith('[')) {
    try {
      const arr = JSON.parse(text) as unknown[];
      if (Array.isArray(arr) && arr.length > 0 && arr[0] !== null && typeof arr[0] === 'object') {
        return arr[0] as Record<string, unknown>;
      }
    } catch { /* fall through to object extraction */ }
  }

  // 3. 객체 추출 — 가장 바깥쪽 {} 찾기 (depth 추적)
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (text[i] === '}') {
      depth--;
      if (depth === 0 && start !== -1) {
        try {
          return JSON.parse(text.substring(start, i + 1)) as Record<string, unknown>;
        } catch { /* try next occurrence */ }
      }
    }
  }

  return null;
}
