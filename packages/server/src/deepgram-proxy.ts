import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import type { WebSocketMessage, WsCommandResultMessage } from '@notion-ai/shared';
import type { SavedWorkspaceConfig } from '@notion-ai/shared';
import { TranscriptBuffer } from './services/transcription/buffer.js';
import { postprocessTranscript } from './services/transcription/postprocess.js';
import type { ClassifiedEvent } from './services/ai/classifier.js';
import { createPageWithMarkdown, createMeetingDbPage, getPage } from './services/notion/pages.js';
import { registerSession, unregisterSession, enqueue, markSessionHasKnowledge } from './services/queue/notionQueue.js';
import { loadConfig, patchConfig } from './services/config.js';
import { takePageSnapshot, type PageSnapshot } from './services/notion/page-snapshot.js';
import { KnowledgeSession, fetchSampleItems } from './services/notion/knowledge-session.js';
import type { ParsedCommand } from '@notion-ai/shared';
import { FOOTER_SENTINEL, BANNER_RECORDING, ATTENDEE_PLACEHOLDER } from './constants.js';
import { parsePageStructure } from './services/notion/schema-parser.js';
import { generateSemanticMap, buildFallbackSemanticMap } from './services/ai/semantic-mapper.js';
import { getCachedSemanticMap, cacheSemanticMap } from './services/notion/semantic-cache.js';
import { saveSemanticMapToNotion, hashStructure } from './services/notion/semantic-page.js';
import { registerPrefetch, unregisterPrefetch, cachePrefetchStructure } from './services/notion/prefetch-registry.js';
import { notionFetch } from './services/notion/client.js';
import { MeetingEventType } from './services/ai/classifier.js';
import { generateBriefing } from './services/ai/briefing.js';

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

function buildMeetingTemplate(_title: string): string {
  const date = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
  });
  // BANNER_RECORDING은 원본 그대로 사용 — finalize에서 정확히 매치해야 하므로
  // 날짜는 배너 바로 아래 별도 줄로 삽입
  return [
    BANNER_RECORDING,
    `> ${date}`,
    '',
    '## 참석자',
    '',
    ATTENDEE_PLACEHOLDER,
    '',
    '## 📌 실시간 기록',
    '',
    FOOTER_SENTINEL,
  ].join('\n');
}


// ── 시맨틱 맵 백그라운드 프리페치 ─────────────────────────────────

async function prefetchSemanticMap(parentPageId: string): Promise<void> {
  // 재확인 — 동시 요청으로 이미 채워진 경우 스킵
  const existing = await getCachedSemanticMap(parentPageId);
  if (existing) {
    console.log(`[proxy/prefetch] 캐시 이미 존재 — 스킵: ${parentPageId}`);
    return;
  }

  const structure = await parsePageStructure(parentPageId);
  // PageStructure 캐시 → KnowledgeSession이 Phase A를 다시 호출하지 않도록
  cachePrefetchStructure(parentPageId, structure);

  const sampleMap = await fetchSampleItems(structure.databases);

  let map = await generateSemanticMap(structure, sampleMap);
  if (Object.keys(map.databases).length === 0) {
    map = buildFallbackSemanticMap(structure);
  }

  map._structureHash = hashStructure(structure);
  await cacheSemanticMap(parentPageId, map);

  // Notion 페이지 저장 — fire-and-forget
  saveSemanticMapToNotion(parentPageId, map, structure).catch((err) =>
    console.warn('[proxy/prefetch] Notion 저장 실패 (non-critical):', String(err)),
  );

  console.log(
    `[proxy/prefetch] 완료: ${parentPageId} ` +
    `(DB ${Object.keys(map.databases).length}개, 어휘 ${Object.keys(map.vocabulary).length}개)`,
  );
}


// ── 참석자 이름 추출 ────────────────────────────────────────────────

