import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { WebSocketMessage, WsCommandResultMessage } from '@notion-ai/shared';
import type { SavedWorkspaceConfig } from '@notion-ai/shared';
import { TranscriptBuffer, type BufferedSegment } from './services/transcription/buffer.js';
import { postprocessTranscript } from './services/transcription/postprocess.js';
import type { ClassifiedEvent } from './services/ai/classifier.js';
import { createPageWithMarkdown, getPage } from './services/notion/pages.js';
import { registerSession, unregisterSession, enqueue } from './services/queue/notionQueue.js';
import { enqueueNotionAction } from './services/notion/executor.js';
import { MeetingEventType } from './services/ai/classifier.js';
import { loadConfig, patchConfig } from './services/config.js';
import { takePageSnapshot, type PageSnapshot } from './services/notion/page-snapshot.js';
import { loadProjectKnowledge, knowledgeToSnapshot, type ProjectKnowledge } from './services/notion/knowledge-loader.js';
import { KnowledgeExecutor } from './services/ai/knowledge-executor.js';
import type { ParsedCommand } from '@notion-ai/shared';

// ── Deepgram URL ──────────────────────────────────────────────────

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?' +
  new URLSearchParams({
    model:           'nova-3',
    language:        'ko',
    punctuate:       'true',
    diarize:         'true',
    encoding:        'linear16',
    sample_rate:     '16000',
    channels:        '1',
    interim_results: 'true',
    endpointing:     '300',
    numerals:        'true',   // 숫자/날짜를 아라비아 숫자로 변환 (이월 십팔일 → 2월 18일)
  }).toString();

interface DeepgramResult {
  type: string;
  is_final?: boolean;
  start?: number;
  duration?: number;
  channel?: {
    alternatives?: {
      transcript: string;
      confidence: number;
      words?: { word: string; start: number; end: number; speaker?: number; confidence?: number }[];
    }[];
  };
}

// ── 회의록 초기 템플릿 ────────────────────────────────────────────

function buildMeetingTemplate(title: string): string {
  const date = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
  });
  return [
    `**날짜:** ${date}`,
    `**상태:** 🔴 진행 중`,
    '',
    '---',
    '',
    '## 📋 요약',
    '',
    '_회의가 진행 중입니다…_',
    '',
    '## ✅ 액션 아이템',
    '',
    '_아직 감지된 항목이 없습니다_',
    '',
    '## 🔄 진행상황 업데이트',
    '',
    '_업데이트 대기 중…_',
  ].join('\n');
}

// ── 2분 주기 회의록 업데이트 생성 (Claude Haiku) ─────────────────

async function generateMeetingUpdate(segments: BufferedSegment[]): Promise<string | null> {
  if (segments.length === 0) return null;

  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) return null;

  const transcript = segments
    .map((s) => `[화자${s.speaker + 1}] ${s.text}`)
    .join('\n');

  try {
    const client = new Anthropic({ apiKey });
    const resp = await client.messages.create({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 500,
      system:     '당신은 회의 전사 내용을 한국어로 요약하는 어시스턴트입니다. 간결하고 명확하게 작성하세요.',
      messages:   [{
        role:    'user',
        content: `다음 회의 전사 내용을 2-4줄로 요약하세요. 핵심 논의사항, 결정사항, 액션아이템을 중심으로 요약하세요.\n\n${transcript}`,
      }],
    });

    const text = resp.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    return text || null;
  } catch (err) {
    console.error('[proxy] generateMeetingUpdate error:', err);
    return null;
  }
}

// ── Deepgram 프록시 생성 ──────────────────────────────────────────

