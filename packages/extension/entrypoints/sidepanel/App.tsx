import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranscriptStore } from '../../src/store/index';
import { useEventStore } from '../../src/store/eventStore';
import type { TranscriptSegment, ActionResult, MeetingEvent } from '@notion-ai/shared';
import { NotionConnect } from './components/NotionConnect';
import { EventCard } from './components/EventCard';
import Settings from './pages/Settings';

// ── Notion 업데이트 인디케이터 ────────────────────────────────────
interface NotionUpdateState {
  status: 'ok' | 'error';
  detail: string;
  ts:     number;
}

function NotionUpdateBadge({ update }: { update: NotionUpdateState }) {
  return (
    <div className={[
      'flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[12px] transition-all',
      update.status === 'ok'
        ? 'bg-[#f0faf4] dark:bg-[#1a2d24] text-[#448361]'
        : 'bg-[#fbe4e4] dark:bg-[#3d2121] text-[#eb5757]',
    ].join(' ')}>
      {update.status === 'ok'
        ? <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5"/></svg>
        : <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/></svg>
      }
      <span>{update.detail}</span>
    </div>
  );
}

const SERVER_URL = 'http://localhost:3000';

// ── 시간 포맷 ───────────────────────────────────────────────────
const fmtSec = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const fmtMs = (ms: number) => fmtSec(Math.floor(ms / 1000));

// ── 화자 색상 (Notion 스타일 파스텔) ─────────────────────────────
const SPEAKER_COLORS = [
  'text-[#2270e0]', 'text-[#d44c47]', 'text-[#6940a5]',
  'text-[#cb7b2c]', 'text-[#448361]',
];
const speakerColor = (s: number) => SPEAKER_COLORS[s % SPEAKER_COLORS.length]!;

// ── 세그먼트 행 ─────────────────────────────────────────────────
function SegmentRow({ seg }: { seg: TranscriptSegment }) {
  return (
    <div className="flex gap-3 py-[7px] group">
      <div className="shrink-0 w-[52px] text-right">
        <span className="text-[11px] text-[#9b9a97] font-mono tabular-nums opacity-0 group-hover:opacity-100 transition-opacity">
          {fmtMs(seg.timestamp)}
        </span>
      </div>
      <div className="flex-1 min-w-0">
        <span className={`text-[11px] font-medium mr-1.5 ${speakerColor(seg.speaker)}`}>
          화자 {seg.speaker + 1}
        </span>
        <span className={[
          'text-[14px] leading-[1.6]',
          seg.isFinal
            ? 'text-[#37352f] dark:text-[#ffffffcf]'
            : 'text-[#9b9a97] italic',
        ].join(' ')}>
          {seg.text}
        </span>
      </div>
    </div>
  );
}

// ── 저장 결과 화면 ──────────────────────────────────────────────
function SaveResult({
  pageUrl, actions, summary, onClose, onNewRecording,
}: {
  pageUrl?: string;
  actions: ActionResult[];
  summary: string;
  onClose: () => void;
  onNewRecording: () => void;
}) {
  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919]">
      {/* 헤더 */}
      <header className="shrink-0 flex items-center px-4 h-11 border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
        <span className="text-[13px] font-medium text-[#37352f] dark:text-[#ffffffcf]">
          저장 완료
        </span>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-3">
        {/* Notion 링크 */}
        {pageUrl ? (
          <a href={pageUrl} target="_blank" rel="noreferrer"
             className="flex items-center gap-2.5 px-3 py-2.5 rounded-md
                        bg-[#f7f6f3] dark:bg-[#252525] hover:bg-[#efedea] dark:hover:bg-[#2f2f2f]
                        transition-colors cursor-pointer">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0 opacity-60">
              <path d="M4.5 2.5h5l4 4v7a1 1 0 01-1 1h-8a1 1 0 01-1-1v-10a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.2"/>
              <path d="M9 2.5v4.5h4.5" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
            <span className="flex-1 text-[13px] text-[#37352f] dark:text-[#ffffffcf] truncate">
              Notion에서 회의록 열기
            </span>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="shrink-0 opacity-40">
              <path d="M5 3h6v6M11 3L3 11" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
          </a>
        ) : (
          <p className="text-[13px] text-[#eb5757]">회의록 페이지 URL을 받지 못했습니다</p>
        )}

        {/* 실행된 작업 */}
        {actions.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide">실행된 작업</p>
            {actions.map((a, i) => (
              <div key={i} className="flex items-start gap-2 px-3 py-2 rounded-md bg-[#f7f6f3] dark:bg-[#252525] text-[13px]">
                <span className="shrink-0 mt-0.5">
                  {a.status === 'ok'
                    ? <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M3 7l3 3 5-5" stroke="#448361" strokeWidth="1.5"/></svg>
                    : <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 4l6 6M10 4l-6 6" stroke="#d44c47" strokeWidth="1.5"/></svg>
                  }
                </span>
                <span className="flex-1 text-[#37352f] dark:text-[#ffffffcf] break-words">{a.detail}</span>
              </div>
            ))}
          </div>
        )}

        {/* AI 요약 */}
        {summary && (
          <div className="mt-1">
            <p className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide mb-1.5">요약</p>
            <p className="text-[13px] text-[#37352f] dark:text-[#ffffffcf] leading-[1.7] whitespace-pre-line">
              {summary}
            </p>
          </div>
        )}
      </div>

      {/* 하단 버튼 */}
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
          새 녹음 시작
        </button>
      </footer>
    </div>
  );
}

