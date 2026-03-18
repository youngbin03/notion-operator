import { useEffect } from 'react';
import type { CommandToastEntry, CommandToastStatus } from '../overlayStore';
import type { CommandType } from '@notion-ai/shared';

// ── commandType 메타 ──────────────────────────────────────────────

const COMMAND_META: Record<CommandType, {
  label:       string;
  color:       string;
  actionLabel?: string;
}> = {
  query_and_display: { label: '조회',    color: '#2270e0' },
  summarize:         { label: '요약',    color: '#448361' },
  move_items:        { label: '이동',    color: '#cb912f', actionLabel: '이동' },
  create_items:      { label: '생성',    color: '#9065b0', actionLabel: '생성' },
  update_properties: { label: '속성변경', color: '#d44c47', actionLabel: '변경' },
  navigate:          { label: '열기',    color: '#6b7280', actionLabel: '이동' },
  fetch_page:        { label: '페이지조회', color: '#2270e0' },
  query_sub_db:      { label: 'DB조회',  color: '#2270e0' },
};

// ── 명령 요약 텍스트 ──────────────────────────────────────────────

function getCommandSummary(entry: CommandToastEntry): { primary: string; secondary?: string } {
  const { command } = entry;

  switch (command.commandType) {
    case 'query_and_display':
      return {
        primary:   `${command.targetDb ?? '데이터'} 조회 및 정리`,
        secondary: command.filterConditions?.map((f) =>
          `${f.prop} ${f.op === 'not_equals' ? '≠' : '='} ${f.value}`).join(', '),
      };
    case 'move_items': {
      const count = command.filterConditions?.length ?? 0;
      return {
        primary:   `${count > 0 ? '조건에 맞는 항목' : '항목'}을 ${command.targetRelation?.value ?? '대상'}으로 이동`,
        secondary: command.resetStatus ? `상태 초기화: ${command.resetStatus}` : undefined,
      };
    }
    case 'create_items': {
      const n = command.items?.length ?? 0;
      return {
        primary:   `${command.targetDb ?? '백로그'}에 ${n}개 항목 생성`,
        secondary: command.items?.slice(0, 2).join(', ') + (n > 2 ? ` 외 ${n - 2}개` : ''),
      };
    }
    case 'update_properties':
      return {
        primary:   '항목 속성 변경',
        secondary: command.updates?.map((u) => `${u.prop}: ${u.value}`).join(', '),
      };
    case 'summarize': {
      const scope = Object.values(command.scope ?? {}).join(', ') || '전체';
      return { primary: `${scope} 현황 요약` };
    }
    case 'navigate':
      return { primary: `'${command.targetQuery ?? '페이지'}' 열기` };
    case 'fetch_page':
      return { primary: `'${command.targetQuery ?? '페이지'}' 내용 조회` };
    case 'query_sub_db':
      return {
        primary:   `${command.targetDb ?? '하위 DB'} 조회`,
        secondary: command.filterConditions?.map((f) =>
          f.semantic ?? `${f.prop} ${f.op === 'date_range' ? '날짜범위' : '='} ${f.value ?? ''}`
        ).join(', '),
      };
    default:
      return { primary: command.commandType as string };
  }
}

// ── 상태별 아이콘 ─────────────────────────────────────────────────

function StatusIcon({ status, color }: { status: CommandToastStatus; color: string }) {
  if (status === 'executing') {
    return (
      <span
        className="w-3 h-3 rounded-full border-2 border-t-transparent animate-spin shrink-0"
        style={{ borderColor: `${color} ${color} ${color} transparent` }}
      />
    );
  }
  if (status === 'success') {
    return <span className="text-[12px] shrink-0">✅</span>;
  }
  if (status === 'error') {
    return <span className="text-[12px] shrink-0">❌</span>;
  }
  return (
    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
  );
}

// ── CommandToast 컴포넌트 ────────────────────────────────────────

interface Props {
  toast:     CommandToastEntry;
  onExecute: (id: string) => void;
  onDismiss: (id: string) => void;
  onRetry?:  (id: string) => void;
}

