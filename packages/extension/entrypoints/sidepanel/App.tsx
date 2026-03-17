import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranscriptStore } from '../../src/store/index';
import type { TranscriptSegment } from '@notion-ai/shared';

// ── 화자 팔레트 ─────────────────────────────────────────────────
const PALETTE = [
  { bg: 'bg-blue-100 dark:bg-blue-900/50',   text: 'text-blue-700 dark:text-blue-300'   },
  { bg: 'bg-green-100 dark:bg-green-900/50', text: 'text-green-700 dark:text-green-300' },
  { bg: 'bg-purple-100 dark:bg-purple-900/50', text: 'text-purple-700 dark:text-purple-300' },
  { bg: 'bg-amber-100 dark:bg-amber-900/50', text: 'text-amber-700 dark:text-amber-300' },
  { bg: 'bg-rose-100 dark:bg-rose-900/50',   text: 'text-rose-700 dark:text-rose-300'   },
];
const palette = (s: number) => PALETTE[s % PALETTE.length]!;

// ── 시간 포맷 ───────────────────────────────────────────────────
const fmtSec = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const fmtMs = (ms: number) => fmtSec(Math.floor(ms / 1000));

// ── 세그먼트 행 ─────────────────────────────────────────────────
function SegmentRow({ seg }: { seg: TranscriptSegment }) {
  const { bg, text } = palette(seg.speaker);
  return (
    <div className="flex gap-2.5 py-2.5 border-b border-gray-100 dark:border-gray-800/60 last:border-0">
      <div className="shrink-0 pt-0.5">
        <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-bold leading-none ${bg} ${text}`}>
          S{seg.speaker}
        </span>
      </div>
      <div className="flex-1 min-w-0">
        <p className={[
          'text-[13px] leading-relaxed break-words',
          seg.isFinal
            ? 'text-gray-800 dark:text-gray-100'
            : 'text-gray-400 dark:text-gray-500 italic',
        ].join(' ')}>
          {seg.text}
        </p>
        <span className="text-[10px] text-gray-400 dark:text-gray-600 font-mono mt-0.5 block">
          {fmtMs(seg.timestamp)}
        </span>
      </div>
    </div>
  );
}

// ── 빨간 REC 점 ────────────────────────────────────────────────
function RecDot() {
  return (
    <span className="relative flex h-2 w-2 shrink-0">
      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
      <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500" />
    </span>
  );
}

// ── 메인 앱 ────────────────────────────────────────────────────
export default function App() {
  const {
    segments, isRecording, elapsed, notionPageId,
    setRecording, setElapsed, setNotionPageId,
    addOrUpdateSegment, clearSegments,
  } = useTranscriptStore();

  const [error, setError] = useState<string | null>(null);
  const scrollRef  = useRef<HTMLDivElement>(null);
  const tickRef    = useRef<ReturnType<typeof setInterval> | null>(null);

  // 마운트: 캐시된 Notion 페이지 ID 조회
  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'GET_PAGE_ID' })
      .then((r: { pageId: string | null }) => { if (r?.pageId) setNotionPageId(r.pageId); })
      .catch(() => {});
  }, [setNotionPageId]);

  // 메시지 수신 (background 릴레이)
  useEffect(() => {
    const handler = (msg: {
      type: string; pageId?: string;
      isFinal?: boolean; speaker?: number; text?: string;
      timestamp?: number; confidence?: number; error?: string;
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
      } else if (msg.type === 'RECORDING_ERROR') {
        setError(msg.error ?? '녹음 오류 발생');
        stopTick();
        setRecording(false);
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, [setNotionPageId, addOrUpdateSegment, setRecording]);

  // 새 세그먼트 → 자동 스크롤
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [segments.length]);

  const stopTick = () => {
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
  };

  // ── 현재 탭 ID ─────────────────────────────────────────────────
  const getTabId = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id;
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
    clearSegments();
    setElapsed(0);

    const tabId = await getTabId();
    if (!tabId) {
      setError('활성 탭을 찾을 수 없습니다.');
      return;
    }

    const res = await chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId })
      .catch((e: Error) => ({ ok: false, error: String(e) })) as { ok: boolean; error?: string };

    if (!res.ok) {
      setError(res.error ?? '녹음을 시작할 수 없습니다.');
      return;
    }

    setRecording(true);
    tickRef.current = setInterval(() => {
      setElapsed(useTranscriptStore.getState().elapsed + 1);
    }, 1000);
  }, [clearSegments, setElapsed, setRecording]);

  // ── 회의 종료 & 저장 ───────────────────────────────────────────
  const handleSave = async () => {
    await stopRecording();
    // TODO: AI 요약 + Notion 저장
    console.log('[sidepanel] 저장 트리거', segments.length, '세그먼트');
  };

  const canSave = segments.length > 0 && !!notionPageId;

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-gray-950 text-gray-900 dark:text-gray-100">

      {/* ── 헤더 ────────────────────────────────────────────────── */}
      <header className="shrink-0 flex items-center justify-between px-3 py-2.5
                         border-b border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-950">
        <div className="flex items-center gap-2 min-w-0">
          {isRecording ? (
            <div className="flex items-center gap-1.5">
              <RecDot />
              <span className="text-xs font-mono font-semibold text-red-500 tabular-nums">
                {fmtSec(elapsed)}
              </span>
            </div>
          ) : (
            <span className="text-[11px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
              Meeting Notes
            </span>
          )}

          {notionPageId && (
            <span
              title={notionPageId}
              className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400
                         bg-emerald-50 dark:bg-emerald-900/30 px-1.5 py-0.5 rounded truncate max-w-[72px]"
            >
              {notionPageId.slice(0, 8)}…
            </span>
          )}
        </div>

        {isRecording ? (
          <button
            onClick={stopRecording}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium
                       bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300
                       hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
          >
            <span className="w-2.5 h-2.5 bg-gray-500 rounded-sm inline-block" />
            중지
          </button>
        ) : (
          <button
            onClick={startRecording}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold
                       bg-indigo-600 text-white hover:bg-indigo-700 transition-colors shadow-sm"
          >
            🎙 녹음 시작
          </button>
        )}
      </header>

      {/* ── 오류 배너 ───────────────────────────────────────────── */}
      {error && (
        <div className="mx-3 mt-2 shrink-0 flex items-start gap-2 px-3 py-2 rounded-lg
                        bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-700
                        text-xs text-red-700 dark:text-red-300">
          <span className="shrink-0 mt-0.5">⚠️</span>
          <span className="flex-1 whitespace-pre-line">{error}</span>
          <button
            onClick={() => setError(null)}
            className="shrink-0 text-red-400 hover:text-red-600"
          >✕</button>
        </div>
      )}

      {/* ── 전사 영역 ───────────────────────────────────────────── */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-3 py-1"
      >
        {segments.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 py-16 text-center">
            <span className="text-4xl select-none opacity-60">🎙</span>
            <p className="text-xs text-gray-400 dark:text-gray-500 leading-relaxed whitespace-pre-line">
              {isRecording
                ? '음성을 감지하고 있습니다…\n말씀해 주세요.'
                : '녹음을 시작하면\n실시간으로 전사가 표시됩니다.'}
            </p>
          </div>
        ) : (
          segments.map(seg => <SegmentRow key={seg.id} seg={seg} />)
        )}
      </div>

      {/* ── 하단 액션 바 ────────────────────────────────────────── */}
      <footer className="shrink-0 px-3 py-2.5 border-t border-gray-200 dark:border-gray-800
                         bg-gray-50 dark:bg-gray-900/60">
        {segments.length > 0 ? (
          <button
            onClick={handleSave}
            disabled={!canSave}
            title={!notionPageId ? 'Notion 페이지를 먼저 열어주세요' : ''}
            className={[
              'w-full py-2 rounded-lg text-xs font-semibold transition-colors shadow-sm',
              canSave
                ? 'bg-indigo-600 hover:bg-indigo-700 text-white'
                : 'bg-gray-200 dark:bg-gray-800 text-gray-400 dark:text-gray-500 cursor-not-allowed',
            ].join(' ')}
          >
            {isRecording ? '⏹ 회의 종료 & 노션에 저장' : '📝 노션에 저장'}
          </button>
        ) : (
          <p className="text-[11px] text-center text-gray-400 dark:text-gray-500">
            {notionPageId
              ? '✓ Notion 페이지 연결됨'
              : 'Notion 페이지를 열면 자동으로 연결됩니다'}
          </p>
        )}
      </footer>
    </div>
  );
}
