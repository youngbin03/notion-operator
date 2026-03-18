import type { OverlayToastEntry } from '../overlayStore';

// ── 이벤트 타입별 색상 / 레이블 ──────────────────────────────────
const TYPE_META: Record<string, { label: string; color: string }> = {
  ACTION_ITEM:   { label: '액션',   color: '#2270e0' },
  SCHEDULE:      { label: '일정',   color: '#9065b0' },
  STATUS_UPDATE: { label: '상태',   color: '#448361' },
  ATTENDEE:      { label: '참석자', color: '#cb912f' },
  DISCUSSION:    { label: '논의',   color: '#9b9a97' },
  REFERENCE:     { label: '참고',   color: '#9b9a97' },
  NO_ACTION:     { label: '정보',   color: '#9b9a97' },
};

interface Props {
  toast:     OverlayToastEntry;
  onAccept:  (id: string) => void;
  onDismiss: (id: string) => void;
}

export function OverlayToast({ toast, onAccept, onDismiss }: Props) {
  const meta = TYPE_META[toast.event.type] ?? { label: toast.event.type, color: '#9b9a97' };

  const primaryText =
    (toast.event.extractedData['title'] as string | undefined) ??
    (toast.event.extractedData['content'] as string | undefined) ??
    toast.event.rawText.slice(0, 60);

  const secondaryText =
    (toast.event.extractedData['assignee'] as string | undefined) ??
    (toast.event.extractedData['datetime'] as string | undefined) ??
    null;

  return (
    <div
      className="flex flex-col gap-1.5 px-3 py-2.5 rounded-xl shadow-lg
                 bg-white/95 border border-[#e9e9e7]"
      style={{ backdropFilter: 'blur(8px)', minWidth: 220, maxWidth: 280 }}
    >
      {/* 헤더: 타입 뱃지 */}
      <div className="flex items-center gap-1.5">
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: meta.color }}
        />
        <span className="text-[10px] font-semibold uppercase tracking-wide"
              style={{ color: meta.color }}>
          {meta.label}
        </span>
      </div>

      {/* 내용 */}
      <p className="text-[12px] font-medium text-[#37352f] leading-snug line-clamp-2">
        {primaryText}
      </p>
      {secondaryText && (
        <p className="text-[11px] text-[#9b9a97] leading-snug">{secondaryText}</p>
      )}

      {/* 버튼 */}
      <div className="flex gap-1.5 mt-0.5">
        <button
          onClick={() => onAccept(toast.id)}
          className="flex-1 h-6 rounded-md text-[11px] font-medium
                     text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors"
        >
          수락
        </button>
        <button
          onClick={() => onDismiss(toast.id)}
          className="flex-1 h-6 rounded-md text-[11px] font-medium
                     text-[#37352f] hover:bg-[#f7f6f3] transition-colors
                     border border-[#e9e9e7]"
        >
          무시
        </button>
      </div>
    </div>
  );
}
