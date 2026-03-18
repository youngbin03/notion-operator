import { useEffect } from 'react';
import { useOverlayStore } from '../overlayStore';
import { OverlayToast } from './OverlayToast';
import type { BarPos } from './RecordingBar';

const TOAST_TTL_MS = 10_000;
// RecordingBar 높이(40px) + 간격(8px)
const BAR_HEIGHT_OFFSET = 48;

interface Props {
  barPos:    BarPos;
  onAccept:  (id: string) => void;
  onDismiss: (id: string) => void;
}

export function OverlayToastStack({ barPos, onAccept, onDismiss }: Props) {
  const { activeToasts, resolveToast, expireToast } = useOverlayStore();

  // 각 active 토스트에 대해 개별 만료 타이머
  useEffect(() => {
    if (activeToasts.length === 0) return;
    const timers = activeToasts.map((toast) =>
      setTimeout(() => {
        expireToast(toast.id);
        onDismiss(toast.id);
      }, TOAST_TTL_MS - (Date.now() - toast.addedAt)),
    );
    return () => { timers.forEach(clearTimeout); };
  }, [activeToasts.map((t) => t.id).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  if (activeToasts.length === 0) return null;

  const handleAccept = (id: string) => {
    resolveToast(id);
    onAccept(id);
  };

  const handleDismiss = (id: string) => {
    resolveToast(id);
    onDismiss(id);
  };

  return (
    <div
      style={{
        position:      'absolute',
        bottom:        barPos.bottom + BAR_HEIGHT_OFFSET,
        right:         barPos.right,
        pointerEvents: 'auto',
        display:       'flex',
        flexDirection: 'column',
        gap:           8,
        alignItems:    'flex-end',
      }}
    >
      {activeToasts.map((toast) => (
        <OverlayToast
          key={toast.id}
          toast={toast}
          onAccept={handleAccept}
          onDismiss={handleDismiss}
        />
      ))}
    </div>
  );
}