const SUCCESS_DISMISS_MS = 2_000;

export function CommandToast({ toast, onExecute, onDismiss, onRetry }: Props) {
  const meta    = COMMAND_META[toast.command.commandType];
  const summary = getCommandSummary(toast);
  const { status } = toast;

  // 성공 상태 → 2초 후 자동 퇴장
  useEffect(() => {
    if (status !== 'success') return;
    const t = setTimeout(() => onDismiss(toast.id), SUCCESS_DISMISS_MS);
    return () => clearTimeout(t);
  }, [status, toast.id, onDismiss]);

  const isDone = status === 'success' || status === 'error';

  return (
    <div
      className="flex flex-col gap-1.5 px-3 py-2.5 rounded-xl shadow-lg bg-white/95 border border-[#e9e9e7]"
      style={{ backdropFilter: 'blur(8px)', minWidth: 220, maxWidth: 300 }}
    >
      {/* 헤더: 명령 타입 뱃지 */}
      <div className="flex items-center gap-1.5">
        <StatusIcon status={status} color={meta.color} />
        <span
          className="text-[10px] font-semibold uppercase tracking-wide"
          style={{ color: meta.color }}
        >
          명령 · {meta.label}
        </span>
        {status === 'executing' && (
          <span className="ml-auto text-[9px] text-[#9b9a97]">실행 중…</span>
        )}
        {status === 'success' && (
          <span className="ml-auto text-[9px] text-[#448361]">완료</span>
        )}
      </div>

      {/* 결과 or 미리보기 */}
      {isDone ? (
        <p
          className="text-[12px] font-medium leading-snug line-clamp-3"
          style={{ color: status === 'success' ? '#37352f' : '#d44c47' }}
        >
          {toast.resultSummary ?? summary.primary}
        </p>
      ) : (
        <>
          <p className="text-[12px] font-medium text-[#37352f] leading-snug line-clamp-2">
            {summary.primary}
          </p>
          {summary.secondary && (
            <p className="text-[11px] text-[#9b9a97] leading-snug line-clamp-1">
              {summary.secondary}
            </p>
          )}
        </>
      )}

      {/* 원문 */}
      {status === 'pending' && (
        <p className="text-[10px] text-[#c7c5c0] leading-snug line-clamp-1 italic">
          "{toast.originalText.slice(0, 60)}{toast.originalText.length > 60 ? '…' : ''}"
        </p>
      )}

      {/* 버튼 */}
      {status === 'pending' && (
        <div className="flex gap-1.5 mt-0.5">
          <button
            onClick={() => onExecute(toast.id)}
            className="flex-1 h-6 rounded-md text-[11px] font-medium text-white transition-colors"
            style={{ backgroundColor: meta.color }}
          >
            {meta.actionLabel ?? '실행'}
          </button>
          <button
            onClick={() => onDismiss(toast.id)}
            className="flex-1 h-6 rounded-md text-[11px] font-medium text-[#37352f] hover:bg-[#f7f6f3] transition-colors border border-[#e9e9e7]"
          >
            취소
          </button>
        </div>
      )}

      {status === 'executing' && (
        <div className="flex gap-1.5 mt-0.5">
          <div className="flex-1 h-6 rounded-md bg-[#f7f6f3] flex items-center justify-center">
            <span className="text-[10px] text-[#9b9a97]">처리 중…</span>
          </div>
        </div>
      )}

      {status === 'error' && (
        <div className="flex gap-1.5 mt-0.5">
          {onRetry && (
            <button
              onClick={() => onRetry(toast.id)}
              className="flex-1 h-6 rounded-md text-[11px] font-medium text-white transition-colors"
              style={{ backgroundColor: meta.color }}
            >
              다시 시도
            </button>
          )}
          <button
            onClick={() => onDismiss(toast.id)}
            className="flex-1 h-6 rounded-md text-[11px] font-medium text-[#37352f] hover:bg-[#f7f6f3] transition-colors border border-[#e9e9e7]"
          >
            닫기
          </button>
        </div>
      )}
    </div>
  );
}
