import { defineContentScript } from 'wxt/utils/define-content-script';
import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
// TailwindCSS를 Shadow DOM에 수동 주입 (WXT의 auto-inject 비활성화)
import overlayCSS from './style.css?inline';
import App from './App';

export default defineContentScript({
  matches:          ['*://*.notion.so/*'],
  runAt:            'document_idle',
  cssInjectionMode: 'manual',

  main() {
    // ── Shadow Host: 뷰포트 전체를 덮는 pointer-events:none 고정 레이어 ──
    const host = document.createElement('div');
    host.id = 'notion-ai-overlay-host';
    Object.assign(host.style, {
      position:      'fixed',
      inset:         '0',
      width:         '100vw',
      height:        '100vh',
      pointerEvents: 'none',
      zIndex:        '2147483647',
      overflow:      'hidden',
    });

    // ── Shadow DOM ────────────────────────────────────────────────
    const shadow = host.attachShadow({ mode: 'open' });

    // TailwindCSS 주입
    const style = document.createElement('style');
    style.textContent = overlayCSS;
    shadow.appendChild(style);

    // React 루트 컨테이너
    const container = document.createElement('div');
    container.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    shadow.appendChild(container);

    // DOM에 추가
    document.body.appendChild(host);

    // React 렌더링
    const root = createRoot(container);
    root.render(createElement(App));

    // ── Notion SPA 네비게이션: body가 교체되면 host 재삽입 ───────
    const observer = new MutationObserver(() => {
      if (!document.body.contains(host)) {
        document.body.appendChild(host);
      }
    });
    observer.observe(document.documentElement, { childList: true });
  },
});
