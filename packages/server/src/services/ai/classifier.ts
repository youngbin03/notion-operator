import Anthropic from '@anthropic-ai/sdk';

// ── 이벤트 유형 ──────────────────────────────────────────────────

export enum MeetingEventType {
  STATUS_UPDATE = 'STATUS_UPDATE', // 업무 진행 상황 보고
  ACTION_ITEM   = 'ACTION_ITEM',   // 구체적 업무 지시
  SCHEDULE      = 'SCHEDULE',      // 일정 논의
  ATTENDEE      = 'ATTENDEE',      // 참석자 언급
  DISCUSSION    = 'DISCUSSION',    // 일반 토론
  REFERENCE     = 'REFERENCE',     // 문서/시스템 참조
  NO_ACTION     = 'NO_ACTION',     // 분류 불필요
}

export interface ClassifiedEvent {
  type:          MeetingEventType;
  confidence:    number;
  extractedData: Record<string, unknown>;
  rawText:       string;
  timestamp:     number;
}

// ── 상수 ─────────────────────────────────────────────────────────

const CLASSIFIER_MODEL    = 'claude-haiku-4-5-20251001';
const CONFIDENCE_THRESHOLD = 0.7;

const SYSTEM_PROMPT = `너는 회의 전사 텍스트를 분류하는 AI 분류기다.
주어진 텍스트에서 가장 중요한 회의 이벤트 유형을 하나 파악하고 JSON으로만 반환해라.

## 분류 유형
- STATUS_UPDATE: 업무/프로젝트 진행 상황 보고 (예: "A 태스크 완료했습니다")
- ACTION_ITEM: 구체적인 업무 지시 + 담당자 (예: "김씨가 금요일까지 보고서 작성")
- SCHEDULE: 일정/미팅 논의 (예: "다음주 화요일 데모")
- ATTENDEE: 특정 참석자 언급
- DISCUSSION: 일반 토론/의견 교환
- REFERENCE: 문서/URL/시스템 참조
- NO_ACTION: 잡담, 인사, 빈 텍스트 등

## 출력 형식 (JSON만 반환, 다른 텍스트 없음)
{
  "type": "EVENT_TYPE",
  "confidence": 0.0~1.0,
  "extractedData": {}
}

extractedData 예시:
- STATUS_UPDATE: { "item": "A 태스크", "status": "완료", "assignee": "김철수" }
- ACTION_ITEM:   { "task": "보고서 작성", "assignee": "김씨", "dueDate": "금요일" }
- SCHEDULE:      { "event": "데모", "date": "다음주 화요일" }`;

// ── classifyTranscript ────────────────────────────────────────────

export async function classifyTranscript(
  text:      string,
  timestamp: number,
): Promise<ClassifiedEvent | null> {
  if (!text.trim()) return null;

  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required');

  const client = new Anthropic({ apiKey });

  try {
    const response = await client.messages.create({
      model:      CLASSIFIER_MODEL,
      max_tokens: 256,
      system:     SYSTEM_PROMPT,
      messages:   [{ role: 'user', content: text }],
    });

    const rawOutput = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const jsonMatch = rawOutput.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed = JSON.parse(jsonMatch[0]) as {
      type:          string;
      confidence:    number;
      extractedData: Record<string, unknown>;
    };

    const eventType = parsed.type as MeetingEventType;
    if (!Object.values(MeetingEventType).includes(eventType)) return null;
    if (eventType === MeetingEventType.NO_ACTION)              return null;
    if ((parsed.confidence ?? 0) < CONFIDENCE_THRESHOLD)      return null;

    return {
      type:          eventType,
      confidence:    parsed.confidence,
      extractedData: parsed.extractedData ?? {},
      rawText:       text,
      timestamp,
    };
  } catch (err) {
    console.error('[classifier] error:', err);
    return null;
  }
}
