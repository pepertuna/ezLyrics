import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  DEFAULTS,
  segment,
  type SegmentOptions,
} from "./lib/lyricsSegmenter";
import { AnalysisCard } from "./components/AnalysisCard";
import {
  fetchBugsLyrics,
  searchBugsTracks,
  type BugsTrack,
} from "./lib/bugsSearch";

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

// 화면 구성: 검색 → (곡 클릭) 가사 편집 카드 → (구절 분석) 분석 카드.
// SSM 히트맵은 아직 lyrics-analyzer.html 에만 있음.
export default function App() {
  const [searchFor, setSearchFor] = useState("");

  const [tracks, setTracks] = useState<BugsTrack[]>([]);
  const [searchStatus, setSearchStatus] = useState<
    "idle" | "loading" | "done" | "error"
  >("idle");
  const [activeId, setActiveId] = useState<string | null>(null);
  // 직접 입력 카드는 "가사 없는 곡"으로 미리 채워 두어 벅스에 요청하지 않게 함
  const [lyricsById, setLyricsById] = useState<Record<string, LyricsState>>({
    [MANUAL_TRACK.trackId]: { status: "done", lyrics: null },
  });
  const searchAbort = useRef<AbortController | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const requested = useRef(new Set<string>([MANUAL_TRACK.trackId]));

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    if (!searchFor.trim()) return;
    searchAbort.current?.abort();
    const ctrl = new AbortController();
    searchAbort.current = ctrl;
    setSearchStatus("loading");
    setActiveId(null);
    try {
      const found = await searchBugsTracks(searchFor, ctrl.signal);
      setTracks(found);
      setSearchStatus("done");
    } catch {
      if (ctrl.signal.aborted) return; // 새 검색이 시작됨
      setTracks([]);
      setSearchStatus("error");
    }
  }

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
    () => (analysis ? segment(analysis.text, options) : null),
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

  const hasResults = searchStatus === "done" && tracks.length > 0;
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
              placeholder="여기에 입력하세요"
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
          {searchStatus === "error" && (
            <p className="searchMsg">
              검색 결과를 가져오지 못했어요. 잠시 후 다시 시도해 주세요.
            </p>
          )}
          {searchStatus === "done" && tracks.length === 0 && (
            <p className="searchMsg">검색 결과가 없어요.</p>
          )}

          {hasResults && (
            <div className="searchResults">
              <div className="resultsBar">
                <span>검색 결과 {tracks.length}곡</span>
                <button
                  type="button"
                  className="editorBtn"
                  onClick={closeResults}
                >
                  닫기
                </button>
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
