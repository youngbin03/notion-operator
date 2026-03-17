const params      = new URLSearchParams(location.search);
const token       = params.get('token');
const workspace   = params.get('workspace')    ?? '';
const workspaceId = params.get('workspace_id') ?? '';

const iconEl  = document.getElementById('icon')!;
const titleEl = document.getElementById('title')!;
const msgEl   = document.getElementById('msg')!;

if (!token) {
  iconEl.textContent  = '❌';
  titleEl.textContent = '연결 실패';
  msgEl.textContent   = '토큰을 받지 못했습니다. 다시 시도해 주세요.';
} else {
  // chrome.storage.local에 저장 → sidepanel이 onChanged로 감지
  chrome.storage.local.set({
    notionJwt:      token,
    workspaceName:  workspace,
    workspaceId:    workspaceId,
    notionConnected: true,
  }, () => {
    // sidepanel에 메시지 전송 (열려 있는 경우)
    chrome.runtime.sendMessage({
      type: 'NOTION_CONNECTED',
      workspaceName: workspace,
    }).catch(() => { /* sidepanel이 닫혀 있으면 무시 */ });

    iconEl.textContent  = '✅';
    titleEl.textContent = '연결 완료!';
    msgEl.textContent   = `${workspace} 워크스페이스가 연결되었습니다.`;

    // 1.5초 후 탭 닫기
    setTimeout(() => window.close(), 1500);
  });
}