export function createDeepgramProxy(port: number): WebSocketServer {
  const apiKey = process.env['DEEPGRAM_API_KEY'];
  if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required');

  const wss = new WebSocketServer({ port });

  wss.on('connection', (client) => {
    const sessionId = randomUUID();
    console.log(`[proxy] client connected (session=${sessionId})`);

    let dgReady = false;
    const pendingAudio: Buffer[] = [];
    let workspaceConfig: SavedWorkspaceConfig | null = null;
    let meetingPageId: string | null = null;
    let pageSnapshot:   PageSnapshot    | null = null;
    let pageKnowledge:  ProjectKnowledge | null = null;

    // 세션 레지스트리에 등록: worker → WS 알림 경로
    registerSession(sessionId, (msg) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify(msg));
      }
    });

    // ── TranscriptBuffer 초기화 ─────────────────────────────────
    const buffer = new TranscriptBuffer(
      // ① 분류 이벤트 → 클라이언트 전달 + 큐 enqueue (actionable 이벤트)
      (event: ClassifiedEvent) => {

        const meetingEvent = {
          id:            randomUUID(),
          type:          event.type,
          confidence:    event.confidence,
          extractedData: event.extractedData,
          rawText:       event.rawText,
          timestamp:     event.timestamp,
          status:        'pending' as const,
        };

        // 이벤트를 UI에 표시 (활동 탭)
        const msg: WebSocketMessage = { type: 'meeting_event', event: meetingEvent };
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify(msg));
        }

        // ACTION_ITEM / STATUS_UPDATE → 실시간 Notion DB 추가
        if (
          workspaceConfig &&
          (event.type === MeetingEventType.ACTION_ITEM ||
           event.type === MeetingEventType.STATUS_UPDATE)
        ) {
          const toolName = event.type === MeetingEventType.ACTION_ITEM
            ? 'add_action_item'
            : 'update_kanban_status';
          // SavedWorkspaceConfig → executor WorkspaceConfig 변환
          const execConfig: import('./services/notion/executor.js').WorkspaceConfig = {
            parentPageId:              workspaceConfig.meetingNotesParentId,
            ...(workspaceConfig.kanbanDbId              ? { kanbanDbId: workspaceConfig.kanbanDbId }                           : {}),
            ...(workspaceConfig.kanbanDataSourceId      ? { kanbanDataSourceId: workspaceConfig.kanbanDataSourceId }           : {}),
            ...(workspaceConfig.kanbanDbSchema          ? { kanbanDbSchema: workspaceConfig.kanbanDbSchema }                   : {}),
            ...(workspaceConfig.actionItemsDbId         ? { actionItemsDbId: workspaceConfig.actionItemsDbId }                 : {}),
            ...(workspaceConfig.actionItemsDataSourceId ? { actionItemsDataSourceId: workspaceConfig.actionItemsDataSourceId } : {}),
            ...(workspaceConfig.actionItemsDbSchema     ? { actionItemsDbSchema: workspaceConfig.actionItemsDbSchema }         : {}),
            ...(pageSnapshot                            ? { snapshot: pageSnapshot }                                           : {}),
            ...(pageKnowledge                           ? { knowledge: pageKnowledge }                                          : {}),
          };
          enqueueNotionAction(toolName, event.extractedData, execConfig, sessionId)
            .catch((err) => console.error(`[proxy] enqueueNotionAction(${toolName}) error:`, err));
        }
      },

      // ② 2분 주기 업데이트 → 회의록 페이지 갱신
      async (segments: BufferedSegment[]) => {
        if (!meetingPageId) return;

        const summary = await generateMeetingUpdate(segments);
        if (!summary) return;

        await enqueue({
          type:      'update-page',
          sessionId,
          pageId:    meetingPageId,
          markdown:  summary,
          section:   '📋 업데이트',
        });
        console.log(`[proxy] queued meeting update (session=${sessionId})`);
      },

      // ③ 음성 명령 감지
      (cmd, originalText) => {
        const commandId = randomUUID();
        const isAutoExec =
          cmd.commandType === 'query_and_display' ||
          cmd.commandType === 'summarize';

        if (isAutoExec && pageKnowledge && meetingPageId) {
          // read-only 명령 → 서버 즉시 실행 (클라이언트 확인 불필요)
          console.log(`[proxy] auto-executing: ${cmd.commandType} (session=${sessionId})`);
          const executor = new KnowledgeExecutor(pageKnowledge, meetingPageId);
          executor.execute(cmd).then((result) => {
            const resultMsg: WsCommandResultMessage = {
              type:        'command_result',
              commandId,
              ok:          result.ok,
              commandType: result.commandType,
              summary:     result.summary,
            };
            if (result.detail) resultMsg.detail = result.detail;
            if (result.error)  resultMsg.error  = result.error;
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(resultMsg));
            console.log(`[proxy] auto-exec result: ${cmd.commandType} ok=${result.ok} (session=${sessionId})`);
          }).catch((err) => {
            const errMsg: WsCommandResultMessage = {
              type: 'command_result', commandId, ok: false,
              commandType: cmd.commandType, summary: '자동 실행 실패', error: String(err),
            };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
          });
        } else {
          // write 명령 or knowledge 미로드 → 클라이언트 토스트로 확인
          const msg: WebSocketMessage = {
            type: 'voice_command', commandId, command: cmd, originalText,
          };
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(msg));
          console.log(`[proxy] voice_command sent: ${cmd.commandType} (session=${sessionId})`);
        }
      },
    );

    // ── Deepgram WebSocket ───────────────────────────────────────
    const dg = new WebSocket(DEEPGRAM_URL, {
      headers: { Authorization: `Token ${apiKey}` },
    });

    dg.on('open', () => {
      console.log('[deepgram] connected');
      dgReady = true;
      for (const chunk of pendingAudio) dg.send(chunk);
      pendingAudio.length = 0;
      const msg: WebSocketMessage = { type: 'status', status: 'ready' };
      client.send(JSON.stringify(msg));
    });

    dg.on('message', (data) => {
      const raw = JSON.parse(data.toString()) as DeepgramResult;
      if (raw.type !== 'Results') return;

      const alt       = raw.channel?.alternatives?.[0];
      const text      = alt?.transcript ?? '';
      if (!text) return;

      const speaker   = alt?.words?.[0]?.speaker ?? 0;
      const timestamp = Math.round((raw.start ?? 0) * 1000);

      const msg: WebSocketMessage = {
        type:       'transcript',
        is_final:   raw.is_final ?? false,
        speaker,
        text,
        timestamp,
        confidence: alt?.confidence ?? 0,
      };
      client.send(JSON.stringify(msg));

      if (raw.is_final) {
        const cleaned = postprocessTranscript(text);
        buffer.addSegment(cleaned, speaker, timestamp);
        console.log(`[transcript] [S${speaker}] ${cleaned}`);
        // 후처리된 텍스트를 클라이언트에도 전달 (위에서 원본 전달 후 교정본 추가)
        if (cleaned !== text) {
          const correctedMsg: WebSocketMessage = {
            type:       'transcript',
            is_final:   true,
            speaker,
            text:       cleaned,
            timestamp,
            confidence: alt?.confidence ?? 0,
          };
          client.send(JSON.stringify(correctedMsg));
        }
      }
    });

    dg.on('error', (err) => {
      console.error('[deepgram] error:', err.message);
      const msg: WebSocketMessage = { type: 'error', message: err.message };
      client.send(JSON.stringify(msg));
    });

    dg.on('close', (code) => {
      console.log(`[deepgram] closed (${code})`);
      if (client.readyState === WebSocket.OPEN) client.close();
    });

    // ── 클라이언트 메시지 처리 ───────────────────────────────────
    client.on('message', async (data, isBinary) => {
      if (isBinary) {
        // 바이너리: PCM 오디오 → Deepgram
        const buf = data instanceof Buffer ? data : Buffer.from(data as ArrayBuffer);
        if (dgReady && dg.readyState === WebSocket.OPEN) {
          dg.send(buf);
        } else {
          if (pendingAudio.reduce((s, b) => s + b.length, 0) < 320_000) {
            pendingAudio.push(buf);
          }
        }
        return;
      }

      // 텍스트: 제어 메시지
      try {
        const msg = JSON.parse(data.toString()) as {
          type:       string;
          config?:    SavedWorkspaceConfig;
          command?:   ParsedCommand;
          commandId?: string;
        };

        // ── 음성 명령 실행 요청 (클라이언트에서 [실행] 클릭) ──────
        if (msg.type === 'command_execute' && msg.command) {
          const commandId = msg.commandId ?? randomUUID();

          if (!meetingPageId || !pageKnowledge) {
            const errMsg: WsCommandResultMessage = {
              type: 'command_result', commandId, ok: false,
              commandType: msg.command.commandType,
              summary: '회의록 또는 워크스페이스 정보가 아직 준비되지 않았습니다.',
              error: 'meeting page or knowledge not ready',
            };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
            return;
          }

          const executor = new KnowledgeExecutor(pageKnowledge, meetingPageId);
          executor.execute(msg.command).then((result) => {
            const resultMsg: WsCommandResultMessage = {
              type: 'command_result', commandId,
              ok: result.ok, commandType: result.commandType, summary: result.summary,
            };
            if (result.detail) resultMsg.detail = result.detail;
            if (result.error)  resultMsg.error  = result.error;
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(resultMsg));
            console.log(`[proxy] command_execute result: ${result.commandType} ok=${result.ok} (session=${sessionId})`);
          }).catch((err) => {
            const errMsg: WsCommandResultMessage = {
              type: 'command_result', commandId, ok: false,
              commandType: msg.command!.commandType,
              summary: '명령 실행 실패', error: String(err),
            };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
          });
          return;
        }

        if (msg.type === 'workspace_config' && msg.config) {
          workspaceConfig = msg.config;

          // ── Redis에서 스키마 + dataSourceId 보완 (extension의 chrome.storage에는 없을 수 있음)
          try {
            const stored = await loadConfig('env-user');
            if (stored) {
              if (stored.kanbanDbSchema         && !workspaceConfig.kanbanDbSchema)
                workspaceConfig.kanbanDbSchema         = stored.kanbanDbSchema;
              if (stored.actionItemsDbSchema    && !workspaceConfig.actionItemsDbSchema)
                workspaceConfig.actionItemsDbSchema    = stored.actionItemsDbSchema;
              if (stored.kanbanDataSourceId     && !workspaceConfig.kanbanDataSourceId)
                workspaceConfig.kanbanDataSourceId     = stored.kanbanDataSourceId;
              if (stored.actionItemsDataSourceId && !workspaceConfig.actionItemsDataSourceId)
                workspaceConfig.actionItemsDataSourceId = stored.actionItemsDataSourceId;
            }
          } catch { /* 스키마 없어도 동작 가능 */ }

          // meetingNotesParentId를 Redis에 저장 — finalize 시 DB ID 오염 방어에 사용
          if (workspaceConfig.meetingNotesParentId) {
            patchConfig({ meetingNotesParentId: workspaceConfig.meetingNotesParentId })
              .catch((err) => console.warn('[proxy] patchConfig meetingNotesParentId 실패:', err));
          }

          console.log(`[proxy] workspace_config received (session=${sessionId}):`, {
            parentPageId:             workspaceConfig.meetingNotesParentId,
            kanbanDbId:               workspaceConfig.kanbanDbId,
            kanbanDataSourceId:       workspaceConfig.kanbanDataSourceId,
            kanbanDbSchema:           workspaceConfig.kanbanDbSchema,
            actionItemsDbId:          workspaceConfig.actionItemsDbId,
            actionItemsDataSourceId:  workspaceConfig.actionItemsDataSourceId,
            actionItemsDbSchema:      workspaceConfig.actionItemsDbSchema,
          });

          // ── parentPageId 사전 검증 ─────────────────────────────
          // 404 or in_trash → 명확한 에러를 클라이언트에 전달하고 페이지 생성 중단
          const parentId = workspaceConfig.meetingNotesParentId;
          const parentPage = await getPage(parentId).catch(() => null);
          if (!parentPage || parentPage.in_trash) {
            const reason = !parentPage
              ? `부모 페이지(${parentId})를 찾을 수 없습니다. Notion integration에 해당 페이지를 공유(Add connections)했는지 확인하세요.`
              : `부모 페이지(${parentId})가 휴지통에 있습니다.`;
            console.error(`[proxy] parentPageId 검증 실패: ${reason}`);
            const errMsg: WebSocketMessage = { type: 'error', message: reason };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
            return; // 페이지 생성 중단
          }

          // ── 프로젝트 지식 로드 (비동기, 회의록 생성과 병렬) ──────────
          loadProjectKnowledge(parentId)
            .then((knowledge) => {
              pageKnowledge = knowledge;
              pageSnapshot  = knowledgeToSnapshot(knowledge);
              buffer.setKnowledge(knowledge); // 명령 감지에 knowledge 주입
              console.log(
                `[proxy] knowledge ready: ${knowledge.databases.length}개 DB, ` +
                `${knowledge.teamMembers.length}명 팀원 (session=${sessionId})`,
              );
            })
            .catch((err) => {
              // knowledge 실패 시 기존 snapshot으로 폴백
              console.warn(`[proxy] knowledge 로드 실패, snapshot 폴백 (session=${sessionId}):`, err);
              takePageSnapshot(parentId, workspaceConfig?.kanbanDbId, workspaceConfig?.actionItemsDbId)
                .then((snap) => { pageSnapshot = snap; })
                .catch(console.warn);
            });

          // 빈 회의록 페이지 생성
          const today = new Date().toLocaleDateString('ko-KR', {
            year: 'numeric', month: '2-digit', day: '2-digit',
          }).replace(/\./g, '-').replace(/\s/g, '').replace(/-$/, '');
          const title = `${today} 회의록`;

          createPageWithMarkdown(
            parentId,
            title,
            buildMeetingTemplate(title),
          ).then((page) => {
            meetingPageId = page.id;
            console.log(`[proxy] meeting page created: ${page.url} (session=${sessionId})`);

            const reply: WebSocketMessage = {
              type:    'meeting_page_created',
              pageId:  page.id,
              pageUrl: page.url,
            };
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify(reply));
            }
          }).catch((err) => {
            const msg = String(err);
            const friendlyMsg = msg.includes('404')
              ? `회의록 페이지 생성 실패 — 부모 페이지(${parentId})에 integration 접근 권한이 없습니다. Notion에서 "Add connections"로 공유하세요.`
              : `회의록 페이지 생성 실패: ${msg}`;
            console.error('[proxy] createPageWithMarkdown error:', msg);
            const errMsg: WebSocketMessage = { type: 'error', message: friendlyMsg };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
          });
        }
      } catch {
        // JSON 파싱 실패 — 무시
      }
    });

    client.on('close', () => {
      console.log(`[proxy] client disconnected (session=${sessionId})`);
      buffer.flush().catch(console.error).finally(() => buffer.destroy());
      unregisterSession(sessionId);
      if (dg.readyState === WebSocket.OPEN) {
        dg.send(JSON.stringify({ type: 'CloseStream' }));
        dg.close();
      }
    });

    client.on('error', (err) => {
      console.error('[proxy] client error:', err.message);
      buffer.destroy();
      unregisterSession(sessionId);
      dg.close();
    });
  });

  wss.on('listening', () => {
    console.log(`[proxy] WebSocket server listening on ws://localhost:${port}`);
  });

  return wss;
}
