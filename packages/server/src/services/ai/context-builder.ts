import type { ProjectKnowledge, DatabaseKnowledge, KnowledgeItem } from '../notion/knowledge-loader.js';
import type { VocabularyEntry } from './semantic-mapper.js';

// ── 토큰 추정 ─────────────────────────────────────────────────────
// 한국어 혼합 텍스트: 1 토큰 ≈ 3.5자 (보수적 추정)

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

// ── 항목 한 줄 포맷 ───────────────────────────────────────────────

function formatItem(item: KnowledgeItem, schema: DatabaseKnowledge['schema']): string {
  const parts: string[] = [`"${item.title}"`];

  if (item.status) parts.push(item.status);

  // 담당자
  if (schema.personProp) {
    const val = item.properties[schema.personProp];
    if (val) {
      const s = Array.isArray(val) ? val.join(', ') : val;
      if (s) parts.push(s);
    }
  }

  // select 속성 (처음 2개)
  for (const sel of schema.selectProps.slice(0, 2)) {
    const val = item.properties[sel.name];
    if (val && typeof val === 'string') parts.push(val);
  }

  // relation 속성
  for (const rel of schema.relationProps) {
    const val = item.properties[rel.name];
    if (val) {
      const s = Array.isArray(val) ? val.join(', ') : val;
      if (s) parts.push(`${rel.name}:${s}`);
    }
  }

  // pageId 앞 8자
  parts.push(`id:${item.pageId.replace(/-/g, '').slice(0, 8)}`);
  return '- ' + parts.join(' | ');
}

// ── DB 섹션 포맷 ─────────────────────────────────────────────────

function formatDatabase(db: DatabaseKnowledge, maxItems: number): string {
  const lines: string[] = [];

  // 헤더
  lines.push(`### [${db.name}] (data_source: ${db.dataSourceUrl})`);

  // 스키마 요약
  const schemaParts: string[] = [`${db.schema.titleProp}(title)`];
  if (db.schema.statusProp) {
    const opts = db.schema.statusProp.options.join('/');
    schemaParts.push(`${db.schema.statusProp.name}(${db.schema.statusProp.type}: ${opts})`);
  }
  if (db.schema.dateProp)   schemaParts.push(`${db.schema.dateProp}(date)`);
  if (db.schema.personProp) schemaParts.push(`${db.schema.personProp}(person)`);
  for (const sel of db.schema.selectProps) {
    schemaParts.push(`${sel.name}(select: ${sel.options.join('/')})`);
  }
  for (const rel of db.schema.relationProps) {
    schemaParts.push(`${rel.name}(relation → ${rel.targetDbName})`);
  }
  lines.push(`스키마: ${schemaParts.join(', ')}`);

  // 항목
  const display = db.items.slice(0, maxItems);
  const suffix  = db.items.length > maxItems ? ` (전체 ${db.items.length}개 중 최근 ${maxItems}개)` : '';
  lines.push(`항목 ${display.length}개${suffix}:`);
  for (const item of display) {
    lines.push(formatItem(item, db.schema));
  }

  return lines.join('\n');
}

// ── 공개 API ─────────────────────────────────────────────────────

/**
 * ProjectKnowledge → AI 시스템 프롬프트 주입용 텍스트.
 * maxTokens(기본 4000) 이내로 자동 트리밍.
 */
export function buildKnowledgeContext(
  knowledge:  ProjectKnowledge,
  maxTokens = 4000,
): string {
  const sections: string[] = [
    `## 프로젝트: ${knowledge.projectName}`,
    `> 스냅샷: ${knowledge.loadedAt.toLocaleString('ko-KR')}`,
    '',
    '> **중요:** 아래 항목을 언급할 때 정확한 제목을 그대로 사용하세요.',
    '> 기존 항목 상태 변경은 update_kanban_status를, 신규 항목만 add_action_item을 사용하세요.',
    '',
  ];

  let usedTokens = estimateTokens(sections.join('\n'));

  // 팀원 DB는 별도 섹션으로 처리
  const isTeamDb = (db: DatabaseKnowledge) => {
    const n = db.name.toLowerCase().replace(/\s/g, '');
    return n.includes('팀원') || n.includes('team') || n.includes('member');
  };

  for (const db of knowledge.databases) {
    if (isTeamDb(db)) continue;

    const remaining    = maxTokens * 0.85 - usedTokens;
    const fullText     = formatDatabase(db, 50);
    const fullTokens   = estimateTokens(fullText);

    if (fullTokens <= remaining) {
      sections.push(fullText);
      sections.push('');
      usedTokens += fullTokens;
    } else {
      // 항목 수를 비율로 줄이기
      const ratio      = remaining / fullTokens;
      const trimmedMax = Math.max(1, Math.floor(50 * ratio));
      const trimText   = formatDatabase(db, trimmedMax);
      const trimTokens = estimateTokens(trimText);
      if (trimTokens < maxTokens * 0.85 - usedTokens) {
        sections.push(trimText);
        sections.push('');
        usedTokens += trimTokens;
      }
      // break 제거: 토큰 예산이 부족해도 다음 DB는 더 적은 항목으로 시도
    }
  }

  // 팀원 섹션
  if (knowledge.teamMembers.length > 0 && usedTokens < maxTokens * 0.93) {
    const memberStr  = knowledge.teamMembers
      .map((m) => `${m.name}(id:${m.userId.replace(/-/g, '').slice(0, 8)})`)
      .join(', ');
    const teamSection = `### 팀원\n${memberStr}`;
    sections.push(teamSection);
    sections.push('');
    usedTokens += estimateTokens(teamSection);
  }

  // 최근 스프린트 본문 (여유 토큰이 있을 때)
  for (const db of knowledge.databases) {
    if (!db.recentPageContents?.length) continue;
    if (usedTokens >= maxTokens * 0.95) break;

    const header = `### 최근 스프린트 내용 (${db.name})`;
    sections.push(header);
    usedTokens += estimateTokens(header);

    for (const sprint of db.recentPageContents) {
      if (usedTokens >= maxTokens * 0.95) break;
      const maxContentChars = Math.floor((maxTokens * 0.95 - usedTokens) * 3.5 - 50);
      if (maxContentChars <= 0) break;
      const sprintText = `#### ${sprint.title}\n${sprint.content.slice(0, maxContentChars)}`;
      sections.push(sprintText);
      usedTokens += estimateTokens(sprintText);
    }
    sections.push('');
  }

  return sections.join('\n');
}

// ── buildSemanticContext (Phase A/B 결과 기반, ~1200 토큰) ────────
//
// command-parser.ts가 사용하는 경량 컨텍스트.
// SQL 스키마 + vocabulary + 팀원 목록으로 구성.

export function buildSemanticContext(
  sqlSchemas:   string,
  vocabulary?:  Record<string, VocabularyEntry>,
  memberNames?: string[],
): string {
  const lines: string[] = [];

  lines.push('## DB 스키마');
  lines.push('');
  lines.push(sqlSchemas.trim());
  lines.push('');

  if (vocabulary && Object.keys(vocabulary).length > 0) {
    lines.push('## 용어 사전');
    for (const [term, entry] of Object.entries(vocabulary)) {
      const ctx = entry.context ? ` (${entry.context})` : '';
      lines.push(`- "${term}" → ${entry.resolves_to} [${entry.type}${ctx}]`);
    }
    lines.push('');
  }

  if (memberNames?.length) {
    lines.push(`## 팀원\n${memberNames.join(', ')}`);
    lines.push('');
  }

  return lines.join('\n').trim();
}
