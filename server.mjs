/**
 * server.mjs — 직접 띄우는 Node 서버 (의존성 없음, Node 18 이상). GitHub Pages 배포에는 쓰지 않음
 *  - npm run build 로 만든 dist/ 를 그대로 내보내고
 *  - /bugs/... 요청은 벅스로 대신 보내 줌 (proxy/bugs.mjs)
 *
 * 실행:  npm run build && npm start
 * 환경 변수:
 *  PORT  기본 8080. Render · Railway · Fly.io 같은 호스팅은 이 값을 알아서 넣어 줌
 *  HOST  기본 0.0.0.0 (같은 와이파이의 휴대폰 등 다른 기기에서도 접속 가능)
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleBugsRequest } from './proxy/node.mjs';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  // dist 바깥 파일을 읽지 못하게 막음 (../ 같은 경로)
  const file = path.resolve(DIST, '.' + decodeURIComponent(pathname));
  if (file !== DIST && !file.startsWith(DIST + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  let target = file;
  try {
    if ((await fs.stat(target)).isDirectory()) target = path.join(target, 'index.html');
    await fs.access(target);
  } catch {
    target = path.join(DIST, 'index.html'); // 없는 주소는 앱 첫 화면으로
  }
  try {
    const body = await fs.readFile(target);
    const ext = path.extname(target);
    res.writeHead(200, {
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      // 빌드 파일 이름에 해시가 붙는 assets/ 는 오래 캐시, index.html 은 매번 새로
      'cache-control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      .end('dist/ 가 없어요. 먼저 npm run build 를 실행해 주세요.');
  }
}

const server = http.createServer((req, res) => {
  const { pathname, search } = new URL(req.url ?? '/', 'http://local');
  if (pathname.startsWith('/bugs/')) {
    void handleBugsRequest(req, res, pathname.slice('/bugs'.length) + search);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  void serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`easyLyrics 서버 실행 중`);
  console.log(`  이 컴퓨터:   http://localhost:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.family === 'IPv4' && !a.internal) console.log(`  다른 기기:   http://${a.address}:${PORT}`);
      }
    }
  }
});
