import { useEffect, useRef, useState } from 'react';

// ── 시간 포맷 ─────────────────────────────────────────────────────
function fmtElapsed(s: number): string {
  const m = Math.floor(s / 60).toString().padStart(2, '0');
  const sec = (s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
}

export interface BarPos {
  bottom: number;
  right:  number;
}

interface Props {
  pos:          BarPos;
  onPosChange:  (p: BarPos) => void;
  isRecording:  boolean;
  isPaused:     boolean;
  elapsed:      number;
  queuedCount:  number;
  notionUpdate: { status: 'ok' | 'error'; detail: string } | null;
  onPause:      () => void;
  onResume:     () => void;
  onStop:       () => void;
  onOpenPanel:  () => void;
}

export function RecordingBar({
  pos, onPosChange,
  isRecording, isPaused, elapsed,
  queuedCount, notionUpdate,
  onPause, onResume, onStop, onOpenPanel,
}: Props) {
  const [confirmStop, setConfirmStop] = useState(false);
  const [isDragging,  setIsDragging]  = useState(false);
  const dragRef = useRef({ mouseX: 0, mouseY: 0, right: 0, bottom: 0 });

  // ── 드래그 ────────────────────────────────────────────────────
  const handleDragStart = (e: React.MouseEvent) => {
    // 버튼 클릭은 드래그로 처리하지 않음
    if ((e.target as HTMLElement).closest('button')) return;
    setIsDragging(true);
    dragRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      right:  pos.right,
      bottom: pos.bottom,
    };
    e.preventDefault();
  };

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - dragRef.current.mouseX;
      const dy = e.clientY - dragRef.current.mouseY;
      onPosChange({
        right:  Math.max(0, dragRef.current.right  - dx),
        bottom: Math.max(0, dragRef.current.bottom - dy),
      });
    };
    const onUp = () => setIsDragging(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup',   onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup',   onUp);
    };
  }, [isDragging, onPosChange]);

  if (!isRecording) return null;

  return (
    <div
      style={{
        position: 'absolute',
        bottom:   pos.bottom,
        right:    pos.right,
        pointerEvents: 'auto',
      }}
    >
      {/* Notion 업데이트 상태 배지 */}
      {notionUpdate && (
        <div
          className={[
            'mb-1 px-2.5 py-1 rounded-full text-[11px] font-medium text-white',
            'flex items-center gap-1.5 shadow-md',
            notionUpdate.status === 'ok' ? 'bg-[#448361]' : 'bg-[#d44c47]',
          ].join(' ')}
        >
          {notionUpdate.status === 'ok' ? (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M2 5l2 2 4-4" stroke="white" strokeWidth="1.5"/>
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M3 3l4 4M7 3l-4 4" stroke="white" strokeWidth="1.5"/>
            </svg>
          )}
          {notionUpdate.detail}
        </div>
      )}

      {/* 메인 바 */}
      <div
        onMouseDown={handleDragStart}
        className={[
          'flex items-center gap-2 px-3 h-10 rounded-full shadow-lg',
          'bg-white/95 border border-[#e9e9e7]',
          isDragging ? 'cursor-grabbing' : 'cursor-grab',
          'select-none',
        ].join(' ')}
        style={{ backdropFilter: 'blur(8px)' }}
      >
        {/* 녹음 인디케이터 */}
        {isPaused ? (
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className="shrink-0">
            <rect x="2" y="2" width="3" height="8" rx="1" fill="#9b9a97"/>
            <rect x="7" y="2" width="3" height="8" rx="1" fill="#9b9a97"/>
          </svg>
        ) : (
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#eb5757] opacity-60"/>
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[#eb5757]"/>
          </span>
        )}

        {/* 경과 시간 */}
        <span className="text-[12px] font-medium tabular-nums text-[#37352f] min-w-[38px]">
          {fmtElapsed(elapsed)}
        </span>

        <div className="w-px h-4 bg-[#e9e9e7] shrink-0"/>

        {/* 일시정지 / 재개 */}
        <button
          onClick={isPaused ? onResume : onPause}
          className="w-6 h-6 flex items-center justify-center rounded-full
                     hover:bg-[#f7f6f3] transition-colors"
          title={isPaused ? '재개' : '일시정지'}
        >
          {isPaused ? (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M2 1.5l7 4.5-7 4.5V1.5z" fill="#37352f"/>
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <rect x="2" y="1.5" width="2.5" height="7" rx="1" fill="#37352f"/>
              <rect x="5.5" y="1.5" width="2.5" height="7" rx="1" fill="#37352f"/>
            </svg>
          )}
        </button>

        {/* 종료 버튼 (인라인 확인) */}
        {confirmStop ? (
          <>
            <button
              onClick={() => { setConfirmStop(false); onStop(); }}
              className="h-6 px-2 rounded-full text-[11px] font-medium text-white
                         bg-[#eb5757] hover:bg-[#d44c47] transition-colors"
            >
              종료
            </button>
            <button
              onClick={() => setConfirmStop(false)}
              className="h-6 px-2 rounded-full text-[11px] font-medium
                         text-[#37352f] hover:bg-[#f7f6f3] transition-colors"
            >
              취소
            </button>
          </>
        ) : (
          <button
            onClick={() => setConfirmStop(true)}
            className="w-6 h-6 flex items-center justify-center rounded-full
                       hover:bg-[#f7f6f3] transition-colors"
            title="녹음 종료"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <rect x="1.5" y="1.5" width="7" height="7" rx="1" fill="#37352f"/>
            </svg>
          </button>
        )}

        <div className="w-px h-4 bg-[#e9e9e7] shrink-0"/>

        {/* 패널 열기 + 대기열 뱃지 */}
        <button
          onClick={onOpenPanel}
          className="relative w-6 h-6 flex items-center justify-center rounded-full
                     hover:bg-[#f7f6f3] transition-colors"
          title="상세 패널 열기"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <rect x="1" y="2" width="10" height="8" rx="1.5" stroke="#37352f" strokeWidth="1.2"/>
            <path d="M1 4.5h10" stroke="#37352f" strokeWidth="1.2"/>
            <path d="M4 4.5v5.5" stroke="#37352f" strokeWidth="1.2"/>
          </svg>
          {queuedCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5
                             rounded-full bg-[#2270e0] text-white text-[9px] font-bold
                             flex items-center justify-center">
              {queuedCount > 9 ? '9+' : queuedCount}
            </span>
          )}
        </button>
      </div>
    </div>
  );
}
