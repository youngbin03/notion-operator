import { defineContentScript } from 'wxt/utils/define-content-script';

/**
 * Notion URL에서 page_id 추출
 *
 * Notion URL 형식:
 *   https://www.notion.so/PAGE-TITLE-<32hex>
 *   https://www.notion.so/<workspace>/PAGE-TITLE-<32hex>
 *   https://www.notion.so/<32hex-with-dashes>
 */
function extractNotionPageId(url: string): string | null {
  const pathname = new URL(url).pathname;

  // UUID 형식 (8-4-4-4-12 with dashes)
  const uuidMatch = pathname.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (uuidMatch) return uuidMatch[1]!;

  // 32자리 hex (대시 없이, URL 끝부분)
  const hexMatch = pathname.match(/([0-9a-f]{32})(?:[?#]|$)/i);
  if (hexMatch) return hexMatch[1]!;

  return null;
}

export default defineContentScript({
  matches: ['*://*.notion.so/*'],
  runAt: 'document_idle',

  main() {
    const isContextValid = () => {
      try {
        return !!chrome.runtime?.id;
      } catch {
        return false;
      }
    };

    const sendPageId = (url: string) => {
      if (!isContextValid()) return;  // 컨텍스트 무효화 시 조용히 종료

      const pageId = extractNotionPageId(url);
      if (!pageId) return;

      console.log('[content] notion page_id:', pageId);
      chrome.runtime.sendMessage({ type: 'NOTION_PAGE_ID', pageId }).catch(() => {
        // background가 아직 준비 안 됐을 때 무시
      });
    };

    // 초기 페이지 ID 전송
    sendPageId(location.href);

    // Notion은 SPA — URL 변경 감지
    let lastHref = location.href;
    const observer = new MutationObserver(() => {
      if (!isContextValid()) {
        observer.disconnect();  // 컨텍스트 무효화 시 observer 정리
        return;
      }
      if (location.href !== lastHref) {
        lastHref = location.href;
        sendPageId(location.href);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  },
});
