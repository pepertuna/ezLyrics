/**
 * proxy/bugs.mjs — 벅스 프록시 핵심 (웹 표준 fetch/Response 만 사용)
 *
 * 벅스(music.bugs.co.kr)는 CORS 헤더를 주지 않아 브라우저에서 바로 요청할 수 없으므로
 * 프록시가 대신 받아서 넘겨준다. 이 파일은 Node 전용 기능을 쓰지 않아서 어디서든 돌아간다.
 *   - Cloudflare Worker (proxy/worker.mjs)     ← GitHub Pages 배포 때 쓰는 프록시
 *   - vite 개발 서버 · 미리보기 (proxy/node.mjs)
 *   - Node 배포 서버 (server.mjs)
 * 허용 경로나 요청 헤더를 바꿀 때는 이 파일만 고치면 된다.
 *
 * 아무 주소나 대신 요청해 주는 "열린 프록시"가 되지 않도록 앱이 쓰는 경로만 허용한다.
 *   /search/integrated?q=검색어   → 통합검색 (q 외의 쿼리는 버림)
 *   /track/숫자                   → 곡 상세(가사)
 *   /player/lyrics/T/숫자         → 싱크 가사 (줄마다 시각. 구절 경계를 찾는 데 씀)
 */

export const TARGET = 'https://music.bugs.co.kr';
const TIMEOUT_MS = 10_000;
/** 검색 결과 · 가사는 자주 바뀌지 않으므로 브라우저와 CDN 이 잠시 재사용해도 됨 (벅스 요청 수 ↓) */
const CACHE_CONTROL = 'public, max-age=300, s-maxage=3600';

/**
 * 프록시 경로 뒤쪽("/search/integrated?q=..." 처럼 /bugs 를 뺀 부분)을 벅스 주소로 바꿈.
 * 허용하지 않는 경로면 null.
 */
export function toBugsUrl(pathAndQuery) {
  const url = new URL(pathAndQuery, 'http://local');
  if (url.pathname === '/search/integrated') {
    const q = url.searchParams.get('q')?.trim();
    if (!q || q.length > 100) return null;
    return `${TARGET}/search/integrated?q=${encodeURIComponent(q)}`;
  }
  if (/^\/track\/\d{1,12}$/.test(url.pathname)) return `${TARGET}${url.pathname}`;
  if (/^\/player\/lyrics\/T\/\d{1,12}$/.test(url.pathname)) return `${TARGET}${url.pathname}`;
  return null;
}

const text = (status, body) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/**
 * 벅스에 대신 요청해서 Response 로 돌려줌.
 * 허용하지 않는 경로 404, 시간 초과 504, 연결 실패 502. 벅스가 준 상태 코드(429 등)는 그대로 전달.
 */
export async function proxyBugs(pathAndQuery, method = 'GET') {
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const target = toBugsUrl(pathAndQuery);
  if (!target) return text(404, 'not found');

  const once = () =>
    fetch(target, {
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; easyLyrics)',
        'accept-language': 'ko-KR,ko;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  // 벅스 서버와의 보안 연결이 자주 순간적으로 실패함(Cloudflare 가 520~526 으로 돌려줌. 직접 접속해도 가끔 끊김).
  // 같은 요청을 조금 쉬었다가 몇 번 더 시도. 벅스가 요청을 막은 경우(403 · 429)는 다시 시도하지 않음
  const flaky = status => status >= 520 && status <= 526;
  const waits = [250, 600, 1200];
  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await once();
        if (!flaky(res.status) || attempt >= waits.length) break;
      } catch (e) {
        if (e?.name === 'TimeoutError' || attempt >= waits.length) throw e;
      }
      await new Promise(r => setTimeout(r, waits[attempt]));
    }
    const headers = new Headers({ 'content-type': res.headers.get('content-type') ?? 'text/html; charset=utf-8' });
    if (res.ok) headers.set('cache-control', CACHE_CONTROL);
    const retryAfter = res.headers.get('retry-after');
    if (retryAfter) headers.set('retry-after', retryAfter); // 429(요청 과다) 때 언제 다시 시도할지
    const body = method === 'HEAD' ? null : await res.arrayBuffer();
    return new Response(body, { status: res.status, headers });
  } catch (e) {
    return e?.name === 'TimeoutError' ? text(504, 'bugs timeout') : text(502, 'bugs unreachable');
  }
}
