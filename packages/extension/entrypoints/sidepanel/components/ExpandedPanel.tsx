import { useState, useRef, useEffect } from 'react';
import type { TranscriptSegment, ActionResult, MeetingEvent } from '@notion-ai/shared';
import type { ToastEntry } from '../../../src/store/toastStore';
import { SegmentRow } from './SegmentRow';
import { EventCard } from './EventCard';
import { NotionConnect } from './NotionConnect';

// ── 탭 정의 ──────────────────────────────────────────────────────
type Tab = '전사' | '활동';

// ── Notion 업데이트 배지 (소형) ──────────────────────────────────
function NotionBadge({ update }: { update: { status: 'ok' | 'error'; detail: string } }) {
  return (
    <div className={[
      'flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px]',
      update.status === 'ok'
        ? 'bg-[#f0faf4] dark:bg-[#1a2d24] text-[#448361]'
        : 'bg-[#fbe4e4] dark:bg-[#3d2121] text-[#eb5757]',
    ].join(' ')}>
      {update.status === 'ok'
        ? <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5"/></svg>
        : <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/></svg>
      }
      <span>{update.detail}</span>
    </div>
  );
}

// ── ExpandedPanel ─────────────────────────────────────────────────

export function ExpandedPanel({
  segments,
  isRecording,
  elapsed,
  pendingEvents,
  confirmedEvents,
  queuedToasts,
  notionPageId,
  meetingPageUrl,
  notionUpdate,
  saving,
  error,
  autoMode,
  onCollapse,
  onConfirm,
  onDismiss,
  onSave,
  onClearError,
  onToggleAutoMode,
  onSettings,
  onBulkAcceptToasts,
  onRetry,
  onNewRecording,
  isPaused,
  onPause,
  onResume,
  onStop,
}: {
  segments:        TranscriptSegment[];
  isRecording:     boolean;
  elapsed:         number;
  pendingEvents:   MeetingEvent[];
  confirmedEvents: MeetingEvent[];
  queuedToasts:    ToastEntry[];
  notionPageId:    string | null;
  meetingPageUrl:  string | null;
  notionUpdate:    { status: 'ok' | 'error'; detail: string } | null;
  saving:          boolean;
  error:           string | null;
  autoMode:        boolean;
  onCollapse:      () => void;
  onConfirm:       (id: string, editedData?: Record<string, unknown>) => void;
  onDismiss:       (id: string) => void;
  onSave:          () => void;
  onClearError:    () => void;
  onToggleAutoMode: () => void;
  onSettings:      () => void;
  onBulkAcceptToasts: (ids: string[]) => void;
  onRetry?:        () => void;
  onNewRecording?: () => void;
  isPaused?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
}) {
  const [activeTab, setActiveTab] = useState<Tab>('전사');
  const scrollRef = useRef<HTMLDivElement>(null);

  const fmtSec = (s: number) =>
    `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  // 새 세그먼트 → 자동 스크롤 (전사 탭)
  useEffect(() => {
    if (activeTab !== '전사') return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [segments.length, activeTab]);

  // 대기열 이벤트 ID → 중복 방지
  const queuedIds = new Set(queuedToasts.map((t) => t.event.id));

  // 활동 탭: 대기(pending) + 대기열(queued) + 완료/실패
  const pendingItems = [
    ...pendingEvents.filter((e) => !queuedIds.has(e.id)),
    ...queuedToasts.map((t) => t.event),
  ];
  const completedItems = confirmedEvents.filter(
    (e) => (e.status === 'done' || e.status === 'error') && !queuedIds.has(e.id),
  );
  const activityBadge = pendingItems.filter((e) => e.status === 'pending').length;

  const canSave = segments.length > 0 && !!notionPageId && !saving;

  const handleBulkAccept = () => {
    const ids = pendingItems.filter((e) => e.status === 'pending').map((e) => e.id);
    onBulkAcceptToasts(ids);
  };

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-[#191919] text-[#37352f] dark:text-[#ffffffcf]">

      {/* ── 헤더 ──────────────────────────────────────────────── */}
      <header className="shrink-0 flex items-center justify-between px-3 h-11
                         border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
        <div className="flex items-center gap-2">
          {/* 접기 버튼 (녹음 중일 때만) */}
          {isRecording && (
            <button
              onClick={onCollapse}
              title="최소화"
              className="h-7 w-7 flex items-center justify-center rounded-md
                         text-[#9b9a97] hover:bg-[#f7f6f3] dark:hover:bg-[#252525]
                         hover:text-[#37352f] dark:hover:text-[#ffffffcf] transition-colors"
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path d="M2 4L6 8L10 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
              </svg>
            </button>
          )}

          {isRecording ? (
            <div className="flex items-center gap-2">
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#eb5757] opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-[#eb5757]" />
              </span>
              <span className="text-[13px] font-mono font-medium text-[#eb5757] tabular-nums">
                {fmtSec(elapsed)}
              </span>
            </div>
          ) : (
            <span className="text-[13px] font-medium">Meets</span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <NotionConnect />
          {onNewRecording && (isRecording || segments.length > 0) && (
            <button
              onClick={onNewRecording}
              className="h-7 w-7 flex items-center justify-center rounded-md
                         text-[#9b9a97] hover:bg-[#f7f6f3] dark:hover:bg-[#252525]
                         hover:text-[#37352f] dark:hover:text-[#ffffffcf] transition-colors"
              title="새로 시작"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <path d="M2.5 7a4.5 4.5 0 018.1-2.7M11.5 7a4.5 4.5 0 01-8.1 2.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
                <path d="M10.6 2v2.3H8.3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                <path d="M3.4 12v-2.3H5.7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
          )}
          <button
            onClick={onSettings}
            className="h-7 w-7 flex items-center justify-center rounded-md
                       text-[#9b9a97] hover:bg-[#f7f6f3] dark:hover:bg-[#252525] transition-colors"
            title="설정"
          >
            <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
              <path d="M7.5 9.5a2 2 0 100-4 2 2 0 000 4z" stroke="currentColor" strokeWidth="1.2"/>
              <path d="M12.1 9.3l.8.5a.5.5 0 01.2.6l-.8 1.4a.5.5 0 01-.6.2l-.9-.3a4.5 4.5 0 01-.9.5l-.1 1a.5.5 0 01-.5.4H8.7a.5.5 0 01-.5-.4l-.1-1a4.5 4.5 0 01-.9-.5l-.9.3a.5.5 0 01-.6-.2l-.8-1.4a.5.5 0 01.2-.6l.8-.5a4 4 0 010-1l-.8-.5a.5.5 0 01-.2-.6l.8-1.4a.5.5 0 01.6-.2l.9.3a4.5 4.5 0 01.9-.5l.1-1A.5.5 0 018.7 4h1.6a.5.5 0 01.5.4l.1 1c.3.1.6.3.9.5l.9-.3a.5.5 0 01.6.2l.8 1.4a.5.5 0 01-.2.6l-.8.5a4 4 0 010 1z" stroke="currentColor" strokeWidth="1.1"/>
            </svg>
          </button>
        </div>
      </header>

      {/* ── 상태 바 (알림 / 링크) ───────────────────────────────── */}
      <div className="shrink-0 flex flex-col gap-1.5 px-3 pt-2 empty:pt-0">
        {error && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-md
                          bg-[#fbe4e4] dark:bg-[#3d2121] text-[13px] text-[#eb5757]">
            <span className="flex-1">{error}</span>
            {onRetry && (
              <button onClick={onRetry}
                      className="shrink-0 px-2 py-0.5 rounded text-[11px] font-medium
                                 bg-[#eb5757] text-white hover:bg-[#d44c47] transition-colors">
                다시 시도
              </button>
            )}
            <button onClick={onClearError} className="shrink-0 opacity-60 hover:opacity-100">
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/>
              </svg>
            </button>
          </div>
        )}
        {notionUpdate && <NotionBadge update={notionUpdate} />}
        {meetingPageUrl && isRecording && (
          <a href={meetingPageUrl} target="_blank" rel="noreferrer"
             className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[12px]
                        bg-[#f0faf4] dark:bg-[#1a2d24] text-[#448361]
                        hover:bg-[#e6f5ec] dark:hover:bg-[#1e3828] transition-colors">
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className="shrink-0">
              <circle cx="5" cy="5" r="2" fill="currentColor" className="animate-pulse"/>
            </svg>
            <span>회의록 실시간 업데이트 중</span>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className="shrink-0 opacity-60 ml-auto">
              <path d="M3 2h5v5M8 2L2 8" stroke="currentColor" strokeWidth="1.2"/>
            </svg>
          </a>
        )}
      </div>

      {/* ── 탭 선택기 ────────────────────────────────────────────── */}
      <div className="shrink-0 flex border-b border-[#e9e9e7] dark:border-[#2f2f2f] px-3 mt-2">
        {(['전사', '활동'] as Tab[]).map((tab) => {
          const badge = tab === '활동' ? activityBadge : 0;
          return (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={[
                'flex items-center gap-1.5 px-3 py-2 text-[12px] font-medium border-b-2 transition-colors',
                activeTab === tab
                  ? 'border-[#2270e0] text-[#2270e0]'
                  : 'border-transparent text-[#9b9a97] hover:text-[#37352f] dark:hover:text-[#ffffffcf]',
              ].join(' ')}
            >
              {tab}
              {badge > 0 && (
                <span className="bg-[#2270e0] text-white text-[10px] w-4 h-4 rounded-full
                                 flex items-center justify-center font-medium">
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* ── 탭 콘텐츠 ────────────────────────────────────────────── */}
      <div className="flex-1 overflow-hidden">

        {/* 전사 탭 */}
        {activeTab === '전사' && (
          <div ref={scrollRef} className="h-full overflow-y-auto px-1 py-1">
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
              segments.map((seg) => <SegmentRow key={seg.id} seg={seg} />)
            )}
          </div>
        )}

        {/* 활동 탭 (감지항목 + 대기열 통합) */}
        {activeTab === '활동' && (
          <div className="h-full overflow-y-auto">
            {/* 헤더: 자동 모드 토글 + 모두 수락 */}
            <div className="flex items-center justify-between px-3 py-2
                            border-b border-[#e9e9e7] dark:border-[#2f2f2f]">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[#9b9a97]">자동 실행</span>
                <button
                  onClick={onToggleAutoMode}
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
              {pendingItems.length > 1 && (
                <button
                  onClick={handleBulkAccept}
                  className="h-6 px-2.5 rounded-md text-[11px] font-medium
                             text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors"
                >
                  모두 수락
                </button>
              )}
            </div>

            <div className="px-3 py-2 flex flex-col gap-1.5">
              {pendingItems.length === 0 && completedItems.length === 0 ? (
                <p className="text-[13px] text-[#9b9a97] text-center py-8">
                  감지된 항목이 없습니다
                </p>
              ) : (
                <>
                  {/* 대기 중인 항목 */}
                  {pendingItems.map((event) => (
                    <EventCard
                      key={event.id}
                      event={event}
                      onConfirm={onConfirm}
                      onDismiss={onDismiss}
                    />
                  ))}

                  {/* 완료/실패 구분선 */}
                  {completedItems.length > 0 && pendingItems.length > 0 && (
                    <div className="flex items-center gap-2 py-1.5">
                      <div className="flex-1 h-px bg-[#e9e9e7] dark:bg-[#2f2f2f]" />
                      <span className="text-[10px] text-[#9b9a97] uppercase tracking-wider">완료</span>
                      <div className="flex-1 h-px bg-[#e9e9e7] dark:bg-[#2f2f2f]" />
                    </div>
                  )}

                  {/* 완료/실패 항목 */}
                  {completedItems.map((event) => (
                    <EventCard
                      key={event.id}
                      event={event}
                      onConfirm={onConfirm}
                      onDismiss={onDismiss}
                    />
                  ))}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ── 하단 컨트롤 ───────────────────────────────────────── */}
      <footer className="shrink-0 px-3 py-2.5 border-t border-[#e9e9e7] dark:border-[#2f2f2f]">
        {isRecording ? (
          <div className="flex gap-2">
            {/* 일시정지 / 재개 버튼 */}
            {onPause && onResume && (
              <button
                onClick={isPaused ? onResume : onPause}
                className="h-9 px-4 rounded-md text-[13px] font-medium
                           bg-[#f7f6f3] dark:bg-[#252525] text-[#37352f] dark:text-[#ffffffcf]
                           hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors
                           flex items-center gap-1.5"
              >
                {isPaused ? (
                  <>
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                      <path d="M3 2l7 4-7 4V2z" fill="currentColor"/>
                    </svg>
                    재개
                  </>
                ) : (
                  <>
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                      <rect x="2" y="2" width="3" height="8" rx="0.5" fill="currentColor"/>
                      <rect x="7" y="2" width="3" height="8" rx="0.5" fill="currentColor"/>
                    </svg>
                    일시정지
                  </>
                )}
              </button>
            )}

            {/* 회의 종료 & 저장 버튼 */}
            <button
              onClick={onSave}
              disabled={!canSave}
              className={[
                'flex-1 h-9 rounded-md text-[13px] font-medium transition-colors',
                canSave
                  ? 'bg-[#2270e0] hover:bg-[#1b5ec4] text-white'
                  : 'bg-[#f7f6f3] dark:bg-[#252525] text-[#9b9a97] cursor-not-allowed',
              ].join(' ')}
            >
              {saving ? 'AI가 회의록을 생성하고 있습니다…' : '회의 종료 & 저장'}
            </button>
          </div>
        ) : segments.length > 0 ? (
          <button
            onClick={onSave}
            disabled={!canSave}
            className={[
              'w-full h-9 rounded-md text-[13px] font-medium transition-colors',
              canSave
                ? 'bg-[#2270e0] hover:bg-[#1b5ec4] text-white'
                : 'bg-[#f7f6f3] dark:bg-[#252525] text-[#9b9a97] cursor-not-allowed',
            ].join(' ')}
          >
            {saving ? 'AI가 회의록을 생성하고 있습니다…' : 'Notion에 저장'}
          </button>
        ) : (
          <p className="text-[12px] text-center text-[#9b9a97]">
            {notionPageId
              ? 'Notion 페이지 연결됨'
              : 'Notion 페이지를 열면 자동으로 연결됩니다'}
          </p>
        )}
      </footer>
    </div>
  );
}
