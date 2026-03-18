import { useCallback, useEffect, useRef, useState } from 'react';
import { useOverlayStore } from './overlayStore';
import { RecordingBar } from './components/RecordingBar';
import { OverlayToastStack } from './components/OverlayToastStack';
import { CommandToast } from './components/CommandToast';
import type { MeetingEvent, ParsedCommand } from '@notion-ai/shared';
import type { BarPos } from './components/RecordingBar';

const SERVER_URL = 'http://localhost:3000';

export default function App() {
  const {
    isRecording, isPaused, elapsed, activeToasts, queuedToasts, commandToasts, notionUpdate,
    setRecording, setIsPaused, setElapsed, setVisible,
    addToast, resolveToast, addCommandToast, updateCommandToast, resolveCommand, setNotionUpdate,
  } = useOverlayStore();

  const [barPos, setBarPos] = useState<BarPos>({ bottom: 24, right: 24 });
  const tickRef            = useRef<ReturnType<typeof setInterval> | null>(null);
  const notionUpdateTimer  = useRef<ReturnType<typeof setTimeout>  | null>(null);

  // ── 마운트: session storage에서 녹음 상태 복구 ────────────────
  useEffect(() => {
    chrome.storage.session.get(
      ['isRecording', 'isPaused', 'recordingStartedAt'],
      (res: { isRecording?: boolean; isPaused?: boolean; recordingStartedAt?: number }) => {
        if (res.isRecording) {
          const elapsed = res.recordingStartedAt
            ? Math.floor((Date.now() - res.recordingStartedAt) / 1000)
            : 0;
          setRecording(true);
          setIsPaused(!!res.isPaused);
          setElapsed(elapsed);
          setVisible(true);
        }
      },
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 경과 시간 틱 ─────────────────────────────────────────────
  useEffect(() => {
    if (!isRecording || isPaused) {
      if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
      return;
    }
    tickRef.current = setInterval(() => {
      setElapsed(useOverlayStore.getState().elapsed + 1);
    }, 1000);
    return () => {
      if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    };
  }, [isRecording, isPaused]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── background 메시지 수신 ────────────────────────────────────
  useEffect(() => {
    const handler = (msg: {
      type:          string;
      event?:        MeetingEvent;
      command?:      ParsedCommand;
      commandId?:    string;
      originalText?: string;
      commandType?:  string;
      status?:       'ok' | 'error';
      action?:       string;
      detail?:       string;
      error?:        string;
      ok?:           boolean;
      summary?:      string;
    }) => {
      switch (msg.type) {
        case 'RECORDING_STARTED':
          setRecording(true);
          setIsPaused(false);
          setElapsed(0);
          setVisible(true);
          if (tickRef.current) clearInterval(tickRef.current);
          tickRef.current = setInterval(() => {
            setElapsed(useOverlayStore.getState().elapsed + 1);
          }, 1000);
          break;

        case 'RECORDING_STOPPED':
          setRecording(false);
          setIsPaused(false);
          if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
          // 활성 토스트가 없으면 오버레이 숨김
          if (useOverlayStore.getState().activeToasts.length === 0) {
            setVisible(false);
          }
          break;

        case 'RECORDING_ERROR':
          setRecording(false);
          setIsPaused(false);
          if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
          break;

        case 'MEETING_EVENT':
          if (msg.event) {
            addToast(msg.event);
            setVisible(true);
          }
          break;

        case 'VOICE_COMMAND':
          if (msg.command && msg.commandId) {
            addCommandToast({ commandId: msg.commandId, command: msg.command, originalText: msg.originalText ?? '' });
            setVisible(true);
          }
          break;

        case 'NOTION_UPDATE':
          if (msg.status) {
            if (notionUpdateTimer.current) clearTimeout(notionUpdateTimer.current);
            setNotionUpdate({ status: msg.status, detail: msg.detail ?? '' });
            notionUpdateTimer.current = setTimeout(() => setNotionUpdate(null), 3000);
          }
          break;

        case 'COMMAND_RESULT': {
          if (!msg.commandId) break;
          const resultSummary = msg.summary ?? msg.error;
          const existing = useOverlayStore.getState().commandToasts.find(
            (t) => t.commandId === msg.commandId,
          );
          if (existing) {
            updateCommandToast(msg.commandId, msg.ok ? 'success' : 'error', resultSummary);
          } else if (msg.commandType) {
            // auto-execute: VOICE_COMMAND 없이 결과만 도착 → 결과 토스트 직접 생성
            addCommandToast({
              commandId:    msg.commandId,
              command:      {
                commandType: msg.commandType as ParsedCommand['commandType'],
                confidence:  1,
                ambiguous:   false,
              },
              originalText:  '',
              status:        msg.ok ? 'success' : 'error',
              resultSummary,
            });
            setVisible(true);
          }
          break;
        }
      }
    };

    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 이벤트 실행 (Notion API) ──────────────────────────────────
  const executeEvent = useCallback(async (event: MeetingEvent) => {
    const { notionJwt, workspaceConfig } = await chrome.storage.local.get(
      ['notionJwt', 'workspaceConfig'],
    ) as { notionJwt?: string; workspaceConfig?: unknown };

    if (!workspaceConfig) return;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (notionJwt) headers['Authorization'] = `Bearer ${notionJwt}`;

    await fetch(`${SERVER_URL}/api/events/execute`, {
      method: 'POST', headers,
      body: JSON.stringify({ event, workspaceConfig }),
    }).catch(console.error);
  }, []);

  // ── 토스트 수락 ───────────────────────────────────────────────
  const handleToastAccept = useCallback((id: string) => {
    const entry =
      useOverlayStore.getState().activeToasts.find((t) => t.id === id) ??
      useOverlayStore.getState().queuedToasts.find((t) => t.id === id);
    if (entry) executeEvent(entry.event).catch(console.error);
  }, [executeEvent]);

  // ── 토스트 무시 ───────────────────────────────────────────────
  const handleToastDismiss = useCallback((_id: string) => {
    // resolveToast는 OverlayToastStack 내부에서 이미 호출됨
  }, []);

  // ── 일시정지 ─────────────────────────────────────────────────
  const handlePause = useCallback(() => {
    console.log('[overlay] pause clicked');
    setIsPaused(true);
    chrome.storage.session.set({ isPaused: true }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'PAUSE_RECORDING' })
      .then(() => console.log('[overlay] pause message sent'))
      .catch((e) => console.error('[overlay] pause message failed:', e));
  }, [setIsPaused]);

  // ── 재개 ─────────────────────────────────────────────────────
  const handleResume = useCallback(() => {
    console.log('[overlay] resume clicked');
    setIsPaused(false);
    chrome.storage.session.set({ isPaused: false }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'RESUME_RECORDING' })
      .then(() => console.log('[overlay] resume message sent'))
      .catch((e) => console.error('[overlay] resume message failed:', e));
  }, [setIsPaused]);

  // ── 녹음 종료 ────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    console.log('[overlay] stop clicked');
    setRecording(false);
    setIsPaused(false);
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    chrome.runtime.sendMessage({ type: 'STOP_RECORDING' })
      .then(() => console.log('[overlay] stop message sent'))
      .catch((e) => console.error('[overlay] stop message failed:', e));
    // RECORDING_STOPPED 메시지가 돌아와서 최종 상태 정리됨
  }, [setRecording, setIsPaused]);

  // ── 패널 열기 ────────────────────────────────────────────────
  const handleOpenPanel = useCallback(() => {
    chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
  }, []);

  // ── 명령 토스트 실행 ─────────────────────────────────────────
  const handleCommandExecute = useCallback((id: string) => {
    const entry = useOverlayStore.getState().commandToasts.find((t) => t.id === id);
    if (entry) {
      updateCommandToast(entry.commandId, 'executing');
      chrome.runtime.sendMessage({
        type:      'EXECUTE_COMMAND',
        commandId: entry.commandId,
        command:   entry.command,
      }).catch(console.error);
    }
  }, [updateCommandToast]);

  const handleCommandDismiss = useCallback((id: string) => {
    const entry = useOverlayStore.getState().commandToasts.find((t) => t.id === id);
    if (entry?.status === 'pending') {
      chrome.runtime.sendMessage({
        type:      'COMMAND_CANCEL',
        commandId: entry.commandId,
      }).catch(() => {});
    }
    resolveCommand(id);
  }, [resolveCommand]);

  const handleCommandRetry = useCallback((id: string) => {
    const entry = useOverlayStore.getState().commandToasts.find((t) => t.id === id);
    if (entry) {
      updateCommandToast(entry.commandId, 'executing');
      chrome.runtime.sendMessage({
        type:      'EXECUTE_COMMAND',
        commandId: entry.commandId,
        command:   entry.command,
      }).catch(console.error);
    }
  }, [updateCommandToast]);

  // 표시할 것이 없으면 렌더링 생략
  const hasContent = isRecording || activeToasts.length > 0 || commandToasts.length > 0;
  if (!hasContent) return null;

  return (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {/* 명령 토스트 — RecordingBar 위에 표시 */}
      {commandToasts.length > 0 && (
        <div
          style={{
            position:  'fixed',
            bottom:    barPos.bottom + 64,
            right:     barPos.right,
            display:   'flex',
            flexDirection: 'column',
            gap:       8,
            pointerEvents: 'auto',
            zIndex:    2147483645,
          }}
        >
          {commandToasts.slice(-2).map((t) => (
            <CommandToast
              key={t.id}
              toast={t}
              onExecute={handleCommandExecute}
              onDismiss={handleCommandDismiss}
              onRetry={handleCommandRetry}
            />
          ))}
        </div>
      )}
      <OverlayToastStack
        barPos={barPos}
        onAccept={handleToastAccept}
        onDismiss={handleToastDismiss}
      />
      <RecordingBar
        pos={barPos}
        onPosChange={setBarPos}
        isRecording={isRecording}
        isPaused={isPaused}
        elapsed={elapsed}
        queuedCount={queuedToasts.length}
        notionUpdate={notionUpdate}
        onPause={handlePause}
        onResume={handleResume}
        onStop={handleStop}
        onOpenPanel={handleOpenPanel}
      />
    </div>
  );
}
