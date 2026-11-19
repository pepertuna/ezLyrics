import { useEffect, useRef, useState } from "react";
import {
  mergeWithNext,
  retagSection,
  splitSection,
  toDedupedText,
  type SegmentResult,
} from "../lib/lyricsSegmenter";
import { SectionList } from "./SectionList";

interface Props {
  /** 분석한 곡 제목 */
  title: string;
  /** 자동 분석 결과. 사용자가 고친 내용(태그 변경 · 합치기 · 나누기)은 이 카드 안에서 그 위에 쌓음 */
  result: SegmentResult;
  /** 분석한 뒤 편집 카드의 가사가 바뀌었는지 */
  stale: boolean;
  onReanalyze: () => void;
  onClose: () => void;
}

/** 누르면 text 를 클립보드에 넣고 잠깐 결과를 알려 주는 버튼 */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [msg, setMsg] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setMsg("복사했어요");
    } catch {
      setMsg("복사가 막혀 있어요. 텍스트를 직접 선택해 주세요");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(""), 2500);
  }

  return (
    <div className="copyRow">
      <button
        type="button"
        className="editorBtn"
        onClick={copy}
        disabled={!text}
      >
        {label}
      </button>
      <span role="status">{msg}</span>
    </div>
  );
}

export function AnalysisCard({
  title,
  result: analyzed,
  stale,
  onReanalyze,
  onClose,
}: Props) {
  const [dedupeLabels, setDedupeLabels] = useState(true);
  const [dedupeMarks, setDedupeMarks] = useState(false);

  // 사용자가 고친 결과를 단계별로 쌓아 둠 (맨 끝이 지금 화면, 하나씩 되돌릴 수 있음).
  // 다시 분석하거나 설정을 바꿔 자동 결과가 달라지면 구절 자체가 바뀌므로 전부 버림
  const [edit, setEdit] = useState<{ base: SegmentResult; steps: SegmentResult[] }>({
    base: analyzed,
    steps: [],
  });
  if (edit.base !== analyzed) setEdit({ base: analyzed, steps: [] });
  const steps = edit.base === analyzed ? edit.steps : [];
  const result = steps[steps.length - 1] ?? analyzed;
  const edited = steps.length > 0;

  // 바뀐 게 없으면(같은 결과가 돌아오면) 단계로 쌓지 않음
  const update = (next: SegmentResult) => {
    if (next !== result) setEdit({ base: analyzed, steps: [...steps, next] });
  };
  const undo = () => setEdit({ base: analyzed, steps: steps.slice(0, -1) });
  const reset = () => setEdit({ base: analyzed, steps: [] });

  // Ctrl+Z (맥은 ⌘Z) 로 한 단계 되돌리기.
  // 입력창에서 누른 것은 글자 되돌리기이므로 건드리지 않고, 카드가 닫혀 있을 때도 무시
  const cardRef = useRef<HTMLElement>(null);
  const undoRef = useRef(undo);
  undoRef.current = undo;
  useEffect(() => {
    if (!edited) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable]")) return;
      if (!cardRef.current || cardRef.current.closest("[inert]")) return;
      e.preventDefault();
      undoRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edited]);

  const hasSections = result.sections.length > 0;
  const deduped = hasSections
    ? toDedupedText(result, { labels: dedupeLabels, markRepeats: dedupeMarks })
    : "";

  return (
    <section className="analysisCard" aria-label="구절 분석 결과" ref={cardRef}>
      <header className="analysisHead">
        <div className="editorTitle">
          <h2>구절 분석</h2>
          <p className="trackMeta">
            {title} · {result.lines.length}줄 · {result.sections.length}구절
          </p>
        </div>
        <button type="button" className="editorBtn" onClick={onClose}>
          닫기
        </button>
      </header>

      <div className="analysisBody">
        {stale && (
          <div className="staleNote">
            <span>분석한 뒤 편집 중인 가사가 바뀌었어요.</span>
            <button type="button" className="editorBtn" onClick={onReanalyze}>
              다시 분석
            </button>
          </div>
        )}

        {/* 제목을 누르면 접었다 펼 수 있음 (기본은 펼침) */}
        <details className="foldSection" open>
          <summary>구절 구조</summary>
          <div className="tagHint">
            <span>
              태그를 눌러 바꾸고, "위와 합치기"로 두 구절을 합치고, 줄에 커서를
              올려 그 줄부터 새 구절로 나눌 수 있어요.
            </span>
            <span className="tagHintActions">
              <button
                type="button"
                className="editorBtn"
                onClick={undo}
                disabled={!edited}
                title="Ctrl+Z"
              >
                되돌리기{edited ? ` (${steps.length})` : ""}
              </button>
              <button
                type="button"
                className="editorBtn"
                onClick={reset}
                disabled={!edited}
              >
                처음으로
              </button>
            </span>
          </div>
          <SectionList
            sections={result.sections}
            onChangeType={(index, type) =>
              update(retagSection(result, index, type))
            }
            onMergeUp={(index) => update(mergeWithNext(result, index - 1))}
            onSplit={(index, at) => update(splitSection(result, index, at))}
          />
        </details>

        <h3>정리된 가사 · 중복 제거</h3>
        <div className="checkRow">
          <label>
            <input
              type="checkbox"
              checked={dedupeLabels}
              onChange={(e) => setDedupeLabels(e.target.checked)}
            />{" "}
            라벨 포함
          </label>
          <label>
            <input
              type="checkbox"
              checked={dedupeMarks}
              onChange={(e) => setDedupeMarks(e.target.checked)}
            />{" "}
            반복 위치 표시
          </label>
        </div>
        <pre>{deduped || "—"}</pre>
        <CopyButton text={deduped} label="정리본 복사" />
      </div>
    </section>
  );
}
