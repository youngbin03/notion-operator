/**
 * Permission Page — 탭으로 열린 Extension Page
 *
 * 탭 컨텍스트에서 getUserMedia()를 호출하면
 * Chrome이 마이크 권한 다이얼로그를 정상적으로 표시함.
 * 허용 후 Background에 PERMISSION_GRANTED 전송 → Side Panel 열기.
 */

const root = document.getElementById('root')!;

function render(html: string) {
  root.innerHTML = html;
}

function showRequest() {
  render(`
    <div class="icon">🎙️</div>
    <div class="title">Notion AI Recorder</div>
    <div class="desc">회의 내용을 실시간으로 전사하고\nNotion에 자동으로 기록합니다.\n\n마이크 접근 권한이 필요합니다.</div>
    <button id="btn">마이크 권한 허용</button>
  `);

  const btn = document.getElementById('btn') as HTMLButtonElement;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '요청 중…';
    await requestMic();
  });
}

function showSuccess() {
  render(`
    <div class="icon">✅</div>
    <div class="title">권한 허용됨</div>
    <div class="desc">Side Panel을 여는 중입니다…\n이 탭은 자동으로 닫힙니다.</div>
  `);
}

function showDenied() {
  render(`
    <div class="icon">🚫</div>
    <div class="title">마이크 접근 거부됨</div>
    <div class="desc">Chrome 설정에서 권한을 초기화한 후\n다시 시도해주세요.\n\n방법:\n① 주소창 왼쪽 🔒 아이콘 클릭\n② 사이트 설정 → 마이크 → 허용\n또는\nChrome 설정 → 개인정보 보호 및 보안\n→ 사이트 설정 → 마이크\n→ 차단 목록에서 이 확장 제거</div>
    <button id="btn-retry">다시 시도</button>
  `);
  document.getElementById('btn-retry')?.addEventListener('click', showRequest);
}

function showError(msg: string) {
  render(`
    <div class="icon">⚠️</div>
    <div class="title">오류 발생</div>
    <div class="error">${msg}</div>
    <button id="btn-retry">다시 시도</button>
  `);
  document.getElementById('btn-retry')?.addEventListener('click', showRequest);
}

async function requestMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // 권한 확보 확인 후 즉시 스트림 해제 — 실제 캡처는 Offscreen에서
    stream.getTracks().forEach((t) => t.stop());

    showSuccess();

    // Background에 알림 → Side Panel 열기
    await chrome.runtime.sendMessage({ type: 'PERMISSION_GRANTED' });

    // 잠시 후 탭 닫기
    setTimeout(() => window.close(), 800);
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : 'UnknownError';
    if (name === 'NotAllowedError') {
      showDenied();
    } else {
      showError(`[${name}] ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

showRequest();
