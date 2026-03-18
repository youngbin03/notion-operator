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
      <div className="flex items-center gap-1">
        <span className="text-[11px] text-[#448361] truncate max-w-[80px]"
              title={state.workspaceName}>
          {state.workspaceName ?? 'Connected'}
        </span>
        <button
          onClick={handleDisconnect}
          title="연결 해제"
          className="h-7 w-7 flex items-center justify-center rounded-md
                     text-[#9b9a97] hover:bg-[#fbe4e4] dark:hover:bg-[#3d2121]
                     hover:text-[#eb5757] transition-colors"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2"/>
          </svg>
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={handleConnect}
      className="h-7 px-2.5 rounded-md text-[12px] font-medium
                 text-[#37352f] dark:text-[#ffffffcf]
                 bg-[#f7f6f3] dark:bg-[#252525]
                 hover:bg-[#efedea] dark:hover:bg-[#2f2f2f] transition-colors"
    >
      Notion 연결
    </button>
  );
}
