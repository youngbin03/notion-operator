import { useState } from 'react';
import type { MeetingEvent } from '@notion-ai/shared';

// ── 이벤트 타입 메타 (Notion 스타일) ────────────────────────────

const EVENT_META: Record<string, { label: string; color: string; dotColor: string }> = {
  ACTION_ITEM:   { label: '액션 아이템', color: 'text-[#448361]', dotColor: 'bg-[#448361]' },
  STATUS_UPDATE: { label: '상태 변경',   color: 'text-[#2270e0]', dotColor: 'bg-[#2270e0]' },
  SCHEDULE:      { label: '일정',        color: 'text-[#6940a5]', dotColor: 'bg-[#6940a5]' },
};

const DEFAULT_META = { label: '감지', color: 'text-[#9b9a97]', dotColor: 'bg-[#9b9a97]' };

// ── 요약 텍스트 생성 ──────────────────────────────────────────────

function getEventSummary(event: MeetingEvent): { primary: string; secondary?: string } {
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

// ── EventCard ─────────────────────────────────────────────────────

export function EventCard({
  event,
  onConfirm,
  onDismiss,
}: {
  event:     MeetingEvent;
  onConfirm: (id: string, editedData?: Record<string, unknown>) => void;
  onDismiss: (id: string) => void;
}) {
  const meta    = EVENT_META[event.type] ?? DEFAULT_META;
  const summary = getEventSummary(event);

  const [editing,   setEditing]   = useState(false);
  const [editValue, setEditValue] = useState(summary.primary);

  const handleConfirm = () => {
    if (editing) {
      const key = event.type === 'ACTION_ITEM' ? 'task'
                : event.type === 'STATUS_UPDATE' ? 'item'
                : 'event';
      onConfirm(event.id, { ...event.extractedData, [key]: editValue });
    } else {
      onConfirm(event.id);
    }
    setEditing(false);
  };

  // 완료 상태
  if (event.status === 'done') {
    return (
      <div className="flex items-center gap-2 px-3 py-2 rounded-md
                      bg-[#f7f6f3] dark:bg-[#252525] text-[12px]">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="shrink-0">
          <path d="M3 7l3 3 5-5" stroke="#448361" strokeWidth="1.5"/>
        </svg>
        <span className="flex-1 truncate text-[#37352f] dark:text-[#ffffffcf]">{summary.primary}</span>
        <span className="text-[11px] text-[#9b9a97]">저장됨</span>
      </div>
    );
  }

  // 에러 상태
  if (event.status === 'error') {
    return (
      <div className="flex items-center gap-2 px-3 py-2 rounded-md
                      bg-[#fbe4e4] dark:bg-[#3d2121] text-[12px]">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="shrink-0">
          <path d="M4 4l6 6M10 4l-6 6" stroke="#eb5757" strokeWidth="1.5"/>
        </svg>
        <span className="flex-1 truncate text-[#eb5757]">{summary.primary}</span>
        <span className="text-[11px] text-[#9b9a97]">실패</span>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-[#e9e9e7] dark:border-[#2f2f2f] bg-white dark:bg-[#191919] p-2.5">
      {/* 타입 라벨 */}
      <div className="flex items-center gap-1.5 mb-1.5">
        <span className={`w-1.5 h-1.5 rounded-full ${meta.dotColor}`} />
        <span className={`text-[11px] font-medium ${meta.color}`}>
          {meta.label}
        </span>
        <span className="text-[11px] text-[#9b9a97] ml-auto tabular-nums">
          {Math.round(event.confidence * 100)}%
        </span>
      </div>

      {/* 내용 */}
      {editing ? (
        <input
          type="text"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') handleConfirm(); }}
          autoFocus
          className="w-full text-[13px] rounded-md border border-[#e9e9e7] dark:border-[#2f2f2f]
                     bg-[#f7f6f3] dark:bg-[#252525] px-2 py-1 mb-1.5
                     text-[#37352f] dark:text-[#ffffffcf]
                     focus:outline-none focus:ring-1 focus:ring-[#2270e0]"
        />
      ) : (
        <div className="mb-2">
          <p className="text-[13px] text-[#37352f] dark:text-[#ffffffcf] leading-snug break-words">
            {summary.primary}
          </p>
          {summary.secondary && (
            <p className="text-[12px] text-[#9b9a97] mt-0.5">
              {summary.secondary}
            </p>
          )}
        </div>
      )}

      {/* 버튼 */}
      {event.status === 'executing' ? (
        <p className="text-[12px] text-[#2270e0] animate-pulse">Notion에 저장 중…</p>
      ) : (
        <div className="flex gap-1.5">
          <button
            onClick={handleConfirm}
            className="flex-1 h-7 rounded-md text-[12px] font-medium
                       text-white bg-[#2270e0] hover:bg-[#1b5ec4] transition-colors"
          >
            {editing ? '저장' : '확인'}
          </button>
          {!editing && (
            <button
              onClick={() => { setEditing(true); setEditValue(summary.primary); }}
              className="h-7 px-2.5 rounded-md text-[12px]
                         text-[#37352f] dark:text-[#ffffffcf]
                         bg-[#f7f6f3] dark:bg-[#252525]
                         hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors"
            >
              수정
            </button>
          )}
          {editing && (
            <button
              onClick={() => setEditing(false)}
              className="h-7 px-2.5 rounded-md text-[12px]
                         text-[#37352f] dark:text-[#ffffffcf]
                         bg-[#f7f6f3] dark:bg-[#252525]
                         hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors"
            >
              취소
            </button>
          )}
          <button
            onClick={() => onDismiss(event.id)}
            className="h-7 px-2.5 rounded-md text-[12px]
                       text-[#9b9a97]
                       bg-[#f7f6f3] dark:bg-[#252525]
                       hover:bg-[#fbe4e4] dark:hover:bg-[#3d2121]
                       hover:text-[#eb5757] transition-colors"
          >
            무시
          </button>
        </div>
      )}
    </div>
  );
}
