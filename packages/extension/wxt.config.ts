import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Meeting Notes for Notion',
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
