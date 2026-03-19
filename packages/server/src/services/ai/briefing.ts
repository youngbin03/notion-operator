import Anthropic from '@anthropic-ai/sdk';
import { loadEntityHistory, type EntityHistory, type EntityEvent } from './entity-memory.js';
import type { SemanticMap } from './semantic-mapper.js';
import type { ItemIndex } from '../notion/item-index.js';

// ── 상수 ────────────────────────────────────────────────────────

const BRIEFING_MODEL = 'claude-haiku-4-5-20251001';

// ── 브리핑 생성 ──────────────────────────────────────────────────

export interface MeetingBriefing {
  /** 마크다운 형식 브리핑 텍스트 */
  markdown:     string;
  /** 이전 회의 횟수 */
  meetingCount: number;
  /** 주요 엔티티 수 */
  entityCount:  number;
}

/**
 * 프로젝트 컨텍스트 기반 예측 브리핑 생성
 * Phase B 완료 후 호출 (semanticMap + itemIndex 필요)
 * 비동기 — 실패해도 세션 진행에 영향 없음
 */
export async function generateBriefing(
  projectPageId: string,
  semanticMap:   SemanticMap | null,
  itemIndex:     ItemIndex | null,
): Promise<MeetingBriefing | null> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) return null;

  // 1. 엔티티 히스토리 로드
  const history = await loadEntityHistory(projectPageId);
  if (!history || history.meetings.length === 0) {
    return null; // 첫 회의 — 브리핑 불필요
  }

  // 2. 컨텍스트 구성
  const contextParts: string[] = [];

  // 2-a. 최근 회의 요약 (최근 5회)
  const recentMeetings = history.meetings.slice(-5);
  contextParts.push('## 최근 회의 히스토리');
  for (const m of recentMeetings) {
    contextParts.push(`### ${m.meetingDate} (${m.speakers.join(', ')}${m.duration ? `, ${Math.round(m.duration / 60)}분` : ''})`);
    for (const e of m.events.slice(0, 10)) {
      const icon = eventIcon(e.type);
      contextParts.push(`- ${icon} **${e.entity}**: ${e.summary}${e.people?.length ? ` (${e.people.join(', ')})` : ''}`);
    }
    contextParts.push('');
  }

  // 2-b. 정체 항목 (stale items)
  if (itemIndex) {
    const staleItems = itemIndex.getAllItems().filter((i) => i.temporal?.isStale);
    if (staleItems.length > 0) {
      contextParts.push('## 정체 항목 (14일+ 미진행)');
      for (const item of staleItems.slice(0, 10)) {
        const status = item.properties['상태'] ?? item.properties['Status'] ?? '';
        contextParts.push(`- **${item.title}** (${item.dbName}) — ${status} — ${item.temporal!.ageInDays}일째`);
      }
      contextParts.push('');
    }
  }

  // 2-c. 프로젝트 개요
  if (semanticMap) {
    const dbNames = Object.keys(semanticMap.databases);
    const memberNames = Object.keys(semanticMap.members);
    contextParts.push(`## 프로젝트: ${semanticMap.projectName}`);
    contextParts.push(`- DB: ${dbNames.join(', ')}`);
    if (memberNames.length > 0) contextParts.push(`- 팀원: ${memberNames.join(', ')}`);
    contextParts.push('');
  }

  // 2-d. 엔티티 빈도 분석 (반복 등장 엔티티)
  const entityFreq = buildEntityFrequency(history);
  const frequentEntities = entityFreq.filter((e) => e.count >= 2).slice(0, 10);
  if (frequentEntities.length > 0) {
    contextParts.push('## 반복 등장 엔티티');
    for (const { entity, count, lastSummary } of frequentEntities) {
      contextParts.push(`- **${entity}** (${count}회 언급) — 최근: ${lastSummary}`);
    }
    contextParts.push('');
  }

  if (contextParts.length === 0) return null;

  // 3. Haiku로 브리핑 생성
  try {
    const client = new Anthropic({ apiKey });
    const response = await client.messages.create({
      model:      BRIEFING_MODEL,
      max_tokens: 512,
      system: `너는 회의 시작 전 브리핑을 작성하는 AI다.
이전 회의 히스토리와 프로젝트 컨텍스트를 분석하여 짧은 브리핑을 작성하라.

규칙:
- 3-5개 핵심 포인트만 작성
- 정체된 항목이 있으면 우선 언급
- 반복 등장하는 엔티티의 진행 상황 추적
- 이전 회의에서 배정된 액션 아이템 팔로업
- 마크다운 텍스트만 반환 (한국어)
- 짧고 간결하게 (200자 이내)`,
      messages: [{ role: 'user', content: contextParts.join('\n') }],
    });

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    return {
      markdown:     text,
      meetingCount: history.meetings.length,
      entityCount:  frequentEntities.length,
    };
  } catch (err) {
    console.warn('[briefing] 브리핑 생성 실패 (non-critical):', String(err));
    return null;
  }
}

// ── 엔티티 빈도 분석 ────────────────────────────────────────────

interface EntityFreqEntry {
  entity:      string;
  count:       number;
  lastSummary: string;
}

function buildEntityFrequency(history: EntityHistory): EntityFreqEntry[] {
  const freq = new Map<string, { count: number; lastSummary: string }>();

  for (const meeting of history.meetings) {
    for (const event of meeting.events) {
      const key = event.entity.toLowerCase();
      const existing = freq.get(key);
      if (existing) {
        existing.count += 1;
        existing.lastSummary = event.summary;
      } else {
        freq.set(key, { count: 1, lastSummary: event.summary });
      }
    }
  }

  return [...freq.entries()]
    .map(([entity, data]) => ({ entity, ...data }))
    .sort((a, b) => b.count - a.count);
}

function eventIcon(type: EntityEvent['type']): string {
  switch (type) {
    case 'status_change':   return '🔄';
    case 'action_assigned': return '📋';
    case 'decision':        return '✅';
    case 'schedule':        return '📅';
    case 'mention':         return '💬';
  }
}
