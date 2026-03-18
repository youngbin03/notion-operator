import { useState } from 'react';

// ── 시간 포맷 ────────────────────────────────────────────────────
const fmtSec = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

// ── CompactBar ───────────────────────────────────────────────────
// 녹음 중 최소화 상태: 녹음 점 + 타이머 + 일시정지 + 중지(확인) + 확장 버튼

export function CompactBar({
  elapsed,
  isPaused,
  onPause,
  onResume,
  onStop,
  onExpand,
}: {
  elapsed:  number;
  isPaused: boolean;
  onPause:  () => void;
  onResume: () => void;
  onStop:   () => void;
  onExpand: () => void;
}) {
  const [confirmStop, setConfirmStop] = useState(false);

  const handleStopClick = () => {
    if (confirmStop) {
      onStop();
      setConfirmStop(false);
    } else {
      setConfirmStop(true);
    }
  };

  return (
    <div className="shrink-0 flex items-center gap-2 px-3 py-2.5
                    border-t border-[#e9e9e7] dark:border-[#2f2f2f]
                    bg-white dark:bg-[#191919]">

      {/* 녹음 표시 + 타이머 */}
      <div className="flex items-center gap-2 flex-1 min-w-0">
        {isPaused ? (
          <span className="w-2 h-2 rounded-full bg-[#9b9a97]" />
        ) : (
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#eb5757] opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-[#eb5757]" />
          </span>
        )}
        <span className={[
          'text-[13px] font-mono font-medium tabular-nums',
          isPaused ? 'text-[#9b9a97]' : 'text-[#eb5757]',
        ].join(' ')}>
          {fmtSec(elapsed)}
        </span>
        {isPaused && (
          <span className="text-[11px] text-[#9b9a97]">일시정지</span>
        )}
      </div>

      {/* 일시정지 / 재개 */}
      <button
        onClick={isPaused ? onResume : onPause}
        title={isPaused ? '재개' : '일시정지'}
        className="h-7 w-7 flex items-center justify-center rounded-md
                   text-[#37352f] dark:text-[#ffffffcf]
                   bg-[#f7f6f3] dark:bg-[#252525]
                   hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors"
      >
        {isPaused ? (
          /* 재생 아이콘 */
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 2.5l7 3.5-7 3.5V2.5z" fill="currentColor"/>
          </svg>
        ) : (
          /* 일시정지 아이콘 */
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <rect x="2.5" y="2" width="2.5" height="8" rx="1" fill="currentColor"/>
            <rect x="7"   y="2" width="2.5" height="8" rx="1" fill="currentColor"/>
          </svg>
        )}
      </button>

      {/* 중지 버튼 (확인 내장) */}
      {confirmStop ? (
        <div className="flex items-center gap-1">
          <button
            onClick={handleStopClick}
            className="h-7 px-2 rounded-md text-[12px] font-medium
                       text-white bg-[#eb5757] hover:bg-[#d44c47] transition-colors"
          >
            종료
          </button>
          <button
            onClick={() => setConfirmStop(false)}
            className="h-7 px-2 rounded-md text-[12px]
                       text-[#9b9a97]
                       bg-[#f7f6f3] dark:bg-[#252525]
                       hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors"
          >
            취소
          </button>
        </div>
      ) : (
        <button
          onClick={handleStopClick}
          title="중지"
          className="h-7 w-7 flex items-center justify-center rounded-md
                     text-[#37352f] dark:text-[#ffffffcf]
                     bg-[#f7f6f3] dark:bg-[#252525]
                     hover:bg-[#fbe4e4] dark:hover:bg-[#3d2121]
                     hover:text-[#eb5757] transition-colors"
        >
          <span className="w-2.5 h-2.5 bg-current rounded-[2px]" />
        </button>
      )}

      {/* 확장 버튼 */}
      <button
        onClick={onExpand}
        title="패널 열기"
        className="h-7 w-7 flex items-center justify-center rounded-md
                   text-[#9b9a97]
                   hover:bg-[#f7f6f3] dark:hover:bg-[#252525]
                   hover:text-[#37352f] dark:hover:text-[#ffffffcf] transition-colors"
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path d="M2 8L6 4L10 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
        </svg>
      </button>
    </div>
  );
}
