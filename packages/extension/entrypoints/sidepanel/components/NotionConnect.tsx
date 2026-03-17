import { useEffect, useState } from 'react';

const SERVER_URL = 'http://localhost:3000';

interface ConnectState {
  connected: boolean;
  workspaceName?: string;
  loading: boolean;
}

export function NotionConnect() {
  const [state, setState] = useState<ConnectState>({ connected: false, loading: true });

  // 스토리지에서 연결 상태 로드
  useEffect(() => {
    chrome.storage.local.get(['notionConnected', 'workspaceName', 'notionJwt'], (res) => {
      setState({
        connected:     !!res['notionConnected'] && !!res['notionJwt'],
        workspaceName: res['workspaceName'] as string | undefined,
        loading:       false,
      });
    });

    // auth-success 페이지에서 저장 후 변경 감지
    const handleChange = (changes: Record<string, chrome.storage.StorageChange>) => {
      if ('notionConnected' in changes || 'notionJwt' in changes) {
        chrome.storage.local.get(['notionConnected', 'workspaceName', 'notionJwt'], (res) => {
          setState({
            connected:     !!res['notionConnected'] && !!res['notionJwt'],
            workspaceName: res['workspaceName'] as string | undefined,
            loading:       false,
          });
        });
      }
    };
    chrome.storage.onChanged.addListener(handleChange);
    return () => chrome.storage.onChanged.removeListener(handleChange);
  }, []);

  // runtime 메시지 수신 (auth-success → sidepanel)
  useEffect(() => {
    const handler = (msg: { type: string; workspaceName?: string }) => {
      if (msg.type === 'NOTION_CONNECTED') {
        setState({ connected: true, workspaceName: msg.workspaceName, loading: false });
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, []);

  const handleConnect = () => {
    const extensionId = chrome.runtime.id;
    chrome.tabs.create({ url: `${SERVER_URL}/auth/notion/start?extension_id=${extensionId}` });
  };

  const handleDisconnect = () => {
    chrome.storage.local.remove(['notionJwt', 'workspaceName', 'workspaceId', 'notionConnected']);
    setState({ connected: false, loading: false });
  };

  if (state.loading) return null;

  if (state.connected) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] text-emerald-600 dark:text-emerald-400
                         bg-emerald-50 dark:bg-emerald-900/30
                         px-1.5 py-0.5 rounded truncate max-w-[90px]"
              title={state.workspaceName}>
          ✓ {state.workspaceName ?? 'Connected'}
        </span>
        <button
          onClick={handleDisconnect}
          title="연결 해제"
          className="text-[10px] text-gray-400 hover:text-red-500 transition-colors leading-none"
        >
          ✕
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={handleConnect}
      className="flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-medium
                 bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400
                 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
    >
      🔗 Notion 연결
    </button>
  );
}
