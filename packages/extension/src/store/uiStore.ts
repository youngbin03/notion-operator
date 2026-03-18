import { create } from 'zustand';

interface UiState {
  panelMode: 'compact' | 'expanded';
  isPaused:  boolean;
  setPanelMode: (mode: 'compact' | 'expanded') => void;
  setIsPaused:  (paused: boolean) => void;
}

export const useUiStore = create<UiState>((set) => ({
  panelMode: 'expanded',
  isPaused:  false,
  setPanelMode: (mode)   => set({ panelMode: mode }),
  setIsPaused:  (paused) => set({ isPaused: paused }),
}));
