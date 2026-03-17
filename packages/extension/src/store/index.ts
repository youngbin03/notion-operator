import { create } from 'zustand';
import type { TranscriptSegment } from '@notion-ai/shared';

interface TranscriptStore {
  segments: TranscriptSegment[];
  isRecording: boolean;
  elapsed: number;
  notionPageId: string | null;

  setRecording: (v: boolean) => void;
  setElapsed: (v: number) => void;
  setNotionPageId: (id: string) => void;
  /** interim(is_final=false)이면 마지막 interim 교체, final이면 확정 추가 */
  addOrUpdateSegment: (seg: Omit<TranscriptSegment, 'id'>) => void;
  clearSegments: () => void;
}

export const useTranscriptStore = create<TranscriptStore>((set) => ({
  segments: [],
  isRecording: false,
  elapsed: 0,
  notionPageId: null,

  setRecording: (v) => set({ isRecording: v }),
  setElapsed: (v) => set({ elapsed: v }),
  setNotionPageId: (id) => set({ notionPageId: id }),

  addOrUpdateSegment: (incoming) =>
    set((state) => {
      const last = state.segments[state.segments.length - 1];

      if (!incoming.isFinal) {
        // interim: 마지막이 같은 화자의 interim이면 텍스트만 교체
        if (last && !last.isFinal && last.speaker === incoming.speaker) {
          return {
            segments: [
              ...state.segments.slice(0, -1),
              { ...last, text: incoming.text, confidence: incoming.confidence },
            ],
          };
        }
        // 새 interim 추가
        return {
          segments: [
            ...state.segments,
            { ...incoming, id: crypto.randomUUID() },
          ],
        };
      }

      // final: 마지막 interim을 교체 (있으면)
      if (last && !last.isFinal) {
        return {
          segments: [
            ...state.segments.slice(0, -1),
            { ...incoming, id: last.id, isFinal: true },
          ],
        };
      }
      // interim 없이 final이 온 경우
      return {
        segments: [
          ...state.segments,
          { ...incoming, id: crypto.randomUUID(), isFinal: true },
        ],
      };
    }),

  clearSegments: () => set({ segments: [] }),
}));
