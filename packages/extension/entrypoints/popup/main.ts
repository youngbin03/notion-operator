// 버튼 클릭(user gesture) → chrome.sidePanel.open() 호출
// async IIFE 대신 click handler로 user gesture context 유지
document.getElementById('btn')!.addEventListener('click', () => {
  // await 없이 동기 호출 — user gesture 컨텍스트 유지
  chrome.sidePanel.open({});
  window.close();
});
