import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  DEFAULTS,
  segment,
  type SegmentOptions,
} from "./lib/lyricsSegmenter";
import { AnalysisCard } from "./components/AnalysisCard";
import {
  bugsSearchPageUrl,
  fetchBugsLyrics,
  fetchBugsTrack,
  isBugsBlocked,
  parseBugsTrackRef,
  searchBugsTracks,
  type BugsTrack,
} from "./lib/bugsSearch";
import { openExternal } from "./lib/openExternal";
import {
  IN_TAURI,
  onBugsTrackPicked,
  openBugsSearchWindow,
} from "./lib/tauri";

import { LyricsEditor, type LyricsState } from "./components/LyricsEditor";

/** 커서를 이만큼 올려 두어야 가사를 요청 (목록을 훑고 지나갈 때 요청이 쏟아지지 않게) */
const HOVER_DELAY_MS = 200;

/** "가사 직접 입력하기"로 여는 빈 편집 카드. 벅스 곡이 아니므로 가사를 요청하지 않음 */
const MANUAL_TRACK: BugsTrack = {
  trackId: "manual",
  title: "가사 직접 입력",
  artist: "",
  album: "",
};

/** "구절 분석"을 누른 시점의 가사. 결과는 이 가사와 현재 분석 설정으로 계산 */
interface Analysis {
  trackId: string;
  title: string;
  text: string;
}

/**
 * 북마크바에 끌어다 놓는 "easyLyrics로 보내기" 버튼.
 * 벅스 곡 페이지(…/track/123)에서 누르면 이 앱을 ?track=123 으로 열어 가사를 바로 불러옴.
 * (벅스 검색은 사람이 브라우저에서 직접 하고, 곡 페이지만 앱이 읽음)
 * React 는 javascript: 주소를 href 로 넣지 못하게 막으므로 화면에 붙은 뒤 직접 넣음
 */
function SendToAppBookmarklet() {
  const ref = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const app = window.location.origin + window.location.pathname;
    const code =
      "(()=>{var m=location.href.match(/bugs\\.co\\.kr\\/track\\/(\\d+)/);" +
      "if(!m){alert('벅스 곡 페이지에서 눌러 주세요.');return}" +
      `window.open(${JSON.stringify(app)}+'?track='+m[1],'easyLyrics')})()`;
    ref.current?.setAttribute("href", `javascript:${encodeURIComponent(code)}`);
  }, []);
  return (
    <a
      ref={ref}
      className="bookmarklet"
      onClick={(e) => {
        e.preventDefault();
        alert("이 버튼을 북마크바로 끌어다 놓은 뒤, 벅스 곡 페이지에서 눌러 주세요.");
      }}
    >
      easyLyrics로 보내기
    </a>
  );
}