function extractAttendeeNames(
  text: string,
  teamMembers: Array<{ name: string }>,
): string[] {
  const names: string[] = [];

  // 1. teamMembers에서 텍스트에 포함된 이름 매칭
  for (const m of teamMembers) {
    if (!m.name) continue;
    if (text.includes(m.name)) {
      names.push(m.name);
      continue;
    }
    // 성 제외 이름 매칭 (3자 이상 풀네임에서 성 제외: "김성은" → "성은")
    if (m.name.length >= 3) {
      const shortName = m.name.substring(1);
      if (text.includes(shortName)) names.push(m.name);
    }
  }

  // 2. teamMembers에서 못 찾으면 — 패턴 기반 추출
  // "참석자는 A, B" / "참여자 A B" / "회의참여자는 A B"
  if (names.length === 0) {
    const match = text.match(/(?:참석자|참여자|참가자)[는은\s:]*(.+)/);
    if (match?.[1]) {
      const raw = match[1].replace(/입니다|이요|이에요|요|다/g, '').trim();
      // 쉼표, 공백, "그리고", "랑", "하고" 등으로 분리
      const parts = raw.split(/[,、]\s*|\s+(?:그리고|랑|하고|와|과)\s+|\s+/).filter(Boolean);
      // 2~4글자 한글 이름만 추출
      for (const part of parts) {
        if (/^[가-힣]{2,4}$/.test(part)) names.push(part);
      }
    }
  }

  return names;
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
    let pageSnapshot:     PageSnapshot     | null = null;
    let knowledgeSession: KnowledgeSession | null = null;
    let currentAttendees: string[] = [];

    // 세션 레지스트리에 등록: worker → WS 알림 경로
    registerSession(sessionId, (msg) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify(msg));
      }
    });

    // ── TranscriptBuffer 초기화 ─────────────────────────────────
    const buffer = new TranscriptBuffer(
      // ① 분류 이벤트 → 클라이언트 전달
      (event: ClassifiedEvent) => {

        // knowledge/semanticMap 세션: ACTION_ITEM/STATUS_UPDATE는 voice command 파이프라인이 처리.
        // 이 두 타입을 client로 보내면 extension이 /events/execute(레거시 경로)를
        // 호출할 수 있으므로, knowledge 로드 완료 후에는 전달하지 않는다.
        const hasContext = knowledgeSession?.isReady() ?? false;
        if (hasContext && (event.type === 'ACTION_ITEM' || event.type === 'STATUS_UPDATE')) {
          console.log(`[proxy] classifier event skipped (knowledge session): ${event.type}`);
          return;
        }

        // ── ATTENDEE 감지 → 회의록 참석자 섹션 업데이트 ────────────
        if (event.type === MeetingEventType.ATTENDEE && meetingPageId) {
          const names = extractAttendeeNames(event.rawText, knowledgeSession?.getTeamMembers() ?? []);
          if (names.length > 0) {
            // 새로 감지된 이름을 기존 참석자에 추가 (중복 제거)
            const prev = new Set(currentAttendees);
            for (const n of names) prev.add(n);
            const updated = [...prev];

            if (updated.length > currentAttendees.length || currentAttendees.length === 0) {
              const oldText = currentAttendees.length > 0
                ? currentAttendees.join(', ')
                : ATTENDEE_PLACEHOLDER;
              const newText = updated.join(', ');
              currentAttendees = updated;

              notionFetch(`/pages/${meetingPageId}/markdown`, {
                method: 'PATCH',
                body: JSON.stringify({
                  type: 'update_content',
                  update_content: {
                    content_updates: [{ old_str: oldText, new_str: newText }],
                  },
                }),
              }).then(() => {
                console.log(`[proxy] 참석자 업데이트: ${newText}`);
              }).catch((err) => {
                console.warn(`[proxy] 참석자 업데이트 실패:`, String(err));
              });
            }
          }
        }

        // 활동 탭에 표시하지 않을 이벤트 유형 필터링
        // ATTENDEE: 참석자 감지 (위에서 자동 처리됨)
        // NO_ACTION: 인사, 잡담 등 실행 불가 이벤트
        // DISCUSSION / REFERENCE: 정보성 이벤트 (액션 불필요)
        const nonActionableTypes: string[] = ['ATTENDEE', 'NO_ACTION', 'DISCUSSION', 'REFERENCE'];
        if (nonActionableTypes.includes(event.type)) {
          return;
        }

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
      },

      // ② 주기적 전사 기록 비활성화 (실시간 명령 결과만 기록)
      undefined,

      // ③ 음성 명령 감지
      (cmd, originalText) => {
        const commandId = randomUUID();
        const isAutoExec =
          cmd.commandType === 'query_and_display' ||
          cmd.commandType === 'summarize' ||
          cmd.commandType === 'fetch_page' ||
          cmd.commandType === 'query_sub_db' ||
          cmd.commandType === 'update_properties' ||
          cmd.commandType === 'move_items' ||
          cmd.commandType === 'create_items';

        const sendResult = (result: { ok: boolean; commandType: string; summary: string; detail?: string; error?: string }) => {
          const resultMsg: WsCommandResultMessage = {
            type: 'command_result', commandId,
            ok: result.ok, commandType: result.commandType as ParsedCommand['commandType'], summary: result.summary,
          };
          if (result.detail) resultMsg.detail = result.detail;
          if (result.error)  resultMsg.error  = result.error;
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(resultMsg));
        };

        if (isAutoExec && meetingPageId) {
          // 음성 명령 → 서버 즉시 실행 (read/write 모두 자동 실행)
          // hasSemanticMap() = Phase B 완료 → 명령 수신 가능 (Phase C 미완료면 내부 큐에 보관)
          console.log(`[proxy] auto-executing: ${cmd.commandType} (session=${sessionId})`);
          const execPromise = knowledgeSession?.hasSemanticMap()
            ? knowledgeSession.executeCommand(cmd, meetingPageId, commandId)
            : null;

          if (execPromise) {
            execPromise.then(sendResult).catch((err) => {
              sendResult({ ok: false, commandType: cmd.commandType, summary: '자동 실행 실패', error: String(err) });
            });
          } else {
            // Phase A/B도 미완료 → 클라이언트 토스트로 대기
            const msg: WebSocketMessage = { type: 'voice_command', commandId, command: cmd, originalText };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(msg));
            console.log(`[proxy] voice_command sent (Phase B 미완료): ${cmd.commandType} (session=${sessionId})`);
          }
        } else {
          // navigate 등 나머지 명령 or 컨텍스트 미로드 → 클라이언트 토스트로 확인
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

          if (!meetingPageId || !knowledgeSession?.hasSemanticMap()) {
            const errMsg: WsCommandResultMessage = {
              type: 'command_result', commandId, ok: false,
              commandType: msg.command.commandType,
              summary: '회의록 또는 워크스페이스 정보가 아직 준비되지 않았습니다.',
              error: 'meeting page or knowledge session not ready',
            };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(errMsg));
            return;
          }

          knowledgeSession.executeCommand(msg.command, meetingPageId, commandId).then((result) => {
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

          // meetingNotesParentId를 Redis에 저장
          if (workspaceConfig.meetingNotesParentId) {
            patchConfig({ meetingNotesParentId: workspaceConfig.meetingNotesParentId })
              .catch((err) => console.warn('[proxy] patchConfig meetingNotesParentId 실패:', err));
          }

          console.log(`[proxy] workspace_config received (session=${sessionId}):`, {
            parentPageId: workspaceConfig.meetingNotesParentId,
            teamMembers:  workspaceConfig.teamMembers?.length ?? 0,
          });

          // ── parentPageId 사전 검증 ─────────────────────────────
          // 404 or in_trash → 명확한 에러를 클라이언트에 전달하고 페이지 생성 중단
          const parentId = workspaceConfig.meetingNotesParentId;

          // 캐시 없으면 백그라운드 프리페치 시작 (검증/KnowledgeSession 초기화와 병렬)
          getCachedSemanticMap(parentId).then((cached) => {
            if (cached) {
              console.log(`[proxy] 시맨틱 맵 캐시 히트 (프리페치 스킵): ${parentId}`);
            } else {
              console.log(`[proxy] 시맨틱 맵 캐시 없음 — 백그라운드 프리페치 시작: ${parentId}`);
              const p = prefetchSemanticMap(parentId)
                .catch((err) => console.warn('[proxy] 프리페치 실패 (non-critical):', String(err)))
                .finally(() => unregisterPrefetch(parentId));
              registerPrefetch(parentId, p);
            }
          }).catch(() => { /* non-critical */ });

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

          // ── KnowledgeSession 초기화 (Phase A→B→C, 비동기) ────────
          knowledgeSession = new KnowledgeSession();
          // 대기 큐 결과를 클라이언트로 전달하는 콜백 등록
          knowledgeSession.setResultHandler((msg) => {
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(msg));
          });
          knowledgeSession.initialize(parentId, buffer)
            .then(async () => {
              markSessionHasKnowledge(sessionId); // BullMQ 레거시 DB 작업 스킵 플래그
              const map = knowledgeSession!.getSemanticMap();
              console.log(
                `[proxy] KnowledgeSession ready: ` +
                `${map ? Object.keys(map.databases).length : 0}개 DB, ` +
                `${knowledgeSession!.getTeamMembers().length}명 팀원 ` +
                `(session=${sessionId})`,
              );

              // 예측 브리핑 생성 (Phase C 완료 후, non-critical)
              try {
                const briefing = await generateBriefing(
                  parentId,
                  knowledgeSession!.getSemanticMap(),
                  knowledgeSession!.getItemIndex(),
                );
                if (briefing && client.readyState === WebSocket.OPEN) {
                  client.send(JSON.stringify({
                    type:     'briefing',
                    markdown: briefing.markdown,
                    meta: {
                      meetingCount: briefing.meetingCount,
                      entityCount:  briefing.entityCount,
                    },
                  } satisfies WebSocketMessage));
                  console.log(`[proxy] briefing 전송 (${briefing.meetingCount}회 기반, ${briefing.entityCount}개 엔티티)`);
                }
              } catch (err) {
                console.warn('[proxy] briefing 생성 실패 (non-critical):', String(err));
              }
            })
            .catch((err) => {
              // KnowledgeSession 실패 시 snapshot으로 폴백
              console.warn(`[proxy] KnowledgeSession 초기화 실패, snapshot 폴백 (session=${sessionId}):`, err);
              takePageSnapshot(parentId)
                .then((snap) => { pageSnapshot = snap; })
                .catch(console.warn);
            });

          // 회의록 페이지 생성 — Phase B 완료 후 회의록 DB 탐색, 폴백으로 자식 페이지
          const today = new Date().toLocaleDateString('ko-KR', {
            year: 'numeric', month: '2-digit', day: '2-digit',
          }).replace(/\./g, '-').replace(/\s/g, '').replace(/-$/, '');
          const title = `${today} 회의록`;
          const template = buildMeetingTemplate(title);

          // Phase B 대기 후 DB 항목으로 생성 시도 (최대 30초 타임아웃)
          const ks = knowledgeSession;
          Promise.race([
            ks.whenPhaseBReady,
            new Promise<void>((r) => setTimeout(r, 30_000)),
          ]).then(async () => {
            const meetingDb = ks.findMeetingNotesDb();
            if (meetingDb) {
              console.log(`[proxy] 회의록 DB 발견: ${meetingDb.databaseId} (titleProp=${meetingDb.titleProp})`);
              return createMeetingDbPage(
                meetingDb.databaseId, title, meetingDb.titleProp, meetingDb.dateProp, template,
              );
            }
            // 회의록 DB 없으면 기존 방식 (자식 페이지)
            console.log(`[proxy] 회의록 DB 없음 → 자식 페이지로 생성`);
            return createPageWithMarkdown(parentId, title, template);
          }).then((page) => {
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
