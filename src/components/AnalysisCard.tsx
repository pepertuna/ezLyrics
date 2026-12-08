import { useEffect, useMemo, useRef, useState } from "react";
import {
  mergeWithNext,
  reorganize,
  repeatsWithOtherType,
  retagSection,
  splitSection,
  toDedupedText,
  toKoreanTags,
  TYPE_NAMES,
  type ReorganizeSummary,
  type SectionType,
  type SegmentResult,
} from "../lib/lyricsSegmenter";
import { SectionList } from "./SectionList";
import { buildProBundle, safeFileName } from "../lib/proPresenter";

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

/**
 * 클립보드에 글자를 넣음. navigator.clipboard 는 https(보안 연결)에서만 있으므로,
 * http 로 열린 경우(인증서 발급 전의 사용자 도메인 등)에는 숨긴 textarea 를 골라 execCommand('copy') 로 대신함
 */
async function writeClipboard(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy failed");
  } finally {
    ta.remove();
  }
}

/** 재정렬 결과 안내 문구. 예) "구절 2곳을 나눴어요. 태그 1곳을 맞췄어요." */
function reorganizeMessage(s: ReorganizeSummary): string {
  const parts = [
    s.split ? `구절 ${s.split}곳을 나눴어요.` : "",
    s.merged ? `구절 ${s.merged}곳을 합쳤어요.` : "",
    s.linked ? `가사가 같은 구절 ${s.linked}곳을 같은 구절로 묶었어요.` : "",
    s.retyped ? `태그 ${s.retyped}곳을 맞췄어요.` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : "같은 가사를 반복 구절로 다시 정리했어요.";
}

/** 누르면 text 를 클립보드에 넣고 잠깐 결과를 알려 주는 버튼 */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [msg, setMsg] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await writeClipboard(text);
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

/** 구절 분석 결과를 ProPresenter 7 파일(.proBundle)로 내려받는 줄 */
function ProPresenterExport({ title, result }: { title: string; result: SegmentResult }) {
  const [linesPerSlide, setLinesPerSlide] = useState(2);
  const [msg, setMsg] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function download() {
    try {
      const bytes = buildProBundle(result, title, { linesPerSlide });
      const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeFileName(title)}.proBundle`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setMsg("내려받았어요");
    } catch {
      setMsg("파일을 만들지 못했어요");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(""), 2500);
  }

  return (
    <>
      <h3>ProPresenter로 내보내기</h3>
      <div className="checkRow">
        <label>
          슬라이드 한 장에{" "}
          <select
            value={linesPerSlide}
            onChange={(e) => setLinesPerSlide(Number(e.target.value))}
          >
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n}줄
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="copyRow">
        <button
          type="button"
          className="editorBtn"
          onClick={download}
          disabled={!result.sections.length}
        >
          .proBundle 내려받기
        </button>
        <span role="status">{msg}</span>
      </div>
      <p className="copyNote">
        "정리된 가사 · 중복 제거"와 같은 내용으로, 반복되는 구절은 한 번만 그룹(구절 1 · 코러스 …)으로 넣어요. 글꼴은
        Pretendard Light 100pt, 흰 글자에 검정 외곽선이에요. ProPresenter에서 파일 → 가져오기로 열어
        주세요.
      </p>
    </>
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

  // 태그를 바꾼 구절(시작 줄). 가사가 같은 다른 구절은 그대로 두고, 함께 바꿀지 그 구절 아래에서 물어봄
  const [retagged, setRetagged] = useState<number | null>(null);
  // 마지막으로 합치거나 나눈 자리(줄). 재정렬할 때 그 모양을 같은 가사의 다른 곳에도 따르게 함
  const [shapedAt, setShapedAt] = useState<number | null>(null);
  // 재정렬 결과 안내
  const [reorgMsg, setReorgMsg] = useState("");

  // 바뀐 게 없으면(같은 결과가 돌아오면) 단계로 쌓지 않음
  const update = (next: SegmentResult) => {
    setRetagged(null);
    setReorgMsg("");
    if (next !== result) setEdit({ base: analyzed, steps: [...steps, next] });
  };
  const undo = () => {
    setRetagged(null);
    setShapedAt(null);
    setReorgMsg("");
    setEdit({ base: analyzed, steps: steps.slice(0, -1) });
  };
  const reset = () => {
    setRetagged(null);
    setShapedAt(null);
    setReorgMsg("");
    setEdit({ base: analyzed, steps: [] });
  };

  // 합치기 · 나누기: 고친 자리를 기억해 두고 반영
  const mergeUp = (index: number) => {
    const next = mergeWithNext(result, index - 1);
    update(next);
    if (next !== result) setShapedAt(result.sections[index - 1].start);
  };
  const split = (index: number, at: number) => {
    const next = splitSection(result, index, at);
    update(next);
    if (next !== result) setShapedAt(result.sections[index].start);
  };

  // 재정렬: 가사가 똑같은 구절을 같은 구절(같은 태그 · 번호)로 묶고, 합치거나 나눈 모양을 다른 곳에도 맞춤.
  // 미리 계산해서 바뀔 게 없으면 버튼을 끔
  const reorganized = useMemo(
    () => reorganize(result, { focus: shapedAt ?? undefined }),
    [result, shapedAt],
  );
  const canReorganize = reorganized.result !== result;
  const applyReorganize = () => {
    if (!canReorganize) return;
    update(reorganized.result);
    setReorgMsg(reorganizeMessage(reorganized.summary));
  };

  // 태그는 기본으로 그 구절만 바꿈 (가사가 같은 구절까지 몰래 바뀌지 않도록)
  const changeType = (index: number, type: SectionType) => {
    const next = retagSection(result, index, type, { withRepeats: false });
    update(next);
    if (next !== result && repeatsWithOtherType(next, index).length) {
      setRetagged(next.sections[index].start);
    }
  };

  // 태그를 바꾼 구절 바로 아래: "가사가 같은 구절도 함께 바꿀까요?"
  const retagNote = (index: number) => {
    const s = result.sections[index];
    if (retagged === null || s.start !== retagged) return null;
    const others = repeatsWithOtherType(result, index);
    if (!others.length) return null;
    const names = [...new Set(others.map((k) => result.sections[k].label))].join(" · ");
    return (
      <div className="retagNote" role="status">
        <span>
          가사가 같은 {names} {others.length}곳은 그대로 두었어요.
        </span>
        <span className="retagNoteActions">
          <button
            type="button"
            className="editorBtn"
            onClick={() => update(retagSection(result, index, s.type))}
          >
            모두 {TYPE_NAMES[s.type]}로 바꾸기
          </button>
          <button type="button" className="secAction" onClick={() => setRetagged(null)}>
            그대로 두기
          </button>
        </span>
      </div>
    );
  };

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
              태그를 누르거나 구절을 고른 뒤 숫자키 1~5로 태그를 바꿔요. 구절
              사이의 "위와 합치기"로 합치고, 줄 사이에 커서를 올려 나눠요.
              "재정렬"은 가사가 똑같은 구절을 같은 태그·번호로 맞추고, 합치거나
              나눈 모양을 같은 가사의 다른 곳에도 똑같이 맞춰요.
            </span>
            <span className="tagHintActions">
              <button
                type="button"
                className="editorBtn"
                onClick={applyReorganize}
                disabled={!canReorganize}
                title={
                  canReorganize
                    ? "가사가 똑같은 구절을 같은 구절로 묶고 모양을 맞춰요"
                    : "맞출 구절이 없어요"
                }
              >
                재정렬
              </button>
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
          {reorgMsg && (
            <p className="reorgNote" role="status">
              {reorgMsg} 마음에 들지 않으면 "되돌리기"를 눌러 주세요.
            </p>
          )}
          <SectionList
            sections={result.sections}
            onChangeType={changeType}
            onMergeUp={mergeUp}
            onSplit={split}
            afterSection={retagNote}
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
        {/* 화면에는 [Verse 1] 로 보여 주고, 복사할 때는 (구절 1) 처럼 한글 태그로 바꿈.
            복사 버튼뿐 아니라 직접 드래그해서 Ctrl+C 로 복사해도 똑같이 바뀜 */}
        <pre
          onCopy={(e) => {
            const selected = window.getSelection()?.toString();
            if (!selected) return;
            e.preventDefault();
            e.clipboardData.setData("text/plain", toKoreanTags(selected));
          }}
        >
          {deduped || "—"}
        </pre>
        <CopyButton text={toKoreanTags(deduped)} label="정리본 복사" />
        {dedupeLabels && deduped && (
          <p className="copyNote">
            복사하면 [Verse 1] 같은 태그는 (구절 1)처럼 한글로 바뀌어요.
          </p>
        )}

        <ProPresenterExport title={title} result={result} />
      </div>
    </section>
  );
}