// 화면 구성: 검색 → (곡 클릭) 가사 편집 카드 → (구절 분석) 분석 카드.
// SSM 히트맵은 아직 lyrics-analyzer.html 에만 있음.
export default function App() {
  const [searchFor, setSearchFor] = useState("");

  const [tracks, setTracks] = useState<BugsTrack[]>([]);
  // picking: (데스크톱 앱) 벅스 검색이 막혀 앱 안의 벅스 창을 열어 둔 상태. 사용자가 거기서 곡을 고르길 기다림
  const [searchStatus, setSearchStatus] = useState<
    "idle" | "loading" | "done" | "error" | "picking"
  >("idle");
  const [activeId, setActiveId] = useState<string | null>(null);
  // 직접 입력 카드는 "가사 없는 곡"으로 미리 채워 두어 벅스에 요청하지 않게 함
  const [lyricsById, setLyricsById] = useState<Record<string, LyricsState>>({
    [MANUAL_TRACK.trackId]: { status: "done", lyrics: null },
  });
  const searchAbort = useRef<AbortController | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const requested = useRef(new Set<string>([MANUAL_TRACK.trackId]));

  /**
   * 검색 실패 이유: 벅스가 검색을 막음 · (데스크톱 앱) 벅스 창을 못 엶 · 붙여 넣은 곡 주소를 못 읽음 · 그 밖의 오류
   */
  const [searchError, setSearchError] = useState<
    "blocked" | "window" | "track" | "other"
  >("other");
  /** 실패했을 때의 실제 오류 메시지 (다른 PC 에서 문제가 생겼을 때 원인을 알 수 있게 화면에 작게 보여 줌) */
  const [errorDetail, setErrorDetail] = useState("");
  /** 벅스가 요청을 막았는지(403·429), 아니면 연결 실패 등 다른 이유인지 (안내 문구만 다름) */
  const [isBlockedStatus, setIsBlockedStatus] = useState(false);

  function fail(kind: typeof searchError, err: unknown) {
    setSearchError(kind);
    setIsBlockedStatus(isBugsBlocked(err));
    setErrorDetail(err instanceof Error ? err.message : String(err ?? ""));
    setSearchStatus("error");
  }
  /** 마지막으로 검색한 말 ("벅스에서 검색하기" 링크용. 검색창은 그 뒤에 고쳐졌을 수 있음) */
  const [lastQuery, setLastQuery] = useState("");

  /** (데스크톱 앱) 이번 실행 중 벅스가 검색을 막은 적이 있으면, 다음 검색부터는 바로 벅스 창을 엶 */
  const bugsBlocked = useRef(false);

  function startRequest() {
    searchAbort.current?.abort();
    const ctrl = new AbortController();
    searchAbort.current = ctrl;
    setSearchStatus("loading");
    setActiveId(null);
    return ctrl;
  }

  /**
   * 곡 id 로 곡 페이지를 읽어 목록 맨 위에 넣고 편집 카드를 엶.
   * 벅스 곡 주소를 붙여 넣었을 때 · 앱의 벅스 창에서 곡을 골랐을 때.
   * 이전에 고른 곡들은 목록에 남겨 두어 오가며 편집할 수 있음
   */
  async function showTrackById(trackId: string) {
    const ctrl = startRequest();
    try {
      const { lyrics, ...track } = await fetchBugsTrack(trackId, ctrl.signal);
      requested.current.add(trackId);
      setLyricsById((m) => ({ ...m, [trackId]: { status: "done", lyrics } }));
      setTracks((list) => [track, ...list.filter((t) => t.trackId !== trackId)]);
      setSearchStatus("done");
      openEditor(track);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      fail("track", err);
    }
  }

  /** (데스크톱 앱) 벅스 검색 페이지를 앱 안의 창으로 열고, 사용자가 곡을 고르길 기다림 */
  function openBugsPicker(q: string) {
    searchAbort.current?.abort();
    setSearchStatus("picking");
    // 창을 못 열면 기본 브라우저로 여는 방법을 안내
    openBugsSearchWindow(q).catch((err) => fail("window", err));
  }

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = searchFor.trim();
    if (!q) return;
    setLastQuery(q);
    // 벅스 곡 주소를 붙여 넣었으면 검색 대신 그 곡 페이지를 바로 읽어 편집 카드를 엶
    const trackId = parseBugsTrackRef(q);
    if (trackId) return showTrackById(trackId);
    if (IN_TAURI && bugsBlocked.current) return openBugsPicker(q);

    const ctrl = startRequest();
    try {
      const found = await searchBugsTracks(q, ctrl.signal);
      // (데스크톱 앱) 결과가 비었으면 벅스가 검색 대신 안내 페이지를 줬을 수도 있으니 벅스 창으로 직접 확인
      if (IN_TAURI && found.length === 0) return openBugsPicker(q);
      setTracks(found);
      setSearchStatus("done");
    } catch (err) {
      if (ctrl.signal.aborted) return; // 새 검색이 시작됨
      if (IN_TAURI) {
        // 막힘(403·429)이든 네트워크·인증서 문제든 자동 검색이 안 되면, 사람이 직접 보고 고르는 벅스 창으로.
        // 이번 실행 동안은 자동 검색을 다시 시도하지 않음
        bugsBlocked.current = true;
        return openBugsPicker(q);
      }
      setTracks([]);
      // 막힘(403·429)이든 연결 실패(52x)든, 곡 페이지는 대개 열리므로 벅스에서 직접 찾아 넘기는 방법을 안내
      fail("blocked", err);
    }
  }

  // (데스크톱 앱) 벅스 창에서 곡을 고르면 그 곡을 불러옴. 최신 showTrackById 를 쓰도록 ref 로 연결
  const showTrackRef = useRef(showTrackById);
  showTrackRef.current = showTrackById;
  useEffect(() => {
    if (!IN_TAURI) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void onBugsTrackPicked((id) => void showTrackRef.current(id)).then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 주소에 곡 id 가 붙어 열리면(…/?track=123, 벅스 곡 페이지의 "easyLyrics로 보내기" 북마크) 그 곡을 바로 불러옴.
  // 벅스가 프로그램의 검색 요청을 막아도 곡 페이지는 열리므로, 사람이 벅스에서 찾은 곡을 이렇게 넘겨받음
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ref = params.get("track");
    const trackId = ref && (/^\d{1,12}$/.test(ref) ? ref : parseBugsTrackRef(ref));
    if (!trackId) return;
    params.delete("track");
    const rest = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash);
    void showTrackRef.current(trackId);
  }, []);

  // 검색 결과 상자를 닫고 처음 화면으로 (진행 중인 검색도 취소)
  function closeResults() {
    searchAbort.current?.abort();
    window.clearTimeout(hoverTimer.current);
    setTracks([]);
    setActiveId(null);
    setSearchStatus("idle");
  }

  // 한 번 가져온 가사는 lyricsById 에 남겨 두고 다시 요청하지 않음
  async function loadLyrics(trackId: string) {
    if (requested.current.has(trackId)) return;
    requested.current.add(trackId);
    setLyricsById((m) => ({ ...m, [trackId]: { status: "loading" } }));
    try {
      const lyrics = await fetchBugsLyrics(trackId);
      setLyricsById((m) => ({ ...m, [trackId]: { status: "done", lyrics } }));
    } catch {
      requested.current.delete(trackId); // 다음에 다시 올리면 재시도
      setLyricsById((m) => ({ ...m, [trackId]: { status: "error" } }));
    }
  }

  function previewTrack(trackId: string, delay: number) {
    window.clearTimeout(hoverTimer.current);
    if (editorOpen) return; // 편집 중에는 미리보기가 닫혀 있으므로 가사도 요청하지 않음
    hoverTimer.current = window.setTimeout(() => {
      setActiveId(trackId);
      loadLyrics(trackId);
    }, delay);
  }

  // ---------- 가사 편집 카드 ----------
  // editing 은 닫는 애니메이션 동안에도 내용이 보이도록 닫힌 뒤에도 남겨 둠
  const [editing, setEditing] = useState<BugsTrack | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  /** 곡별로 고친 가사. 다른 곡을 열었다 돌아와도 유지 */
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  function openEditor(track: BugsTrack) {
    window.clearTimeout(hoverTimer.current);
    // 다른 곡을 고르면 이전 곡의 분석 카드는 닫고 편집 카드를 다시 넓게 보여 줌
    if (track.trackId !== editing?.trackId) setAnalysisOpen(false);
    setEditing(track);
    setEditorOpen(true);
    loadLyrics(track.trackId);
  }

  function resetDraft(trackId: string) {
    setDrafts(({ [trackId]: _removed, ...rest }) => rest);
  }

  // 편집 카드에 지금 보이는 가사 (고친 내용이 있으면 그것, 없으면 벅스 원본)
  const editingSource = editing ? lyricsById[editing.trackId] : undefined;
  const editorText = editing
    ? (drafts[editing.trackId] ??
      (editingSource?.status === "done" ? (editingSource.lyrics ?? "") : ""))
    : "";

  // ---------- 구절 분석 카드 ----------
  // analysis 도 닫는 애니메이션 동안 내용이 보이도록 닫힌 뒤에도 남겨 둠
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [analysisOpen, setAnalysisOpen] = useState(false);

  /** 분석 설정 (유사도 기준 · 최소 반복 줄 수 · 허용 불일치 줄) */
  const [options, setOptions] = useState<SegmentOptions>(DEFAULTS);
  // 분석 카드가 열려 있을 때 설정을 바꾸면 결과도 바로 다시 계산됨
  const analysisResult = useMemo(
    // 벅스에서 불러온 곡이면 제목을 넘겨 후렴 고르기의 단서로 씀 (직접 입력한 가사는 제목이 없음)
    () =>
      analysis
        ? segment(analysis.text, options, analysis.trackId === MANUAL_TRACK.trackId ? undefined : analysis.title)
        : null,
    [analysis, options],
  );

  function analyze() {
    if (!editing) return;
    setAnalysis({
      trackId: editing.trackId,
      title: editing.title,
      text: editorText,
    });
    setAnalysisOpen(true);
  }

  // 분석한 뒤 가사를 고쳤거나 다른 곡을 열었으면 "다시 분석" 안내를 띄움
  const analysisStale =
    !!analysis &&
    !!editing &&
    (analysis.trackId !== editing.trackId || analysis.text !== editorText);

  // 분석 카드는 편집 카드에 딸린 것이므로 편집 카드를 닫으면 함께 닫음
  function closeEditor() {
    setEditorOpen(false);
    setAnalysisOpen(false);
  }

  // Esc: 가장 나중에 열린 카드부터 닫음
  useEffect(() => {
    if (!editorOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (analysisOpen) setAnalysisOpen(false);
      else setEditorOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editorOpen, analysisOpen]);

  // 벅스 창에서 고르는 중에도 앞서 고른 곡 목록은 계속 보여 줌
  const hasResults =
    (searchStatus === "done" || searchStatus === "picking") &&
    tracks.length > 0;
  // 검색 중이거나 결과 상자가 떠 있으면 숨김. 결과 없음·오류일 때는 닫을 상자가 없으므로 그대로 보여 줌
  const showManualButton = searchStatus !== "loading" && !hasResults;

  const activeTrack = tracks.find((t) => t.trackId === activeId);
  const activeLyrics = activeId ? lyricsById[activeId] : undefined;

  return (
    <>
      <div
        className={
          "appLayout" +
          (editorOpen ? " editorOpen" : "") +
          (analysisOpen ? " analysisOpen" : "")
        }
      >
        <div className="searchPane">
          <form
            onSubmit={handleSearch}
            style={{
              display: "flex",
              flexDirection: "row",
              justifyContent: "center",
              gap: "10px",
              marginTop: "40px",
            }}
          >
            <input
              type="text"
              value={searchFor}
              onChange={(e) => setSearchFor(e.target.value)}
              placeholder="곡 제목 · 가수 또는 벅스 곡 주소"
              aria-label="검색어"
              style={{ padding: "8px", fontSize: "16px" }}
            />
            <button
              type="submit"
              disabled={searchStatus === "loading"}
              style={{
                padding: "7px",
                cursor: "pointer",
              }}
            >
              검색
            </button>
          </form>

          {/* 검색 결과 상자가 열리기 전(또는 닫은 뒤)에만 보이는 직접 입력 버튼 */}
          {showManualButton && (
            <div className="manualEntry">
              <button
                type="button"
                className="textBtn"
                onClick={() => openEditor(MANUAL_TRACK)}
              >
                가사 직접 입력하기
              </button>
            </div>
          )}

          {searchStatus === "loading" && <p className="searchMsg">검색 중…</p>}
          {searchStatus === "picking" && (
            <div className="searchMsg blockedHelp">
              <p>벅스 창에서 곡을 누르면 가사를 바로 불러와요.</p>
              <button
                type="button"
                className="textBtn inlineBtn"
                onClick={() => openBugsPicker(lastQuery)}
              >
                벅스 창 다시 열기
              </button>
            </div>
          )}
          {searchStatus === "error" &&
            (searchError === "blocked" || searchError === "window") && (
            // 벅스는 프로그램의 검색 페이지 요청을 막을 때가 있지만 곡 페이지는 열림 → 브라우저에서 찾아 주소를 붙여 넣게 안내.
            // 데스크톱 앱에서 벅스 창을 못 열었을 때도 같은 방법으로 안내
            <div className="searchMsg blockedHelp">
              <p>
                {searchError === "window"
                  ? "앱 안에서 벅스 창을 열지 못했어요."
                  : isBlockedStatus
                    ? "벅스가 지금 이 앱의 검색 요청을 받아 주지 않아요."
                    : "벅스 검색 결과를 지금 가져오지 못했어요."}
              </p>
              <ol>
                <li>
                  <button
                    type="button"
                    className="textBtn inlineBtn"
                    onClick={() => void openExternal(bugsSearchPageUrl(lastQuery))}
                  >
                    벅스에서 “{lastQuery}” 검색하기
                  </button>
                  를 눌러 브라우저에서 곡을 찾고
                </li>
                <li>
                  곡 페이지 주소(music.bugs.co.kr/track/…)를 복사해 위
                  검색창에 붙여 넣은 뒤 검색하면 가사를 바로 불러와요.
                </li>
              </ol>
              {!IN_TAURI && (
                <p className="bookmarkletHelp">
                  더 간단하게: <SendToAppBookmarklet /> 버튼을 북마크바로 끌어다 놓고,
                  벅스 곡 페이지에서 그 북마크를 누르면 이 화면에서 가사가 바로 열려요.
                </p>
              )}
            </div>
          )}
          {searchStatus === "error" && searchError === "track" && (
            <p className="searchMsg">
              벅스 곡 페이지를 불러오지 못했어요. 주소를 확인하거나 잠시 후 다시
              시도해 주세요.
            </p>
          )}
          {searchStatus === "error" && searchError === "other" && (
            <p className="searchMsg">
              검색 결과를 가져오지 못했어요. 잠시 후 다시 시도해 주세요.
            </p>
          )}
          {searchStatus === "error" && errorDetail && (
            <p className="errorDetail">오류 내용: {errorDetail}</p>
          )}
          {searchStatus === "done" && tracks.length === 0 && (
            <p className="searchMsg">검색 결과가 없어요.</p>
          )}
          {/* 데스크톱 앱: 자동 검색 결과가 마음에 들지 않거나 실패했을 때 언제든 벅스 창에서 직접 찾을 수 있게 */}
          {IN_TAURI &&
            lastQuery &&
            (searchStatus === "error" ||
              (searchStatus === "done" && tracks.length === 0)) && (
              <div className="manualEntry">
                <button
                  type="button"
                  className="textBtn"
                  onClick={() => openBugsPicker(lastQuery)}
                >
                  벅스 창에서 직접 찾기
                </button>
              </div>
            )}

          {hasResults && (
            <div className="searchResults">
              <div className="resultsBar">
                <span>검색 결과 {tracks.length}곡</span>
                <span className="resultsBarActions">
                  {IN_TAURI && lastQuery && searchStatus !== "picking" && (
                    <button
                      type="button"
                      className="editorBtn"
                      onClick={() => openBugsPicker(lastQuery)}
                    >
                      벅스 창에서 찾기
                    </button>
                  )}
                  <button
                    type="button"
                    className="editorBtn"
                    onClick={closeResults}
                  >
                    닫기
                  </button>
                </span>
              </div>
              <ul className="trackList">
                {tracks.map((t) => (
                  <li key={t.trackId}>
                    <button
                      type="button"
                      className={
                        "trackItem" +
                        (t.trackId === activeId ? " active" : "") +
                        (editorOpen && t.trackId === editing?.trackId
                          ? " editing"
                          : "")
                      }
                      onClick={() => openEditor(t)}
                      onMouseEnter={() =>
                        previewTrack(t.trackId, HOVER_DELAY_MS)
                      }
                      onMouseLeave={() =>
                        window.clearTimeout(hoverTimer.current)
                      }
                      onFocus={() => previewTrack(t.trackId, 0)}
                    >
                      <span className="trackTitle">{t.title}</span>
                      <span className="trackMeta">
                        {t.artist} · {t.album}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>

              {/* 편집 카드가 열려 있는 동안에는 미리보기를 닫음 */}
              {!editorOpen && (
                <aside className="lyricsPreview" aria-live="polite">
                  {!activeTrack ? (
                    <p className="previewMsg">
                      곡 위에 커서를 올리면 가사를 미리 볼 수 있고, 누르면
                      편집할 수 있어요.
                    </p>
                  ) : (
                    <>
                      <h2>{activeTrack.title}</h2>
                      <p className="trackMeta">{activeTrack.artist}</p>
                      {(!activeLyrics || activeLyrics.status === "loading") && (
                        <p className="previewMsg">가사를 불러오는 중…</p>
                      )}
                      {activeLyrics?.status === "error" && (
                        <p className="previewMsg">가사를 가져오지 못했어요.</p>
                      )}
                      {activeLyrics?.status === "done" &&
                        (activeLyrics.lyrics ? (
                          <div className="previewLyrics">
                            {activeLyrics.lyrics}
                          </div>
                        ) : (
                          <p className="previewMsg">
                            벅스에 등록된 가사가 없는 곡이에요.
                          </p>
                        ))}
                    </>
                  )}
                </aside>
              )}
            </div>
          )}
        </div>
        {/* 곡을 누르면 오른쪽에서 화면 절반 너비로 열리면서 검색 화면을 왼쪽으로 밀어냄 */}
        <div className="editorPane" inert={!editorOpen}>
          {editing && (
            <LyricsEditor
              track={editing}
              manual={editing.trackId === MANUAL_TRACK.trackId}
              source={editingSource}
              draft={drafts[editing.trackId]}
              onChange={(v) =>
                setDrafts((m) => ({ ...m, [editing.trackId]: v }))
              }
              onReset={() => resetDraft(editing.trackId)}
              onRetry={() => loadLyrics(editing.trackId)}
              options={options}
              onOptionsChange={setOptions}
              onAnalyze={analyze}
              onClose={closeEditor}
            />
          )}
        </div>
        {/* 구절 분석을 누르면 오른쪽 절반에 열리고, 검색 화면과 편집 카드는 왼쪽 절반을 나눠 씀 */}
        <div className="analysisPane" inert={!analysisOpen}>
          {analysis && analysisResult && (
            <AnalysisCard
              title={analysis.title}
              result={analysisResult}
              stale={analysisStale}
              onReanalyze={analyze}
              onClose={() => setAnalysisOpen(false)}
            />
          )}
        </div>
      </div>
    </>
  );
}
