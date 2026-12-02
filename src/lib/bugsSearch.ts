/**
 * bugsSearch.ts
 * 벅스 통합검색 페이지(https://music.bugs.co.kr/search/integrated?q=...)의
 * 곡 목록 표(<table class="list trackList ">)에서 타이틀 · 아티스트 · 앨범 제목을 뽑아 온다.
 *
 * 벅스는 CORS 헤더를 주지 않아 브라우저에서 직접 fetch 할 수 없으므로,
 * 웹에서는 프록시(/bugs → https://music.bugs.co.kr)를 거치고, Tauri 앱에서는 Rust 쪽에서 직접 요청한다.
 *
 * 사용법
 *  const tracks = await searchBugsTracks('아이유');
 *  // [{ trackId: '...', title: '...', artist: '...', album: '...' }, ...]
 *
 *  const lyrics = await fetchBugsLyrics(tracks[0].trackId);        // 한 곡 가사
 *  const withLyrics = await searchBugsTracksWithLyrics('아이유');  // 검색 + 곡마다 가사
 */

import { IN_TAURI } from './tauri';

export interface BugsTrack {
  /** 벅스 곡 id. 가사 조회(fetchBugsLyrics)에 사용 */
  trackId: string;
  title: string;
  artist: string;
  album: string;
}

export interface BugsTrackWithLyrics extends BugsTrack {
  /** 가사 원문. 가사가 등록되지 않았거나 가져오지 못한 곡은 null */
  lyrics: string | null;
}

/**
 * 벅스 프록시 주소. 기본은 같은 서버의 /bugs (npm run dev · preview · server.mjs 가 처리, proxy/bugs.mjs).
 * GitHub Pages 배포에서는 GitHub Actions 가 빌드할 때 VITE_BUGS_BASE 에 Cloudflare Worker 주소를 넣음
 * (.github/workflows/deploy.yml · proxy/wrangler.toml 참고).
 *   예) VITE_BUGS_BASE=https://easylyrics-bugs-proxy.<계정>.workers.dev/bugs npm run build
 */
const BUGS_BASE = String(import.meta.env.VITE_BUGS_BASE || '/bugs').replace(/\/+$/, '');


/**
 * 벅스 페이지 요청. 경로는 '/search/integrated?q=...' · '/track/123' 형태.
 *  - 웹: 프록시(BUGS_BASE)를 거침
 *  - Tauri 앱: 프록시 없이 Rust 쪽(tauri-plugin-http)에서 벅스에 직접 요청 (CORS 제약 없음).
 *    허용 주소는 src-tauri/capabilities/default.json 에서 제한. 웹 빌드에는 이 코드가 따로 떨어져 실리지 않음
 */
async function bugsFetch(pathAndQuery: string, signal?: AbortSignal): Promise<Response> {
  if (IN_TAURI) {
    const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
    return tauriFetch(`https://music.bugs.co.kr${pathAndQuery}`, {
      signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; easyLyrics)' },
    });
  }
  return fetch(`${BUGS_BASE}${pathAndQuery}`, { signal });
}

/** 벅스가 정상 응답(2xx)이 아닌 상태 코드를 돌려줌 */
export class BugsHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'BugsHttpError';
    this.status = status;
  }
}

/**
 * 벅스가 요청을 막았는지 (403 · 429).
 * 벅스는 브라우저가 아닌 프로그램의 검색 페이지 요청을 막는 경우가 있음 (곡 페이지는 열림)
 */
export const isBugsBlocked = (e: unknown): boolean =>
  e instanceof BugsHttpError && (e.status === 403 || e.status === 429);

/** 사람이 브라우저로 여는 벅스 검색 페이지 주소 */
export const bugsSearchPageUrl = (query: string): string =>
  `https://music.bugs.co.kr/search/integrated?q=${encodeURIComponent(query.trim())}`;

/**
 * 입력이 벅스 곡 주소면 곡 id 를, 아니면 null.
 *  예) https://music.bugs.co.kr/track/6176806?wl_ref=... → '6176806'  (m.bugs.co.kr · http · 주소만 붙여도 됨)
 */
