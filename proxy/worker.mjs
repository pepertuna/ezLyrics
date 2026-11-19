/**
 * proxy/worker.mjs — GitHub Pages 배포용 벅스 프록시 (Cloudflare Worker)
 *
 * GitHub Pages 는 파일만 올려 주는 곳이라 프록시를 돌릴 수 없으므로, 이 Worker 를 따로 배포하고
 * 빌드할 때 VITE_BUGS_BASE 에 이 Worker 주소(…/bugs)를 넣는다. 배포 방법은 proxy/wrangler.toml 참고.
 *
 * 화면(github.io)과 프록시(workers.dev)의 주소가 달라서 CORS 헤더를 붙여 줘야 브라우저가 응답을 읽을 수 있다.
 * 남이 이 프록시를 가져다 쓰지 못하도록 ALLOWED_ORIGINS 에 적힌 사이트에서 온 요청만 받는다.
 */
import { proxyBugs, toBugsUrl } from './bugs.mjs';

const parseOrigins = value =>
  String(value ?? '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    const allowed = parseOrigins(env?.ALLOWED_ORIGINS);
    const allowAny = allowed.includes('*');

    const cors = {
      'access-control-allow-origin': allowAny ? '*' : origin ?? '',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-max-age': '86400',
      vary: 'Origin',
    };

    if (!allowAny && !(origin && allowed.includes(origin))) {
      return new Response('origin not allowed', {
        status: 403,
        headers: { 'content-type': 'text/plain; charset=utf-8', vary: 'Origin' },
      });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!url.pathname.startsWith('/bugs/')) {
      return new Response('not found', { status: 404, headers: { ...cors, 'content-type': 'text/plain; charset=utf-8' } });
    }

    const pathAndQuery = url.pathname.slice('/bugs'.length) + url.search;

    // 같은 검색 · 같은 곡은 Cloudflare 캐시에서 바로 돌려줘 벅스 요청을 줄임 (s-maxage 동안)
    const cache = globalThis.caches?.default;
    const target = toBugsUrl(pathAndQuery);
    const cacheKey = cache && target && request.method === 'GET' ? new Request(target) : null;
    let res = cacheKey ? await cache.match(cacheKey) : undefined;
    if (!res) {
      res = await proxyBugs(pathAndQuery, request.method);
      if (cacheKey && res.ok) ctx?.waitUntil?.(cache.put(cacheKey, res.clone()));
    }

    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