// ── 메인 앱 ────────────────────────────────────────────────────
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

  const [page,           setPage]           = useState<'main' | 'settings'>('main');
  const [error,          setError]          = useState<string | null>(null);
  const [saving,         setSaving]         = useState(false);
  const [saveResult,     setSaveResult]     = useState<{
    pageUrl?: string; actions: ActionResult[]; summary: string;
  } | null>(null);
  const [eventsOpen,     setEventsOpen]     = useState(true);
  const [notionUpdate,   setNotionUpdate]   = useState<NotionUpdateState | null>(null);
  const [meetingPageUrl, setMeetingPageUrl] = useState<string | null>(null);
  const notionUpdateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const tickRef   = useRef<ReturnType<typeof setInterval> | null>(null);

  // 마운트: 캐시된 Notion 페이지 ID + autoMode 설정 로드
  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'GET_PAGE_ID' })
      .then((r: { pageId: string | null }) => { if (r?.pageId) setNotionPageId(r.pageId); })
      .catch(() => {});

    chrome.storage.local.get('autoMode', (res) => {
      if (res['autoMode'] !== undefined) setAutoMode(res['autoMode'] as boolean);
    });
  }, [setNotionPageId, setAutoMode]);

  // 메시지 수신 (background 릴레이)
  useEffect(() => {
    const handler = (msg: {
      type: string; pageId?: string; pageUrl?: string;
      isFinal?: boolean; speaker?: number; text?: string;
      timestamp?: number; confidence?: number; error?: string;
      event?: MeetingEvent;
      status?: 'ok' | 'error'; action?: string; detail?: string;
    }) => {
      if (msg.type === 'NOTION_PAGE_ID' && msg.pageId) {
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
        if (autoMode) {
          handleExecuteEvent(msg.event).catch(console.error);
        }
      } else if (msg.type === 'RECORDING_ERROR') {
        setError(msg.error ?? '녹음 오류 발생');
        stopTick();
        setRecording(false);
      } else if (msg.type === 'NOTION_UPDATE' && msg.status) {
        if (notionUpdateTimer.current) clearTimeout(notionUpdateTimer.current);
        setNotionUpdate({ status: msg.status, detail: msg.detail ?? '', ts: Date.now() });
        notionUpdateTimer.current = setTimeout(() => setNotionUpdate(null), 3000);
      } else if (msg.type === 'MEETING_PAGE_CREATED' && msg.pageUrl) {
        setMeetingPageUrl(msg.pageUrl);
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, [setNotionPageId, addOrUpdateSegment, setRecording, addEvent, autoMode]);

  // 새 세그먼트 → 자동 스크롤
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [segments.length]);

  const stopTick = () => {
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
  };

  const getTabId = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id;
  };

  // ── 이벤트 실행 (Notion) ─────────────────────────────────────────
  const handleExecuteEvent = async (event: MeetingEvent, editedData?: Record<string, unknown>) => {
    const { notionJwt, workspaceConfig } = await chrome.storage.local.get(
      ['notionJwt', 'workspaceConfig'],
    ) as { notionJwt?: string; workspaceConfig?: unknown };

    if (!workspaceConfig) return;

    setEventStatus(event.id, 'executing');

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;

      const payload = {
        event: editedData ? { ...event, extractedData: editedData } : event,
        workspaceConfig,
      };

      const res  = await fetch(`${SERVER_URL}/api/events/execute`, {
        method: 'POST', headers, body: JSON.stringify(payload),
      });
      const data = await res.json() as { ok: boolean; error?: string };

      setEventStatus(event.id, data.ok ? 'done' : 'error');
    } catch (err) {
      console.error('[events] execute error:', err);
      setEventStatus(event.id, 'error');
    }
  };

  // ── 확인 핸들러 ───────────────────────────────────────────────────
  const handleConfirmEvent = (id: string, editedData?: Record<string, unknown>) => {
    const event = [...pendingEvents, ...confirmedEvents].find((e) => e.id === id);
    if (!event) return;
    confirmEvent(id, editedData);
    handleExecuteEvent(event, editedData).catch(console.error);
  };

  // ── 녹음 중지 ──────────────────────────────────────────────────
  const stopRecording = useCallback(async () => {
    stopTick();
    setRecording(false);
    const tabId = await getTabId();
    await chrome.runtime.sendMessage({ type: 'STOP_RECORDING', tabId }).catch(() => {});
  }, [setRecording]);

  // ── 녹음 시작 ──────────────────────────────────────────────────
  const startRecording = useCallback(async () => {
    setError(null);
    setSaveResult(null);
    clearSegments();
    clearEvents();
    setElapsed(0);
    setMeetingPageUrl(null);
    setNotionUpdate(null);

    const tabId = await getTabId();
    if (!tabId) { setError('활성 탭을 찾을 수 없습니다.'); return; }

    const { workspaceConfig } = await chrome.storage.local.get('workspaceConfig') as { workspaceConfig?: unknown };

    const res = await chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId, workspaceConfig })
      .catch((e: Error) => ({ ok: false, error: String(e) })) as { ok: boolean; error?: string };

    if (!res.ok) { setError(res.error ?? '녹음을 시작할 수 없습니다.'); return; }

    setRecording(true);
    tickRef.current = setInterval(() => {
      setElapsed(useTranscriptStore.getState().elapsed + 1);
    }, 1000);
  }, [clearSegments, clearEvents, setElapsed, setRecording, setMeetingPageUrl, setNotionUpdate]);

  // ── 회의 종료 & 노션에 저장 ─────────────────────────────────────
  const handleSave = async () => {
    await stopRecording();
    setSaving(true);
    setError(null);

    try {
      const { notionJwt, workspaceConfig } = await chrome.storage.local.get(
        ['notionJwt', 'workspaceConfig'],
      ) as { notionJwt?: string; workspaceConfig?: unknown };

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;

      const res = await fetch(`${SERVER_URL}/api/meetings/process`, {
        method: 'POST', headers,
        body: JSON.stringify({
          transcriptSegments: segments,
          notionPageId,
          workspaceConfig: workspaceConfig ?? {},
        }),
      });

      const data = await res.json() as {
        ok: boolean; pageUrl?: string; actions?: ActionResult[];
        summary?: string; error?: string;
      };

      if (data.ok) {
        setSaveResult({ pageUrl: data.pageUrl, actions: data.actions ?? [], summary: data.summary ?? '' });
      } else {
        setError(data.error ?? 'AI 회의록 생성 실패');
      }
    } catch (err) {
      setError(`서버 연결 실패: ${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const canSave = segments.length > 0 && !!notionPageId && !saving;

  // ── 설정 페이지 ──────────────────────────────────────────────────
  if (page === 'settings') {
    return <Settings onBack={() => setPage('main')} />;
  }

  // ── 저장 완료 화면 ──────────────────────────────────────────────
  if (saveResult) {
    return (
      <SaveResult
        pageUrl={saveResult.pageUrl}
        actions={saveResult.actions}
        summary={saveResult.summary}
        onClose={() => { setSaveResult(null); clearSegments(); }}
        onNewRecording={() => { setSaveResult(null); clearSegments(); clearEvents(); startRecording(); }}
      />
    );
  }

  const allEvents = [...pendingEvents, ...confirmedEvents.filter((e) => e.status === 'done' || e.status === 'error')];
  const hasEvents = allEvents.length > 0;

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919] text-[#37352f] dark:text-[#ffffffcf]">

      {/* ── 헤더 ────────────────────────────────────────────────── */}
      <header className="shrink-0 flex items-center justify-between px-4 h-11
                         border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
        <div className="flex items-center gap-2.5 min-w-0">
          {isRecording ? (
            <div className="flex items-center gap-2">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#eb5757] opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-[#eb5757]" />
              </span>
              <span className="text-[13px] font-mono font-medium text-[#eb5757] tabular-nums">
                {fmtSec(elapsed)}
              </span>
            </div>
          ) : (
            <span className="text-[13px] font-medium text-[#37352f] dark:text-[#ffffffcf]">
              Meeting Notes
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <NotionConnect />

          <button
            onClick={() => setPage('settings')}
            className="h-7 w-7 flex items-center justify-center rounded-md
                       text-[#9b9a97] hover:bg-[#f7f6f3] dark:hover:bg-[#252525] transition-colors"
            title="설정"
          >
            <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
              <path d="M7.5 9.5a2 2 0 100-4 2 2 0 000 4z" stroke="currentColor" strokeWidth="1.2"/>
              <path d="M12.1 9.3l.8.5a.5.5 0 01.2.6l-.8 1.4a.5.5 0 01-.6.2l-.9-.3a4.5 4.5 0 01-.9.5l-.1 1a.5.5 0 01-.5.4H8.7a.5.5 0 01-.5-.4l-.1-1a4.5 4.5 0 01-.9-.5l-.9.3a.5.5 0 01-.6-.2l-.8-1.4a.5.5 0 01.2-.6l.8-.5a4 4 0 010-1l-.8-.5a.5.5 0 01-.2-.6l.8-1.4a.5.5 0 01.6-.2l.9.3a4.5 4.5 0 01.9-.5l.1-1A.5.5 0 018.7 4h1.6a.5.5 0 01.5.4l.1 1c.3.1.6.3.9.5l.9-.3a.5.5 0 01.6.2l.8 1.4a.5.5 0 01-.2.6l-.8.5a4 4 0 010 1z" stroke="currentColor" strokeWidth="1.1"/>
            </svg>
          </button>

          {isRecording ? (
            <button onClick={stopRecording}
                    className="h-7 px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5
                               text-[#37352f] dark:text-[#ffffffcf]
                               bg-[#f7f6f3] dark:bg-[#252525]
                               hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors">
              <span className="w-2 h-2 bg-[#37352f] dark:bg-[#ffffffcf] rounded-[2px]" />
              중지
            </button>
          ) : (
            <button onClick={startRecording}
                    className="h-7 px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5
                               text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors">
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <circle cx="6" cy="6" r="3" fill="white"/>
              </svg>
              녹음
            </button>
          )}
        </div>
      </header>

      {/* ── 오류 배너 ───────────────────────────────────────────── */}
      {error && (
        <div className="mx-4 mt-2 shrink-0 flex items-center gap-2 px-3 py-2 rounded-md
                        bg-[#fbe4e4] dark:bg-[#3d2121] text-[13px] text-[#eb5757]">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)} className="shrink-0 opacity-60 hover:opacity-100">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
          </button>
        </div>
      )}

      {/* ── Notion 업데이트 인디케이터 ────────────────────────────── */}
      {notionUpdate && (
        <div className="mx-4 mt-2 shrink-0">
          <NotionUpdateBadge update={notionUpdate} />
        </div>
      )}

      {/* ── 실시간 회의록 링크 ────────────────────────────────────── */}
      {meetingPageUrl && isRecording && (
        <div className="mx-4 mt-2 shrink-0">
          <a href={meetingPageUrl} target="_blank" rel="noreferrer"
             className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[12px]
                        bg-[#f0faf4] dark:bg-[#1a2d24] text-[#448361]
                        hover:bg-[#e6f5ec] dark:hover:bg-[#1e3828] transition-colors">
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" className="shrink-0">
              <circle cx="5.5" cy="5.5" r="2" fill="currentColor" className="animate-pulse"/>
            </svg>
            <span>회의록 실시간 업데이트 중</span>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className="shrink-0 opacity-60 ml-auto">
              <path d="M3 2h5v5M8 2L2 8" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
          </a>
        </div>
      )}

      {/* ── 메인 콘텐츠 영역 ─────────────────────────────────────── */}
      <div className="flex-1 overflow-hidden flex flex-col min-h-0">

        {/* 전사 영역 */}
        <div
          ref={scrollRef}
          className={`overflow-y-auto px-1 py-1 ${hasEvents ? 'flex-[3]' : 'flex-1'}`}
        >
          {segments.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full gap-4 py-16 text-center">
              <div className="w-10 h-10 rounded-full bg-[#f7f6f3] dark:bg-[#252525] flex items-center justify-center">
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" className="text-[#9b9a97]">
                  <rect x="7" y="2" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.5"/>
                  <path d="M4 9a6 6 0 0012 0M10 17v2" stroke="currentColor" strokeWidth="1.5"/>
                </svg>
              </div>
              <div>
                <p className="text-[14px] text-[#37352f] dark:text-[#ffffffcf] font-medium mb-1">
                  {isRecording ? '음성을 감지하고 있습니다' : '회의를 녹음하세요'}
                </p>
                <p className="text-[13px] text-[#9b9a97]">
                  {isRecording
                    ? '말씀해 주세요. 실시간으로 전사됩니다.'
                    : '녹음을 시작하면 실시간 전사가 표시됩니다.'}
                </p>
              </div>
            </div>
          ) : (
            segments.map(seg => <SegmentRow key={seg.id} seg={seg} />)
          )}
        </div>

        {/* 감지된 이벤트 패널 */}
        {hasEvents && (
          <div className="shrink-0 flex-[2] flex flex-col min-h-0
                          border-t border-[#e9e9e7] dark:border-[#2f2f2f]">
            <button
              onClick={() => setEventsOpen((v) => !v)}
              className="flex items-center justify-between px-4 h-8
                         bg-[#fbfbfa] dark:bg-[#202020] text-left w-full
                         hover:bg-[#f7f6f3] dark:hover:bg-[#252525] transition-colors"
            >
              <span className="text-[11px] font-medium text-[#9b9a97] uppercase tracking-wide flex items-center gap-2">
                감지 항목
                {pendingEvents.length > 0 && (
                  <span className="bg-[#2270e0] text-white text-[10px] w-4 h-4 rounded-full flex items-center justify-center font-medium">
                    {pendingEvents.length}
                  </span>
                )}
              </span>
              <div className="flex items-center gap-2">
                {/* 자동 모드 토글 */}
                <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  <span className="text-[11px] text-[#9b9a97]">자동</span>
                  <button
                    onClick={() => {
                      const next = !autoMode;
                      setAutoMode(next);
                      chrome.storage.local.set({ autoMode: next });
                    }}
                    className={[
                      'relative inline-flex h-[16px] w-[28px] rounded-full transition-colors',
                      autoMode ? 'bg-[#2270e0]' : 'bg-[#d3d1cb] dark:bg-[#434343]',
                    ].join(' ')}
                  >
                    <span className={[
                      'absolute top-[2px] h-[12px] w-[12px] rounded-full bg-white shadow-sm transition-transform',
                      autoMode ? 'translate-x-[14px]' : 'translate-x-[2px]',
                    ].join(' ')} />
                  </button>
                </div>
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className="text-[#9b9a97]">
                  <path d={eventsOpen ? 'M2 6.5L5 3.5L8 6.5' : 'M2 3.5L5 6.5L8 3.5'} stroke="currentColor" strokeWidth="1.2"/>
                </svg>
              </div>
            </button>

            {eventsOpen && (
              <div className="flex-1 overflow-y-auto px-3 py-2 flex flex-col gap-1.5">
                {pendingEvents.map((event) => (
                  <EventCard
                    key={event.id}
                    event={event}
                    onConfirm={handleConfirmEvent}
                    onDismiss={dismissEvent}
                  />
                ))}

                {confirmedEvents.filter((e) => e.status === 'done' || e.status === 'error').map((event) => (
                  <EventCard
                    key={event.id}
                    event={event}
                    onConfirm={handleConfirmEvent}
                    onDismiss={dismissEvent}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── 하단 액션 바 ────────────────────────────────────────── */}
      {segments.length > 0 && (
        <footer className="shrink-0 px-4 py-2.5 border-t border-[#e9e9e7] dark:border-[#2f2f2f]">
          <button
            onClick={handleSave}
            disabled={!canSave}
            className={[
              'w-full h-9 rounded-md text-[13px] font-medium transition-colors',
              canSave
                ? 'bg-[#2270e0] hover:bg-[#1b5ec4] text-white'
                : 'bg-[#f7f6f3] dark:bg-[#252525] text-[#9b9a97] cursor-not-allowed',
            ].join(' ')}
          >
            {saving
              ? 'AI가 회의록을 생성하고 있습니다…'
              : isRecording
                ? '회의 종료 & Notion에 저장'
                : 'Notion에 저장'}
          </button>
        </footer>
      )}

      {/* 하단 상태 (세그먼트 없을 때) */}
      {segments.length === 0 && (
        <footer className="shrink-0 px-4 py-3 border-t border-[#e9e9e7] dark:border-[#2f2f2f]">
          <p className="text-[12px] text-center text-[#9b9a97]">
            {notionPageId
              ? 'Notion 페이지 연결됨'
              : 'Notion 페이지를 열면 자동으로 연결됩니다'}
          </p>
        </footer>
      )}
    </div>
  );
}