export function parseBugsTrackRef(input: string): string | null {
  const m = input
    .trim()
    .match(/^(?:https?:\/\/)?(?:[a-z]+\.)?bugs\.co\.kr\/track\/(\d{1,12})(?:[/?#]|$)/i);
  return m ? m[1] : null;
}

const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** 검색 결과 HTML 문자열에서 곡 목록을 파싱 (네트워크 없이 단독 사용·테스트 가능) */
export function parseBugsTrackList(html: string): BugsTrack[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');

  // class 가 정확히 "list trackList" 인 표만 대상.
  // ("list trackList lyrics"(가사 검색), "list trackList episodeList" 등은 제외)
  const tables = Array.from(doc.querySelectorAll('table.list.trackList')).filter(
    t => t.classList.length === 2,
  );

  const tracks: BugsTrack[] = [];
  for (const table of tables) {
    for (const row of table.querySelectorAll('tbody > tr')) {
      const title = clean(row.querySelector('p.title a')?.textContent);
      if (!title) continue;
      tracks.push({
        trackId: row.getAttribute('trackid') ?? '',
        title,
        // 여러 아티스트가 참여한 곡은 첫 번째 링크가 대표 표기.
        // 아티스트 페이지가 없는 곡은 링크 대신 <span>Unknown</span> 으로 나옴
        artist: clean(row.querySelector('p.artist a, p.artist span')?.textContent),
        album: clean(row.querySelector('a.album')?.textContent),
      });
    }
  }
  return tracks;
}

/** 벅스에서 검색어로 곡을 찾아 타이틀 · 아티스트 · 앨범 목록을 반환 */
export async function searchBugsTracks(query: string, signal?: AbortSignal): Promise<BugsTrack[]> {
  const q = query.trim();
  if (!q) return [];

  const res = await bugsFetch(`/search/integrated?q=${encodeURIComponent(q)}`, signal);
  if (!res.ok) throw new BugsHttpError(`벅스 검색 요청 실패 (HTTP ${res.status})`, res.status);

  return parseBugsTrackList(await res.text());
}

function lyricsFromDoc(doc: Document): string | null {
  const raw = doc.querySelector('div.lyricsContainer xmp')?.textContent;
  if (!raw) return null;
  // 줄바꿈·빈 줄(구절 경계)은 유지하고 줄 끝 공백만 정리
  const lyrics = raw.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
  return lyrics || null;
}

/** 곡 상세 페이지(/track/{id}) HTML 문자열에서 가사를 파싱. 가사가 없으면 null */
export function parseBugsLyrics(html: string): string | null {
  return lyricsFromDoc(new DOMParser().parseFromString(html, 'text/html'));
}

/** 곡 상세 페이지 HTML 에서 곡 정보(제목 · 아티스트 · 앨범)와 가사를 함께 파싱 */
export function parseBugsTrackPage(html: string, trackId: string): BugsTrackWithLyrics {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // 곡 기본정보 표: <th scope="row">아티스트</th><td><a>…</a></td>
  const infoRow = (name: string) => {
    const th = Array.from(doc.querySelectorAll('th')).find(el => clean(el.textContent) === name);
    const td = th?.parentElement?.querySelector('td');
    return clean((td?.querySelector('a') ?? td)?.textContent);
  };
  const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute('content');
  return {
    trackId,
    title: clean(doc.querySelector('header.pgTitle h1')?.textContent) || clean(ogTitle) || `벅스 곡 ${trackId}`,
    artist: infoRow('아티스트'),
    album: infoRow('앨범'),
    lyrics: lyricsFromDoc(doc),
  };
}

async function fetchTrackPage(trackId: string, signal?: AbortSignal): Promise<string> {
  const path = `/track/${encodeURIComponent(trackId)}`;
  let res = await bugsFetch(path, signal);
  // 프록시와 벅스 사이 연결이 순간적으로 실패한 경우(5xx) 한 번 더 시도. 막힘(403·429)은 그대로 둠
  if (res.status >= 500) {
    await new Promise(r => setTimeout(r, 800));
    res = await bugsFetch(path, signal);
  }
  if (!res.ok) throw new BugsHttpError(`벅스 곡 페이지 요청 실패 (HTTP ${res.status})`, res.status);
  return res.text();
}

// ---------- 싱크 가사로 구절 경계(빈 줄) 찾기 ----------
// 벅스 곡 페이지의 가사에는 빈 줄(연 구분)이 없어서 벌스 · 브릿지처럼 반복되지 않는 구절을 나눌 단서가 없다.
// 벅스 싱크 가사(/player/lyrics/T/{id})에는 줄마다 노래에서 시작하는 시각이 있으므로,
// 줄 사이가 유난히 길게 비는 곳(간주 · 쉼)을 구절 경계로 보고 가사에 빈 줄을 넣는다.

/** 싱크 가사 한 줄: 노래에서 이 줄이 시작하는 시각(초)과 가사 */
export interface TimedLine {
  time: number;
  text: string;
}

/** 싱크 가사 응답({"lyrics":"16.06|첫 줄＃23.44|둘째 줄＃…"})을 줄 목록으로. 형식이 다르면 빈 배열 */
export function parseBugsTimedLyrics(data: unknown): TimedLine[] {
  const raw = (data as { lyrics?: unknown } | null)?.lyrics;
  if (typeof raw !== 'string') return [];
  const lines: TimedLine[] = [];
  for (const item of raw.split('＃')) {
    const bar = item.indexOf('|');
    if (bar < 0) continue;
    const time = Number(item.slice(0, bar));
    const text = item.slice(bar + 1).trim();
    if (Number.isFinite(time) && text) lines.push({ time, text });
  }
  return lines;
}

/**
 * 싱크 가사에서 구절이 바뀌는 곳: 이 인덱스의 줄 앞에서 노래가 유난히 오래 쉼.
 * 기준은 "보통 줄 간격(중앙값)의 2배 이상이면서 3초 이상 더 쉰 곳".
 * (느리게 부르는 줄 하나를 경계로 착각하지 않도록 두 조건을 함께 봄)
 * 줄이 너무 적거나 시각이 앞뒤로 뒤섞여 있으면 믿을 수 없으므로 빈 배열.
 */
export function stanzaBreaksFromTiming(lines: TimedLine[]): number[] {
  if (lines.length < 8) return [];
  const gaps = lines.slice(1).map((l, i) => l.time - lines[i].time);
  if (gaps.some(g => g < 0)) return [];
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (median <= 0) return [];
  return gaps.flatMap((g, i) => (g >= median * 2 && g - median >= 3 ? [i + 1] : []));
}

const lineKey = (s: string): string => s.normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

/**
 * 곡 페이지 가사에 싱크 가사의 구절 경계를 빈 줄로 넣는다.
 * 두 가사의 줄을 차례로 맞춰 보고(내용이 같은 줄끼리), 대부분 맞을 때만 적용한다.
 * 이미 빈 줄이 있는 가사, 경계를 못 찾은 경우, 줄이 잘 안 맞는 경우는 그대로 돌려줌.
 */
export function addStanzaBreaks(lyrics: string, timed: TimedLine[]): string {
  const breaks = new Set(stanzaBreaksFromTiming(timed));
  if (!breaks.size || /\n\s*\n/.test(lyrics)) return lyrics;

  const pageLines = lyrics.split('\n');
  const keys = timed.map(t => lineKey(t.text));
  const LOOKAHEAD = 3; // 한쪽에만 있는 줄이 몇 개 끼어 있어도 따라잡을 수 있게
  let next = 0, matched = 0, total = 0;
  const out: string[] = [];
  for (const line of pageLines) {
    const key = lineKey(line);
    if (!key) { out.push(line); continue; }
    total++;
    // 곡 페이지는 싱크 가사의 두 줄을 한 줄로 합쳐 둔 경우가 있어서, 이어진 두 줄과도 맞춰 봄
    let hit = -1, span = 1;
    for (let j = next; j < Math.min(keys.length, next + LOOKAHEAD + 1) && hit < 0; j++) {
      if (keys[j] === key) hit = j;
      else if (j + 1 < keys.length && keys[j] + keys[j + 1] === key) { hit = j; span = 2; }
    }
    if (hit >= 0) {
      matched++;
      // 맞춘 줄 앞(건너뛴 싱크 줄 포함)에 경계가 있었으면 빈 줄
      let breakHere = false;
      for (let j = next; j <= hit; j++) if (breaks.has(j)) breakHere = true;
      if (breakHere && out.length) out.push('');
      next = hit + span;
    }
    out.push(line);
  }
  return total && matched / total >= 0.8 ? out.join('\n') : lyrics;
}

/** 곡 id 로 싱크 가사를 가져온다. 없거나 실패하면 빈 배열 (가사 불러오기 자체는 막지 않음) */
async function fetchTimedLyrics(trackId: string, signal?: AbortSignal): Promise<TimedLine[]> {
  try {
    const res = await bugsFetch(`/player/lyrics/T/${encodeURIComponent(trackId)}`, signal);
    if (!res.ok) return [];
    return parseBugsTimedLyrics(await res.json());
  } catch {
    return [];
  }
}

/** 곡 id 로 가사를 가져온다. 가사가 등록되지 않은 곡은 null */
export async function fetchBugsLyrics(trackId: string, signal?: AbortSignal): Promise<string | null> {
  if (!trackId) return null;
  const [html, timed] = await Promise.all([fetchTrackPage(trackId, signal), fetchTimedLyrics(trackId, signal)]);
  const lyrics = parseBugsLyrics(html);
  return lyrics && addStanzaBreaks(lyrics, timed);
}

/** 곡 id 로 곡 정보와 가사를 함께 가져온다 (벅스 곡 주소를 붙여 넣었을 때) */
export async function fetchBugsTrack(trackId: string, signal?: AbortSignal): Promise<BugsTrackWithLyrics> {
  const [html, timed] = await Promise.all([fetchTrackPage(trackId, signal), fetchTimedLyrics(trackId, signal)]);
  const track = parseBugsTrackPage(html, trackId);
  return { ...track, lyrics: track.lyrics && addStanzaBreaks(track.lyrics, timed) };
}

/** 검색 결과의 곡마다 가사까지 함께 가져온다. 한 곡이 실패해도 나머지는 반환 (그 곡은 lyrics: null) */
export async function searchBugsTracksWithLyrics(
  query: string,
  signal?: AbortSignal,
): Promise<BugsTrackWithLyrics[]> {
  const tracks = await searchBugsTracks(query, signal);
  return Promise.all(
    tracks.map(async track => {
      try {
        return { ...track, lyrics: await fetchBugsLyrics(track.trackId, signal) };
      } catch (e) {
        if (signal?.aborted) throw e;
        return { ...track, lyrics: null };
      }
    }),
  );
}
