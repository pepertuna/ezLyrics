/**
 * proxy/node.mjs — Node 용 연결부 (vite 개발 서버 · 미리보기 · server.mjs)
 * 실제 프록시 동작은 proxy/bugs.mjs 에 있음.
 */
import { proxyBugs } from './bugs.mjs';

/**
 * Node http 요청 처리기. pathAndQuery 는 /bugs 를 뺀 나머지.
 * (vite 의 middlewares.use('/bugs', ...) 는 앞부분을 떼고 req.url 로 넘겨 주고, server.mjs 는 직접 떼서 넘김)
 */
export async function handleBugsRequest(req, res, pathAndQuery = req.url ?? '/') {
  const r = await proxyBugs(pathAndQuery, req.method);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(r.body ? Buffer.from(await r.arrayBuffer()) : undefined);
}

/** vite 플러그인: 개발 서버와 미리보기 서버 모두에 /bugs 프록시를 붙임 */
export function bugsProxyPlugin() {
  // 주의: configureServer 가 함수를 돌려주면 vite 가 "나중에 붙일 미들웨어"로 여기고 호출하므로 아무것도 돌려주지 않음
  const mount = server => {
    server.middlewares.use('/bugs', (req, res) => { void handleBugsRequest(req, res); });
  };
  return {
    name: 'bugs-proxy',
    configureServer: mount,
    configurePreviewServer: mount,
  };
}
