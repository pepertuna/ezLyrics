import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// 벅스는 CORS 를 허용하지 않아 프록시가 대신 요청함. 개발 · 미리보기에서는 vite 서버가 직접 처리하고,
// GitHub Pages 배포에서는 Cloudflare Worker(proxy/worker.mjs)가 같은 코드(proxy/bugs.mjs)로 처리함
import { bugsProxyPlugin } from './proxy/node.mjs';

export default defineConfig({
  // GitHub Pages 는 https://아이디.github.io/저장소이름/ 처럼 하위 경로에 올라가므로
  // 파일을 상대 경로로 불러오게 함 (저장소 이름이 바뀌어도 그대로 동작. 이 앱은 페이지 주소 이동이 없어서 가능)
  base: './',
  plugins: [react(), bugsProxyPlugin()],
  // Tauri(npm run app:dev) 가 vite 로그를 가리지 않게
  clearScreen: false,
  // 같은 와이파이의 휴대폰 · 태블릿에서도 접속할 수 있게 (실행하면 Network 주소가 표시됨)
  // Tauri 는 src-tauri/tauri.conf.json 의 devUrl(5173)을 열기 때문에 포트를 고정
  server: { host: true, port: 5173, strictPort: true },
  preview: { host: true },
});
