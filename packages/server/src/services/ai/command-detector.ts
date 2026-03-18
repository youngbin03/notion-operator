import Anthropic from '@anthropic-ai/sdk';

// ── 모델 ──────────────────────────────────────────────────────────
const MODEL = 'claude-haiku-4-5-20251001';

// ── 시스템 프롬프트 ──────────────────────────────────────────────
const SYSTEM_PROMPT = `너는 회의 중 AI 비서에게 내리는 직접 명령을 감지하는 이진 분류기다.
"명령인가 아닌가"만 판단하라.

직접 명령 (true):
- "2차 스프린트에서 완료 못한 백로그 정리해줘" — 데이터 조회 지시
- "프론트 관련 백로그를 3차 스프린트로 옮겨줘" — 데이터 이동 지시
- "인터뷰 관련 할일 추가해줘" — 데이터 생성 지시
- "프론트는 김성은이 담당" — 속성 변경 지시
- "3차 스프린트 현황 요약해줘" — 요약 지시
- "2차 스프린트 회의록 열어줘" — 페이지 이동 지시

일반 대화 (false):
- "프론트 개발이 좀 늦어지고 있어요" — 상황 공유
- "다음 스프린트는 2주로 하죠" — 논의
- "김성은님 의견은 어떠세요?" — 질문
- "백로그가 많이 쌓였네요" — 단순 언급
- "스프린트 일정이 빠듯한 것 같아요" — 의견 공유

JSON만 반환 (다른 텍스트 없음):
{ "isCommand": true/false, "confidence": 0.0~1.0 }

확실하지 않으면 false.`;

// ── 입출력 타입 ───────────────────────────────────────────────────

export interface CommandDetectionInput {
  text:          string;
  recentContext: string; // 직전 2개 발화
  hasKnowledge:  boolean;
}

export interface CommandDetectionResult {
  isCommand:  boolean;
  confidence: number;
}

// ── detectCommand ─────────────────────────────────────────────────

export async function detectCommand(
  input: CommandDetectionInput,
): Promise<CommandDetectionResult> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client = new Anthropic({ apiKey });

  const userContent = [
    input.recentContext ? `[직전 대화 맥락]\n${input.recentContext}\n` : '',
    `[분류할 발화]\n${input.text}`,
    `[knowledge 로드됨: ${input.hasKnowledge}]`,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const response = await client.messages.create({
      model:      MODEL,
      max_tokens: 64,
      system:     SYSTEM_PROMPT,
      messages:   [{ role: 'user', content: userContent }],
    });

    const raw = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();

    const start = raw.indexOf('{');
    const end   = raw.lastIndexOf('}');
    if (start === -1 || end <= start) return { isCommand: false, confidence: 0 };

    const parsed = JSON.parse(raw.slice(start, end + 1)) as {
      isCommand: boolean;
      confidence: number;
    };

    return {
      isCommand:  !!parsed.isCommand,
      confidence: parsed.confidence ?? 0,
    };
  } catch (err) {
    console.warn('[command-detector] error:', err);
    return { isCommand: false, confidence: 0 };
  }
}
