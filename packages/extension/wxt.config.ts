import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  // WXT dev 서버를 3002로 변경 (백엔드 API 서버 3000과 충돌 방지)
  dev: {
    server: { port: 3002 },
  },
  manifest: {
    name: 'Meets: Notion AI Note-taking',
    icons: {
      16:  '/icon-16.png',
      48:  '/icon-48.png',
      128: '/icon-128.png',
    },
    permissions: ['sidePanel', 'tabs', 'storage', 'scripting'],
    host_permissions: [
      'https://api.notion.com/*',
      'http://localhost:3001/*',
      'ws://localhost:3001/*',
      '<all_urls>',
    ],
    // action을 명시적으로 비워 popup 자동 감지 비활성화
    // → background의 setPanelBehavior가 아이콘 클릭 처리
    action: {},
  },
  vite: () => ({
    plugins: [tailwindcss()],
  }),
});
