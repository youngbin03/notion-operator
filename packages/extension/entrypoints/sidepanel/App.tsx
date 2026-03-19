import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranscriptStore } from '../../src/store/index';
import { useEventStore } from '../../src/store/eventStore';
import { useUiStore } from '../../src/store/uiStore';
import type { ActionResult, MeetingEvent } from '@notion-ai/shared';
import { CompactBar } from './components/CompactBar';
import { ExpandedPanel } from './components/ExpandedPanel';
import Settings from './pages/Settings';

// ── Notion 업데이트 상태 ────────────────────────────────────────
interface NotionUpdateState {
  status: 'ok' | 'error';
  detail: string;
}

// ── 저장 완료 화면 ───────────────────────────────────────────────
function SaveResult({
  pageUrl, actions, summary, meetingMeta, viewsCreated, onClose, onNewRecording,
}: {
  pageUrl?: string;
  actions: ActionResult[];
  summary: string;
  meetingMeta?: { duration?: number; speakerCount?: number; segmentCount?: number };
  viewsCreated?: Array<{ db: string; layout: string; ok: boolean }>;
  onClose: () => void;
  onNewRecording: () => void;
}) {
  const fmtDuration = (ms?: number) => {
    if (!ms) return null;
    const sec = Math.round(ms / 1000);
    return `${Math.floor(sec / 60)}분 ${sec % 60}초`;
  };

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919]">
      <header className="shrink-0 flex items-center px-4 h-11 border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
        <span className="text-[13px] font-medium text-[#37352f] dark:text-[#ffffffcf]">
          회의 종료
        </span>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-3">

        {/* ── 회의 메타 정보 ──────────────────────────────── */}
        {meetingMeta && (
          <div className="flex gap-2 flex-wrap">
            {fmtDuration(meetingMeta.duration) && (
              <span className="px-2.5 py-1 rounded-md bg-[#f7f6f3] dark:bg-[#252525] text-[12px]
                               text-[#37352f] dark:text-[#ffffffcf]">
                {fmtDuration(meetingMeta.duration)}
              </span>
            )}
            {meetingMeta.speakerCount != null && meetingMeta.speakerCount > 0 && (
              <span className="px-2.5 py-1 rounded-md bg-[#f7f6f3] dark:bg-[#252525] text-[12px]
                               text-[#37352f] dark:text-[#ffffffcf]">
                화자 {meetingMeta.speakerCount}명
              </span>
            )}
            {meetingMeta.segmentCount != null && meetingMeta.segmentCount > 0 && (
              <span className="px-2.5 py-1 rounded-md bg-[#f7f6f3] dark:bg-[#252525] text-[12px]
                               text-[#37352f] dark:text-[#ffffffcf]">
                발화 {meetingMeta.segmentCount}건
              </span>
            )}
          </div>
        )}

        {/* ── Notion 페이지 링크 ──────────────────────────── */}
        {pageUrl ? (
          <a href={pageUrl} target="_blank" rel="noreferrer"
             className="flex items-center gap-2.5 px-3 py-2.5 rounded-md
                        bg-[#f0faf4] dark:bg-[#1a2d24] text-[#448361]
                        hover:bg-[#e6f5ec] dark:hover:bg-[#1e3828]
                        transition-colors cursor-pointer">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0">
              <path d="M4.5 2.5h5l4 4v7a1 1 0 01-1 1h-8a1 1 0 01-1-1v-10a1 1 0 011-1z"
                    stroke="currentColor" strokeWidth="1.2"/>
              <path d="M9 2.5v4.5h4.5" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
            <span className="flex-1 text-[13px] truncate font-medium">
              Notion에서 회의록 열기
            </span>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="shrink-0 opacity-60 ml-auto">
              <path d="M5 3h6v6M11 3L3 11" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
          </a>
        ) : (
          <p className="text-[13px] text-[#eb5757]">회의록 페이지 URL을 받지 못했습니다</p>
        )}

        {/* ── 실행된 작업 목록 ────────────────────────────── */}
        {actions.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide">실행된 작업</p>
            {actions.map((a, i) => (
              <div key={i} className="flex items-start gap-2 px-3 py-2 rounded-md
                                      bg-[#f7f6f3] dark:bg-[#252525] text-[13px]">
                <span className="shrink-0 mt-0.5">
                  {a.status === 'ok'
                    ? <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M3 7l3 3 5-5" stroke="#448361" strokeWidth="1.5"/>
                      </svg>
                    : <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M4 4l6 6M10 4l-6 6" stroke="#d44c47" strokeWidth="1.5"/>
                      </svg>
                  }
                </span>
                <span className="flex-1 text-[#37352f] dark:text-[#ffffffcf] break-words">{a.detail}</span>
              </div>
            ))}
          </div>
        )}

        {/* ── 뷰 생성 결과 ───────────────────────────────── */}
        {viewsCreated && viewsCreated.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide">생성된 뷰</p>
            {viewsCreated.map((v, i) => (
              <div key={i} className="flex items-center gap-2 px-3 py-2 rounded-md
                                      bg-[#f7f6f3] dark:bg-[#252525] text-[12px]">
                <span className={v.ok ? 'text-[#448361]' : 'text-[#9b9a97]'}>
                  {v.ok ? '✓' : '–'}
                </span>
                <span className="text-[#37352f] dark:text-[#ffffffcf]">
                  {v.db === 'kanban' ? '칸반 보드' : '마감일 캘린더'} ({v.layout})
                </span>
              </div>
            ))}
          </div>
        )}

        {/* ── 요약 ───────────────────────────────────────── */}
        {summary && (
          <div className="mt-1">
            <p className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide mb-1.5">요약</p>
            <p className="text-[13px] text-[#37352f] dark:text-[#ffffffcf] leading-[1.7] whitespace-pre-line">
              {summary}
            </p>
          </div>
        )}
      </div>

      <footer className="shrink-0 px-4 py-3 border-t border-[#e9e9e7] dark:border-[#2f2f2f] flex gap-2">
        <button onClick={onClose}
                className="flex-1 h-8 rounded-md text-[13px] font-medium
                           text-[#37352f] dark:text-[#ffffffcf]
                           bg-[#f7f6f3] dark:bg-[#252525]
                           hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors">
          닫기
        </button>
        <button onClick={onNewRecording}
                className="flex-1 h-8 rounded-md text-[13px] font-medium
                           text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors">
          새 회의 시작
        </button>
      </footer>
    </div>
  );
}

// ── 상수 ─────────────────────────────────────────────────────────
const SERVER_URL = 'http://localhost:3000';

// ── 메인 앱 ──────────────────────────────────────────────────────
export default function App() {
  const {
    segments, isRecording, elapsed, notionPageId,
    setRecording, setElapsed, setNotionPageId,
    addOrUpdateSegment, clearSegments,
  } = useTranscriptStore();

  const {
    pendingEvents, confirmedEvents,
    addEvent, confirmEvent, dismissEvent, setEventStatus, setAutoMode, autoMode, clearEvents,
  } = useEventStore();

  const { panelMode, isPaused, setPanelMode, setIsPaused } = useUiStore();

  const [page,           setPage]           = useState<'main' | 'settings'>('main');
  const [error,          setError]          = useState<string | null>(null);
  const [saving,         setSaving]         = useState(false);
  const [saveResult,     setSaveResult]     = useState<{
    pageUrl?: string; actions: ActionResult[]; summary: string;
    meetingMeta?: { duration?: number; speakerCount?: number; segmentCount?: number };
    viewsCreated?: Array<{ db: string; layout: string; ok: boolean }>;
  } | null>(null);
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(null);
  const [notionUpdate,   setNotionUpdate]   = useState<NotionUpdateState | null>(null);
  const [meetingPageUrl, setMeetingPageUrl] = useState<string | null>(null);
  const [meetingPageId,  setMeetingPageId]  = useState<string | null>(null);
  // 대기열 토스트는 토스트 스토어 없이 단순 배열로 관리 (오버레이가 주체)
  const [queuedToasts, setQueuedToasts] = useState<{ id: string; event: MeetingEvent; addedAt: number }[]>([]);

  const tickRef           = useRef<ReturnType<typeof setInterval> | null>(null);
  const notionUpdateTimer = useRef<ReturnType<typeof setTimeout>  | null>(null);
  const segSaveTimer      = useRef<ReturnType<typeof setTimeout>  | null>(null);

  // ── segments → session storage 디바운스 저장 (패널 닫아도 유지) ──
  useEffect(() => {
    if (segSaveTimer.current) clearTimeout(segSaveTimer.current);
    segSaveTimer.current = setTimeout(() => {
      const finals = segments.filter((s) => s.isFinal);
      if (finals.length > 0) {
        chrome.storage.session.set({ segments: finals }).catch(() => {});
      }
    }, 500);
  }, [segments]);

  // ── meetingPageUrl, meetingPageId, notionPageId → session storage 저장 ──
  useEffect(() => {
    if (meetingPageUrl) chrome.storage.session.set({ meetingPageUrl }).catch(() => {});
  }, [meetingPageUrl]);
  useEffect(() => {
    if (meetingPageId) chrome.storage.session.set({ meetingPageId }).catch(() => {});
  }, [meetingPageId]);
  useEffect(() => {
    if (notionPageId) chrome.storage.session.set({ notionPageId }).catch(() => {});
  }, [notionPageId]);

  // ── 마운트: 캐시된 상태 로드 ──────────────────────────────────
  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'GET_PAGE_ID' })
      .then((r: { pageId: string | null }) => { if (r?.pageId) setNotionPageId(r.pageId); })
      .catch(() => {});

    chrome.storage.local.get('autoMode', (res) => {
      if (res['autoMode'] !== undefined) setAutoMode(res['autoMode'] as boolean);
    });

    // session storage 복구: 녹음 상태 + 이전 전사 세그먼트 + 페이지 정보
    chrome.storage.session.get(
      ['isRecording', 'isPaused', 'recordingStartedAt', 'segments', 'meetingPageUrl', 'meetingPageId', 'notionPageId'],
      (res: {
        isRecording?: boolean; isPaused?: boolean;
        recordingStartedAt?: number; segments?: unknown[];
        meetingPageUrl?: string; meetingPageId?: string; notionPageId?: string;
      }) => {
        // 이전 세그먼트 복구
        if (Array.isArray(res.segments) && res.segments.length > 0) {
          // clearSegments 후 일괄 복구 (중복 방지)
          clearSegments();
          res.segments.forEach((seg) => addOrUpdateSegment(seg as Parameters<typeof addOrUpdateSegment>[0]));
        }
        // 페이지 정보 복구
        if (res.meetingPageUrl) setMeetingPageUrl(res.meetingPageUrl);
        if (res.meetingPageId) setMeetingPageId(res.meetingPageId);
        if (res.notionPageId) setNotionPageId(res.notionPageId);
        // 녹음 중 복구
        if (res.isRecording) {
          const elapsed = res.recordingStartedAt
            ? Math.floor((Date.now() - res.recordingStartedAt) / 1000)
            : 0;
          setRecording(true);
          setElapsed(elapsed);
          if (res.isPaused) setIsPaused(true);
          setPanelMode('compact');
          startTick();
        }
      },
    );
  }, [setNotionPageId, setAutoMode, setRecording, setElapsed]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 메시지 수신 ───────────────────────────────────────────────
  useEffect(() => {
    const handler = (msg: {
      type: string; pageId?: string; pageUrl?: string;
      isFinal?: boolean; speaker?: number; text?: string;
      timestamp?: number; confidence?: number; error?: string;
      event?: MeetingEvent;
      status?: 'ok' | 'error'; action?: string; detail?: string;
    }) => {
      if (msg.type === 'RECORDING_STARTED') {
        setRecording(true);
        setElapsed(0);
        setIsPaused(false);
        setPanelMode('compact');
        startTick();
      } else if (msg.type === 'RECORDING_STOPPED') {
        stopTick();
        setRecording(false);
        setIsPaused(false);
        setPanelMode('expanded');
      } else if (msg.type === 'NOTION_PAGE_ID' && msg.pageId) {
        setNotionPageId(msg.pageId);
      } else if (msg.type === 'TRANSCRIPT' && msg.text) {
        addOrUpdateSegment({
          speaker:    msg.speaker    ?? 0,
          text:       msg.text,
          timestamp:  msg.timestamp  ?? 0,
          confidence: msg.confidence ?? 0,
          isFinal:    msg.isFinal    ?? false,
        });
      } else if (msg.type === 'MEETING_EVENT' && msg.event) {
        addEvent(msg.event);
        setQueuedToasts((prev) => [...prev, { id: msg.event!.id, event: msg.event!, addedAt: Date.now() }]);
        if (autoMode) {
          handleExecuteEvent(msg.event).catch(console.error);
        }
      } else if (msg.type === 'RECORDING_ERROR') {
        setError(msg.error ?? '녹음 오류 발생');
        stopTick();
        setRecording(false);
      } else if (msg.type === 'NOTION_UPDATE' && msg.status) {
        if (notionUpdateTimer.current) clearTimeout(notionUpdateTimer.current);
        setNotionUpdate({ status: msg.status, detail: msg.detail ?? '' });
        notionUpdateTimer.current = setTimeout(() => setNotionUpdate(null), 3000);
      } else if (msg.type === 'MEETING_PAGE_CREATED') {
        if (msg.pageUrl) setMeetingPageUrl(msg.pageUrl);
        if (msg.pageId) setMeetingPageId(msg.pageId);
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, [setNotionPageId, addOrUpdateSegment, setRecording, addEvent, autoMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 틱 관리 ──────────────────────────────────────────────────
  const stopTick = () => {
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
  };

  const startTick = () => {
    stopTick();
    tickRef.current = setInterval(() => {
      setElapsed(useTranscriptStore.getState().elapsed + 1);
    }, 1000);
  };

  const getTabId = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id;
  };

  // ── 이벤트 실행 (Notion API) ──────────────────────────────────
  const handleExecuteEvent = async (event: MeetingEvent, editedData?: Record<string, unknown>) => {
    const { notionJwt, workspaceConfig } = await chrome.storage.local.get(
      ['notionJwt', 'workspaceConfig'],
    ) as { notionJwt?: string; workspaceConfig?: unknown };

    if (!workspaceConfig) return;
    setEventStatus(event.id, 'executing');

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;

      const res  = await fetch(`${SERVER_URL}/api/events/execute`, {
        method: 'POST', headers,
        body: JSON.stringify({
          event: editedData ? { ...event, extractedData: editedData } : event,
          workspaceConfig,
        }),
      });
      const data = await res.json() as { ok: boolean; error?: string };
      setEventStatus(event.id, data.ok ? 'done' : 'error');
    } catch {
      setEventStatus(event.id, 'error');
    }
  };

  const handleConfirmEvent = (id: string, editedData?: Record<string, unknown>) => {
    const event = [...pendingEvents, ...confirmedEvents].find((e) => e.id === id);
    if (!event) return;
    confirmEvent(id, editedData);
    handleExecuteEvent(event, editedData).catch(console.error);
  };

  const handleDismissEvent = (id: string) => { dismissEvent(id); };

  const handleBulkAcceptToasts = (ids: string[]) => {
    const idSet = new Set(ids);
    ids.forEach((id) => {
      // pendingEvents 또는 queuedToasts에서 이벤트 찾기
      const event = pendingEvents.find((e) => e.id === id)
        ?? queuedToasts.find((t) => t.id === id)?.event;
      if (event) {
        confirmEvent(id);
        handleExecuteEvent(event).catch(console.error);
      }
    });
    setQueuedToasts((prev) => prev.filter((t) => !idSet.has(t.id)));
  };

  // ── 녹음 시작 (사이드패널에서 최초 시작) ─────────────────────
  const startRecording = useCallback(async () => {
    setError(null);
    setSaveResult(null);
    clearSegments();
    clearEvents();
    setQueuedToasts([]);
    setElapsed(0);
    setMeetingPageUrl(null);
    setMeetingPageId(null);
    setNotionUpdate(null);
    // stale notionPageId 세션 스토리지 정리 (이전 세션의 DB ID가 오염되지 않도록)
    await chrome.storage.session.remove(['meetingPageId', 'meetingPageUrl', 'notionPageId']).catch(() => {});

    const tabId = await getTabId();
    if (!tabId) { setError('활성 탭을 찾을 수 없습니다.'); return; }

    const { workspaceConfig } = await chrome.storage.local.get('workspaceConfig') as {
      workspaceConfig?: unknown;
    };

    // workspaceConfig 없어도 현재 notionPageId를 meetingNotesParentId로 사용해 WS에 전달
    const currentPageId = useTranscriptStore.getState().notionPageId;
    const wsCfg = workspaceConfig as { meetingNotesParentId?: string } | undefined;
    const configToSend = (wsCfg?.meetingNotesParentId)
      ? workspaceConfig
      : (currentPageId ? { ...(wsCfg ?? {}), meetingNotesParentId: currentPageId } : workspaceConfig);

    const res = await chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId, workspaceConfig: configToSend })
      .catch((e: Error) => ({ ok: false, error: String(e) })) as { ok: boolean; error?: string };

    if (!res.ok) { setError(res.error ?? '녹음을 시작할 수 없습니다.'); return; }

    setRecording(true);
    setIsPaused(false);
    setRecordingStartedAt(Date.now());
    setPanelMode('compact');
    startTick();
  }, [clearSegments, clearEvents, setElapsed, setRecording, setIsPaused, setPanelMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 일시정지 ─────────────────────────────────────────────────
  const handlePause = useCallback(async () => {
    stopTick();
    setIsPaused(true);
    const tabId = await getTabId();
    if (tabId) await chrome.runtime.sendMessage({ type: 'PAUSE_RECORDING', tabId }).catch(() => {});
  }, [setIsPaused]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 재개 ─────────────────────────────────────────────────────
  const handleResume = useCallback(async () => {
    startTick();
    setIsPaused(false);
    const tabId = await getTabId();
    if (tabId) await chrome.runtime.sendMessage({ type: 'RESUME_RECORDING', tabId }).catch(() => {});
  }, [setIsPaused]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 녹음 중지 (CompactBar 확인 후) ───────────────────────────
  const handleStop = useCallback(async () => {
    stopTick();
    setRecording(false);
    setIsPaused(false);
    setPanelMode('expanded');
    const tabId = await getTabId();
    await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', tabId }).catch(() => {});
  }, [setRecording, setIsPaused, setPanelMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 회의 종료 & Notion 저장 (finalize) ──────────────────────
  const handleSave = async () => {
    stopTick();
    setRecording(false);
    setIsPaused(false);
    const tabId = await getTabId();
    await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', tabId }).catch(() => {});

    // transcript 백업 (에러 복구용)
    const finalSegments = segments.filter((s) => s.isFinal);
    chrome.storage.local.set({ transcriptBackup: finalSegments }).catch(() => {});

    setSaving(true);
    setError(null);

    try {
      const { notionJwt, workspaceConfig } = await chrome.storage.local.get(
        ['notionJwt', 'workspaceConfig'],
      ) as { notionJwt?: string; workspaceConfig?: unknown };

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;

      // meetingNotesParentId 우선 — URL 기반 notionPageId는 칸반 DB 등 오염 가능성 있음
      const wsCfg = workspaceConfig as { meetingNotesParentId?: string } | undefined;
      const effectiveParentId = wsCfg?.meetingNotesParentId ?? notionPageId;

      const res = await fetch(`${SERVER_URL}/api/meetings/finalize`, {
        method: 'POST', headers,
        body: JSON.stringify({
          transcriptSegments: segments,
          notionPageId: effectiveParentId,
          meetingPageId,
          meetingPageUrl,
          workspaceConfig: workspaceConfig ?? {},
          startedAt: recordingStartedAt,
          endedAt: Date.now(),
        }),
      });

      const data = await res.json() as {
        ok: boolean; pageUrl?: string; actions?: ActionResult[];
        summary?: string; error?: string;
        meetingMeta?: { duration?: number; speakerCount?: number; segmentCount?: number };
        viewsCreated?: Array<{ db: string; layout: string; ok: boolean }>;
      };

      if (data.ok) {
        setSaveResult({
          pageUrl: data.pageUrl,
          actions: data.actions ?? [],
          summary: data.summary ?? '',
          meetingMeta: data.meetingMeta,
          viewsCreated: data.viewsCreated,
        });
        // 백업 정리
        chrome.storage.local.remove('transcriptBackup').catch(() => {});
      } else {
        setError(data.error ?? 'AI 회의록 생성 실패');
      }
    } catch (err) {
      setError(`서버 연결 실패: ${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleAutoMode = () => {
    const next = !autoMode;
    setAutoMode(next);
    chrome.storage.local.set({ autoMode: next });
  };

  // ── 에러 발생 시 백업에서 다시 시도 ─────────────────────────
  const handleRetryFromBackup = async () => {
    const { transcriptBackup } = await chrome.storage.local.get('transcriptBackup') as {
      transcriptBackup?: unknown[];
    };
    if (!transcriptBackup || transcriptBackup.length === 0) {
      setError('백업된 전사 데이터가 없습니다.');
      return;
    }
    // 백업 세그먼트 복구
    clearSegments();
    transcriptBackup.forEach((seg) => addOrUpdateSegment(seg as Parameters<typeof addOrUpdateSegment>[0]));
    setError(null);
    // 바로 finalize 재시도
    handleSave();
  };

  // ── 설정 페이지 ──────────────────────────────────────────────
  if (page === 'settings') {
    return <Settings onBack={() => setPage('main')} />;
  }

  // ── 저장 완료 화면 ────────────────────────────────────────────
  if (saveResult) {
    return (
      <SaveResult
        pageUrl={saveResult.pageUrl}
        actions={saveResult.actions}
        summary={saveResult.summary}
        meetingMeta={saveResult.meetingMeta}
        viewsCreated={saveResult.viewsCreated}
        onClose={() => { setSaveResult(null); clearSegments(); }}
        onNewRecording={() => {
          setSaveResult(null);
          clearSegments();
          clearEvents();
          startRecording();
        }}
      />
    );
  }

  // ── 녹음 중 compact 모드 ──────────────────────────────────────
  if (isRecording && panelMode === 'compact') {
    return (
      <div className="flex flex-col h-screen bg-white dark:bg-[#191919]">
        <div className="flex-1" />
        <CompactBar
          elapsed={elapsed}
          isPaused={isPaused}
          onPause={handlePause}
          onResume={handleResume}
          onStop={handleStop}
          onExpand={() => setPanelMode('expanded')}
        />
      </div>
    );
  }

  // ── 메인: ExpandedPanel ───────────────────────────────────────
  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919] text-[#37352f] dark:text-[#ffffffcf]">
      <ExpandedPanel
        segments={segments}
        isRecording={isRecording}
        elapsed={elapsed}
        pendingEvents={pendingEvents}
        confirmedEvents={confirmedEvents}
        queuedToasts={queuedToasts}
        onCollapse={() => {}}
        notionPageId={notionPageId}
        meetingPageUrl={meetingPageUrl}
        notionUpdate={notionUpdate}
        saving={saving}
        error={error}
        autoMode={autoMode}
        onConfirm={handleConfirmEvent}
        onDismiss={handleDismissEvent}
        onSave={handleSave}
        onClearError={() => setError(null)}
        onToggleAutoMode={handleToggleAutoMode}
        onSettings={() => setPage('settings')}
        onBulkAcceptToasts={handleBulkAcceptToasts}
        onRetry={error ? handleRetryFromBackup : undefined}
        onNewRecording={async () => {
          if (isRecording) {
            stopTick();
            setRecording(false);
            setIsPaused(false);
            const tabId = await getTabId();
            await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', tabId }).catch(() => {});
          }
          clearSegments();
          clearEvents();
          startRecording();
        }}
        isPaused={isPaused}
        onPause={handlePause}
        onResume={handleResume}
        onStop={handleStop}
      />
      {/* 녹음 중이 아닐 때만 시작 버튼 표시 */}
      {!isRecording && segments.length === 0 && (
        <div className="shrink-0 px-3 pb-3 pt-0 -mt-2.5">
          <button
            onClick={startRecording}
            className="w-full h-9 rounded-md text-[13px] font-medium
                       text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors
                       flex items-center justify-center gap-2"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <circle cx="6" cy="6" r="3" fill="white"/>
            </svg>
            녹음 시작
          </button>
        </div>
      )}
    </div>
  );
}
