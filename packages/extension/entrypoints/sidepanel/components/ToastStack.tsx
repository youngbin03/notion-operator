import { useEffect } from 'react';
import { useToastStore } from '../../../src/store/toastStore';
import { Toast } from './Toast';

// ── ToastStack ───────────────────────────────────────────────────
// activeToasts를 CompactBar 위에 쌓아서 표시.
// 10초 후 자동 만료 → expireToast() → 대기열로 이동.

const TOAST_TTL_MS = 10_000;

export function ToastStack({
  onAccept,
  onDismiss,
}: {
  onAccept:  (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const { activeToasts, resolveToast, expireToast } = useToastStore();

  // 각 active 토스트에 대해 개별 만료 타이머
  useEffect(() => {
    if (activeToasts.length === 0) return;

    const timers = activeToasts.map((toast) =>
      setTimeout(() => {
        expireToast(toast.id);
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
    <div className="px-3 pb-2 flex flex-col gap-2">
      {activeToasts.map((toast) => (
        <Toast
          key={toast.id}
          toast={toast}
          onAccept={handleAccept}
          onDismiss={handleDismiss}
        />
      ))}
    </div>
  );
}
