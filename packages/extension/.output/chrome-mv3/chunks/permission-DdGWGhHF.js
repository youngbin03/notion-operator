import"./_virtual_wxt-html-plugins-DPbbfBKe.js";const s=document.getElementById("root");function n(t){s.innerHTML=t}function i(){n(`
    <div class="icon">🎙️</div>
    <div class="title">Notion AI Recorder</div>
    <div class="desc">회의 내용을 실시간으로 전사하고
Notion에 자동으로 기록합니다.

마이크 접근 권한이 필요합니다.</div>
    <button id="btn">마이크 권한 허용</button>
  `);const t=document.getElementById("btn");t.addEventListener("click",async()=>{t.disabled=!0,t.textContent="요청 중…",await r()})}function o(){n(`
    <div class="icon">✅</div>
    <div class="title">권한 허용됨</div>
    <div class="desc">Side Panel을 여는 중입니다…
이 탭은 자동으로 닫힙니다.</div>
  `)}function d(){var t;n(`
    <div class="icon">🚫</div>
    <div class="title">마이크 접근 거부됨</div>
    <div class="desc">Chrome 설정에서 권한을 초기화한 후
다시 시도해주세요.

방법:
① 주소창 왼쪽 🔒 아이콘 클릭
② 사이트 설정 → 마이크 → 허용
또는
Chrome 설정 → 개인정보 보호 및 보안
→ 사이트 설정 → 마이크
→ 차단 목록에서 이 확장 제거</div>
    <button id="btn-retry">다시 시도</button>
  `),(t=document.getElementById("btn-retry"))==null||t.addEventListener("click",i)}function c(t){var e;n(`
    <div class="icon">⚠️</div>
    <div class="title">오류 발생</div>
    <div class="error">${t}</div>
    <button id="btn-retry">다시 시도</button>
  `),(e=document.getElementById("btn-retry"))==null||e.addEventListener("click",i)}async function r(){try{(await navigator.mediaDevices.getUserMedia({audio:!0})).getTracks().forEach(e=>e.stop()),o(),await chrome.runtime.sendMessage({type:"PERMISSION_GRANTED"}),setTimeout(()=>window.close(),800)}catch(t){const e=t instanceof Error?t.name:"UnknownError";e==="NotAllowedError"?d():c(`[${e}] ${t instanceof Error?t.message:String(t)}`)}}i();
