import { create } from 'zustand';
import type { MeetingEvent } from '@notion-ai/shared';

interface EventState {
  pendingEvents:   MeetingEvent[];
  confirmedEvents: MeetingEvent[];
  dismissedEvents: MeetingEvent[];
  autoMode:        boolean;

  addEvent:      (event: MeetingEvent) => void;
  confirmEvent:  (id: string, editedData?: Record<string, unknown>) => void;
  dismissEvent:  (id: string) => void;
  setEventStatus: (id: string, status: MeetingEvent['status']) => void;
  setAutoMode:   (on: boolean) => void;
  clearEvents:   () => void;
}

export const useEventStore = create<EventState>((set) => ({
  pendingEvents:   [],
  confirmedEvents: [],
  dismissedEvents: [],
  autoMode:        false,

  addEvent: (event) =>
    set((s) => {
      // 중복 방지 (같은 rawText + type)
      const isDuplicate = s.pendingEvents.some(
        (e) => e.rawText === event.rawText && e.type === event.type,
      );
      if (isDuplicate) return s;
      return { pendingEvents: [event, ...s.pendingEvents] };
    }),

  confirmEvent: (id, editedData) =>
    set((s) => {
      const event = s.pendingEvents.find((e) => e.id === id);
      if (!event) return s;
      const updated: MeetingEvent = {
        ...event,
        extractedData: editedData ?? event.extractedData,
        status:        'confirmed',
      };
      return {
        pendingEvents:   s.pendingEvents.filter((e) => e.id !== id),
        confirmedEvents: [updated, ...s.confirmedEvents],
      };
    }),

  dismissEvent: (id) =>
    set((s) => {
      const event = s.pendingEvents.find((e) => e.id === id);
      if (!event) return s;
      return {
        pendingEvents:   s.pendingEvents.filter((e) => e.id !== id),
        dismissedEvents: [{ ...event, status: 'dismissed' }, ...s.dismissedEvents],
      };
    }),

  setEventStatus: (id, status) =>
    set((s) => ({
      confirmedEvents: s.confirmedEvents.map((e) =>
        e.id === id ? { ...e, status } : e,
      ),
    })),

  setAutoMode: (on) => set({ autoMode: on }),

  clearEvents: () => set({ pendingEvents: [], confirmedEvents: [], dismissedEvents: [] }),
}));
