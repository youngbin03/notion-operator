import type { MeetingEvent } from '@notion-ai/shared';
import type { ToastEntry } from '../../../src/store/toastStore';

// ── 이벤트 타입 메타 ────────────────────────────────────────────
const EVENT_META: Record<string, { label: string; color: string; dotColor: string }> = {
  ACTION_ITEM:   { label: '액션 아이템', color: 'text-[#448361]', dotColor: 'bg-[#448361]' },
  STATUS_UPDATE: { label: '상태 변경',   color: 'text-[#2270e0]', dotColor: 'bg-[#2270e0]' },
  SCHEDULE:      { label: '일정',        color: 'text-[#6940a5]', dotColor: 'bg-[#6940a5]' },
};
const DEFAULT_META = { label: '감지', color: 'text-[#9b9a97]', dotColor: 'bg-[#9b9a97]' };

function getToastSummary(event: MeetingEvent): { primary: string; secondary?: string } {
  const d = event.extractedData;
  switch (event.type) {
    case 'ACTION_ITEM':
      return {
        primary:   `${(d['task'] as string | undefined) ?? event.rawText.slice(0, 60)}`,
        secondary: [
          d['assignee'] ? `담당: ${d['assignee'] as string}` : null,
          d['dueDate']  ? `기한: ${d['dueDate'] as string}`  : null,
        ].filter(Boolean).join(' · ') || undefined,
      };
    case 'STATUS_UPDATE':
      return {
        primary:   `${(d['item'] as string | undefined) ?? event.rawText.slice(0, 60)}`,
        secondary: d['status'] ? `${d['oldStatus'] ?? '?'} → ${d['status'] as string}` : undefined,
      };
    case 'SCHEDULE':
      return {
        primary:   `${(d['event'] as string | undefined) ?? event.rawText.slice(0, 60)}`,
        secondary: d['date'] ? `${d['date'] as string}` : undefined,
      };
    default:
      return { primary: event.rawText.slice(0, 80) };
  }
}

// ── Toast 컴포넌트 ───────────────────────────────────────────────

export function Toast({
  toast,
  onAccept,
  onDismiss,
}: {
  toast:     ToastEntry;
  onAccept:  (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const { event } = toast;
  const meta    = EVENT_META[event.type] ?? DEFAULT_META;
  const summary = getToastSummary(event);

  return (
    <div className="rounded-lg border border-[#e9e9e7] dark:border-[#2f2f2f]
                    bg-white dark:bg-[#252525] shadow-sm p-2.5">
      {/* 타입 라벨 */}
      <div className="flex items-center gap-1.5 mb-1">
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotColor}`} />
        <span className={`text-[11px] font-medium ${meta.color}`}>{meta.label}</span>
      </div>

      {/* 내용 */}
      <p className="text-[13px] text-[#37352f] dark:text-[#ffffffcf] leading-snug break-words mb-0.5">
        {summary.primary}
      </p>
      {summary.secondary && (
        <p className="text-[11px] text-[#9b9a97] mb-1.5">{summary.secondary}</p>
      )}

      {/* 액션 버튼 */}
      <div className="flex gap-1.5 mt-2">
        <button
          onClick={() => onAccept(event.id)}
          className="flex-1 h-6 rounded-md text-[11px] font-medium
                     text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors"
        >
          수락
        </button>
        <button
          onClick={() => onDismiss(event.id)}
          className="h-6 px-2.5 rounded-md text-[11px]
                     text-[#9b9a97]
                     bg-[#f7f6f3] dark:bg-[#333333]
                     hover:bg-[#fbe4e4] dark:hover:bg-[#3d2121]
                     hover:text-[#eb5757] transition-colors"
        >
          무시
        </button>
      </div>
    </div>
  );
}
