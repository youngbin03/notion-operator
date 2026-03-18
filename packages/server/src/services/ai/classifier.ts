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
// ACTION_ITEM / STATUS_UPDATE은 실제 Notion DB 쓰기가 발생하므로 더 높은 임계값 적용
const NOTION_WRITE_THRESHOLD = 0.85;

const SYSTEM_PROMPT = `너는 회의 전사 텍스트를 분류하는 AI 분류기다.
주어진 텍스트에서 가장 중요한 회의 이벤트 유형을 하나 파악하고 JSON으로만 반환해라.

## 분류 유형
- STATUS_UPDATE: 특정 업무/프로젝트의 진행 상황 보고. 반드시 (1) 구체적인 업무명/항목, (2) 명확한 상태(완료/진행중/보류 등)가 동시에 존재해야 함. 일반적인 회의 목표 설명이나 배경 설명은 해당 안 됨.
- ACTION_ITEM: 구체적인 업무 지시. 반드시 (1) 명확한 할 일(task), (2) 담당자(assignee)가 동시에 명시되어야 함. 담당자 없는 막연한 계획이나 목표는 해당 안 됨.
- SCHEDULE: 날짜/시간이 포함된 구체적인 일정 논의 (예: "다음주 화요일 데모")
- ATTENDEE: 특정 참석자 언급
- DISCUSSION: 일반 토론/의견 교환/회의 목표 설명/배경 설명
- REFERENCE: 문서/URL/시스템 참조
- NO_ACTION: 잡담, 인사, 빈 텍스트, 단순 맞장구 등

## 핵심 규칙
- ACTION_ITEM은 "누가 + 무엇을" 두 조건이 모두 충족될 때만 분류. 하나라도 없으면 DISCUSSION.
- STATUS_UPDATE는 "무엇이 + 어떤 상태" 두 조건이 모두 충족될 때만 분류. 하나라도 없으면 DISCUSSION.
- 회의 목표 소개, 프로젝트 배경 설명, 의제 안내 등은 DISCUSSION 또는 NO_ACTION.
- 확신이 없으면 confidence를 낮게 반환할 것.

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

    // code fence 제거 후 첫 { ... } 추출
    const cleaned = rawOutput
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end   = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;

    let parsed: { type: string; confidence: number; extractedData: Record<string, unknown> };
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1)) as typeof parsed;
    } catch (parseErr) {
      console.warn('[classifier] JSON parse failed (fallback null):', parseErr);
      return null;
    }

    const eventType = parsed.type as MeetingEventType;
    if (!Object.values(MeetingEventType).includes(eventType)) return null;
    if (eventType === MeetingEventType.NO_ACTION)              return null;

    const conf = parsed.confidence ?? 0;
    if (conf < CONFIDENCE_THRESHOLD) return null;

    // ACTION_ITEM / STATUS_UPDATE: 더 높은 임계값 + extractedData 필수 필드 검증
    if (eventType === MeetingEventType.ACTION_ITEM) {
      if (conf < NOTION_WRITE_THRESHOLD) return null;
      // task + assignee 모두 있어야 Notion DB 추가 의미 있음
      const d = parsed.extractedData ?? {};
      if (!d['task'] || !d['assignee']) return null;
    }
    if (eventType === MeetingEventType.STATUS_UPDATE) {
      if (conf < NOTION_WRITE_THRESHOLD) return null;
      // item + status 모두 있어야 의미 있음
      const d = parsed.extractedData ?? {};
      if (!d['item'] || !d['status']) return null;
    }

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
