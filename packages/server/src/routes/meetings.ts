import { Hono } from 'hono';
import { processTranscript } from '../services/ai/agent.js';
import { loadConfig } from '../services/config.js';
import type { TranscriptSegment, WorkspaceConfig } from '@notion-ai/shared';

const meetings = new Hono();

// 화자 라벨 포함 텍스트로 변환 (확정 세그먼트만)
function formatTranscript(segments: TranscriptSegment[]): string {
  return segments
    .filter((s) => s.isFinal)
    .map((s) => `[화자${s.speaker}] ${s.text}`)
    .join('\n');
}

/**
 * POST /api/meetings/process
 * body: { transcriptSegments, notionPageId, workspaceConfig? }
 */
meetings.post('/process', async (c) => {
  let body: {
    transcriptSegments: TranscriptSegment[];
    notionPageId: string;
    workspaceConfig?: WorkspaceConfig;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: '요청 본문 파싱 실패' }, 400);
  }

  const { transcriptSegments, notionPageId, workspaceConfig } = body;

  if (!notionPageId) {
    return c.json({ ok: false, error: 'notionPageId는 필수입니다' }, 400);
  }
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) {
    return c.json({ ok: false, error: '전사 세그먼트가 없습니다' }, 400);
  }

  const transcript = formatTranscript(transcriptSegments);
  if (!transcript.trim()) {
    return c.json({ ok: false, error: '확정(isFinal) 전사 텍스트가 없습니다' }, 400);
  }

  const kanbanDbId      = workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'];
  const actionItemsDbId = workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'];

  // 스키마: 요청에 없으면 Redis에서 보완
  let kanbanDbSchema      = workspaceConfig?.kanbanDbSchema;
  let actionItemsDbSchema = workspaceConfig?.actionItemsDbSchema;
  if (!kanbanDbSchema || !actionItemsDbSchema) {
    try {
      const stored = await loadConfig('env-user');
      if (stored) {
        if (!kanbanDbSchema      && stored.kanbanDbSchema)      kanbanDbSchema      = stored.kanbanDbSchema;
        if (!actionItemsDbSchema && stored.actionItemsDbSchema) actionItemsDbSchema = stored.actionItemsDbSchema;
      }
    } catch { /* 스키마 없어도 동작 */ }
  }

  const config: import('../services/notion/executor.js').WorkspaceConfig = {
    parentPageId: notionPageId,
    ...(kanbanDbId          ? { kanbanDbId }          : {}),
    ...(kanbanDbSchema      ? { kanbanDbSchema }      : {}),
    ...(actionItemsDbId     ? { actionItemsDbId }     : {}),
    ...(actionItemsDbSchema ? { actionItemsDbSchema } : {}),
  };

  console.log(`[meetings] processing ${transcriptSegments.length} segments (${transcript.split('\n').length} lines)`);

  try {
    const result = await processTranscript(transcript, config);

    return c.json({
      ok: true,
      pageUrl: result.pageUrl,
      actions: result.actions,
      summary: result.finalText,
    });
  } catch (err) {
    console.error('[meetings] error:', err);
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

export default meetings;
