import { create } from 'zustand';
import type { MeetingEvent, ParsedCommand } from '@notion-ai/shared';

// ── 최대 동시 표시 토스트 수 ──────────────────────────────────────
const MAX_ACTIVE = 3;

export interface OverlayToastEntry {
  id:      string;
  event:   MeetingEvent;
  addedAt: number;
}

export type CommandToastStatus = 'pending' | 'executing' | 'success' | 'error';

export interface CommandToastEntry {
  id:            string;
  commandId:     string;
  command:       ParsedCommand;
  originalText:  string;
  addedAt:       number;
  status:        CommandToastStatus;
  resultSummary?: string;
}

interface OverlayState {
  isVisible:      boolean;
  isRecording:    boolean;
  isPaused:       boolean;
  elapsed:        number;
  activeToasts:   OverlayToastEntry[];
  queuedToasts:   OverlayToastEntry[];
  commandToasts:  CommandToastEntry[];
  notionUpdate:   { status: 'ok' | 'error'; detail: string } | null;

  setVisible:       (v: boolean) => void;
  setRecording:     (v: boolean) => void;
  setIsPaused:      (v: boolean) => void;
  setElapsed:       (v: number) => void;
  addToast:         (event: MeetingEvent) => void;
  resolveToast:     (id: string) => void;
  expireToast:      (id: string) => void;
  clearToasts:      () => void;
  addCommandToast:    (entry: Omit<CommandToastEntry, 'id' | 'addedAt' | 'status'> & { status?: CommandToastStatus }) => void;
  updateCommandToast: (commandId: string, status: CommandToastStatus, resultSummary?: string) => void;
  resolveCommand:     (id: string) => void;
  setNotionUpdate:    (v: OverlayState['notionUpdate']) => void;
}

export const useOverlayStore = create<OverlayState>((set) => ({
  isVisible:      false,
  isRecording:    false,
  isPaused:       false,
  elapsed:        0,
  activeToasts:   [],
  queuedToasts:   [],
  commandToasts:  [],
  notionUpdate:   null,

  setVisible:      (v) => set({ isVisible: v }),
  setRecording:    (v) => set({ isRecording: v }),
  setIsPaused:     (v) => set({ isPaused: v }),
  setElapsed:      (v) => set({ elapsed: v }),
  setNotionUpdate: (v) => set({ notionUpdate: v }),

  addCommandToast: ({ commandId, command, originalText, status, resultSummary }) =>
    set((s) => {
      const entry: CommandToastEntry = {
        id:          `cmd-${Date.now()}`,
        commandId,
        command,
        originalText,
        addedAt:     Date.now(),
        status:      status ?? 'pending',
        ...(resultSummary !== undefined ? { resultSummary } : {}),
      };
      return { commandToasts: [...s.commandToasts, entry] };
    }),

  updateCommandToast: (commandId, status, resultSummary) =>
    set((s) => ({
      commandToasts: s.commandToasts.map((t) =>
        t.commandId === commandId
          ? { ...t, status, ...(resultSummary ? { resultSummary } : {}) }
          : t,
      ),
    })),

  resolveCommand: (id) =>
    set((s) => ({ commandToasts: s.commandToasts.filter((t) => t.id !== id) })),

  addToast: (event) =>
    set((s) => {
      const entry: OverlayToastEntry = { id: event.id, event, addedAt: Date.now() };
      if (s.activeToasts.length < MAX_ACTIVE) {
        return { activeToasts: [...s.activeToasts, entry] };
      }
      return { queuedToasts: [...s.queuedToasts, entry] };
    }),

  resolveToast: (id) =>
    set((s) => {
      const remaining = s.activeToasts.filter((t) => t.id !== id);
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
      const [next, ...rest] = s.queuedToasts;
      return {
        activeToasts: next ? [...remaining, next] : remaining,
        queuedToasts: next ? [...rest, toast] : [toast],
      };
    }),

  clearToasts: () => set({ activeToasts: [], queuedToasts: [] }),
}));
