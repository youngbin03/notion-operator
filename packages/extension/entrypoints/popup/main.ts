// 버튼 클릭(user gesture) → chrome.sidePanel.open() 호출
// async IIFE 대신 click handler로 user gesture context 유지
document.getElementById('btn')!.addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (tabId !== undefined) {
      chrome.sidePanel.open({ tabId });
    }
    window.close();
  });
});
