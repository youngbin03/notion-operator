import { create } from 'zustand';
import type { MeetingEvent } from '@notion-ai/shared';

// ── 최대 동시 표시 토스트 수 ──────────────────────────────────────
const MAX_ACTIVE = 3;

export interface ToastEntry {
  id:      string;
  event:   MeetingEvent;
  addedAt: number;
}

interface ToastState {
  /** 화면에 표시 중인 토스트 (최대 MAX_ACTIVE) */
  activeToasts: ToastEntry[];
  /** 대기 중인 토스트 (overflow + 만료된 토스트) — 대기열 탭에 표시 */
  queuedToasts: ToastEntry[];

  addToast:     (event: MeetingEvent) => void;
  resolveToast: (id: string) => void;   // 사용자가 수락/무시
  expireToast:  (id: string) => void;   // 10초 자동 만료 → 대기열로
  clearToasts:  () => void;
}

export const useToastStore = create<ToastState>((set) => ({
  activeToasts: [],
  queuedToasts: [],

  addToast: (event) =>
    set((s) => {
      const entry: ToastEntry = { id: event.id, event, addedAt: Date.now() };
      if (s.activeToasts.length < MAX_ACTIVE) {
        return { activeToasts: [...s.activeToasts, entry] };
      }
      return { queuedToasts: [...s.queuedToasts, entry] };
    }),

  resolveToast: (id) =>
    set((s) => {
      const remaining = s.activeToasts.filter((t) => t.id !== id);
      // 대기열 앞에서 하나를 active로 승격
      const [next, ...rest] = s.queuedToasts;
      return {
        activeToasts: next ? [...remaining, next] : remaining,
        queuedToasts: next ? rest : s.queuedToasts,
      };
    }),

  expireToast: (id) =>
    set((s) => {
      const toast = s.activeToasts.find((t) => t.id === id);
      if (!toast) return s;
      const remaining = s.activeToasts.filter((t) => t.id !== id);
      // 대기열 앞에서 하나를 active로 승격
      const [next, ...rest] = s.queuedToasts;
      return {
        activeToasts: next ? [...remaining, next] : remaining,
        // 만료된 토스트는 대기열 뒤에 추가 (대기열 탭에서 확인 가능)
        queuedToasts: next ? [...rest, toast] : [toast],
      };
    }),

  clearToasts: () => set({ activeToasts: [], queuedToasts: [] }),
}));
