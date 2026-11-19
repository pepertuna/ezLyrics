/**
 * bugsSearch.ts
 * 벅스 통합검색 페이지(https://music.bugs.co.kr/search/integrated?q=...)의
 * 곡 목록 표(<table class="list trackList ">)에서 타이틀 · 아티스트 · 앨범 제목을 뽑아 온다.
 *
 * 벅스는 CORS 헤더를 주지 않아 브라우저에서 직접 fetch 할 수 없으므로,
 * vite.config.ts 의 dev 프록시(/bugs → https://music.bugs.co.kr)를 거친다.
 *
 * 사용법
 *  const tracks = await searchBugsTracks('아이유');
 *  // [{ trackId: '...', title: '...', artist: '...', album: '...' }, ...]
 *
 *  const lyrics = await fetchBugsLyrics(tracks[0].trackId);        // 한 곡 가사
 *  const withLyrics = await searchBugsTracksWithLyrics('아이유');  // 검색 + 곡마다 가사
 */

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

  const res = await fetch(`${BUGS_BASE}/search/integrated?q=${encodeURIComponent(q)}`, { signal });
  if (!res.ok) throw new Error(`벅스 검색 요청 실패 (HTTP ${res.status})`);

  return parseBugsTrackList(await res.text());
}

/** 곡 상세 페이지(/track/{id}) HTML 문자열에서 가사를 파싱. 가사가 없으면 null */
export function parseBugsLyrics(html: string): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const raw = doc.querySelector('div.lyricsContainer xmp')?.textContent;
  if (!raw) return null;
  // 줄바꿈·빈 줄(구절 경계)은 유지하고 줄 끝 공백만 정리
  const lyrics = raw.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
  return lyrics || null;
}

/** 곡 id 로 가사를 가져온다. 가사가 등록되지 않은 곡은 null */
export async function fetchBugsLyrics(trackId: string, signal?: AbortSignal): Promise<string | null> {
  if (!trackId) return null;

  const res = await fetch(`${BUGS_BASE}/track/${encodeURIComponent(trackId)}`, { signal });
  if (!res.ok) throw new Error(`벅스 가사 요청 실패 (HTTP ${res.status})`);

  return parseBugsLyrics(await res.text());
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
