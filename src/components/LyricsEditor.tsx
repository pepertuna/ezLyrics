import { useEffect, useRef } from "react";
import type { BugsTrack } from "../lib/bugsSearch";
import type { SegmentOptions } from "../lib/lyricsSegmenter";
import { AnalysisOptions } from "./AnalysisOptions";

/** 곡별 가사 로딩 상태. lyrics 가 null 이면 벅스에 가사가 없는 곡 */
export type LyricsState =
  | { status: "loading" }
  | { status: "done"; lyrics: string | null }
  | { status: "error" };

interface Props {
  track: BugsTrack;
  /** 벅스 곡이 아니라 빈 카드에 직접 입력하는 경우 */
  manual?: boolean;
  /** 벅스에서 가져온 원본 가사 상태 */
  source: LyricsState | undefined;
  /** 사용자가 고친 내용. 아직 손대지 않았으면 undefined */
  draft: string | undefined;
  onChange: (text: string) => void;
  onReset: () => void;
  onRetry: () => void;
  /** 구절 분석 설정 */
  options: SegmentOptions;
  onOptionsChange: (options: SegmentOptions) => void;
  /** 지금 입력창에 있는 가사로 구절 분석 */
  onAnalyze: () => void;
  onClose: () => void;
}

export function LyricsEditor({
  track,
  manual = false,
  source,
  draft,
  onChange,
  onReset,
  onRetry,
  options,
  onOptionsChange,
  onAnalyze,
  onClose,
}: Props) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ready = source?.status === "done";
  const original = source?.status === "done" ? (source.lyrics ?? "") : "";
  const value = draft ?? original;
  const edited = draft !== undefined && draft !== original;
  const lineCount = value ? value.split("\n").length : 0;

  // 곡을 열거나 가사가 도착하면 바로 입력할 수 있게 포커스
  // (preventScroll: 슬라이드 애니메이션 중에 화면이 튀지 않도록)
  useEffect(() => {
    if (ready) textareaRef.current?.focus({ preventScroll: true });
  }, [ready, track.trackId]);

  return (
    <section className="editorCard" aria-label="가사 편집">
      <header className="editorHead">
        <div className="editorTitle">
          <h2>{track.title}</h2>
          {!manual && (
            <p className="trackMeta">
              {track.artist} · {track.album}
            </p>
          )}
        </div>
        <button type="button" className="editorBtn" onClick={onClose}>
          닫기
        </button>
      </header>

      {source?.status === "error" ? (
        <div className="editorState">
          <p>가사를 가져오지 못했어요.</p>
          <button type="button" className="editorBtn" onClick={onRetry}>
            다시 시도
          </button>
        </div>
      ) : !ready ? (
        <div className="editorState">
          <p>가사를 불러오는 중…</p>
        </div>
      ) : (
        <textarea
          ref={textareaRef}
          className="editorText"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
          aria-label={`${track.title} 가사`}
          placeholder={
            manual
              ? "여기에 가사를 입력하거나 붙여넣으세요."
              : "벅스에 등록된 가사가 없는 곡이에요. 직접 입력해 보세요."
          }
        />
      )}

      <AnalysisOptions options={options} onChange={onOptionsChange} />

      <footer className="editorFoot">
        <span>
          {ready ? `${lineCount}줄` : ""}
          {edited ? " · 수정됨" : ""}
        </span>
        <div className="editorActions">
          <button
            type="button"
            className="editorBtn"
            onClick={onReset}
            disabled={!edited}
          >
            {manual ? "모두 지우기" : "원본으로 되돌리기"}
          </button>
          <button
            type="button"
            className="editorBtn primary"
            onClick={onAnalyze}
            disabled={!ready || !value.trim()}
          >
            구절 분석
          </button>
        </div>
      </footer>
    </section>
  );
}
