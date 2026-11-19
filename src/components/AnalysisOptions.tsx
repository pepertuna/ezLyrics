import { DEFAULTS, type SegmentOptions } from "../lib/lyricsSegmenter";

interface Props {
  options: SegmentOptions;
  onChange: (options: SegmentOptions) => void;
}

/** 슬라이더 정의. lyrics-analyzer.html 의 범위와 같음 */
const FIELDS: {
  key: keyof SegmentOptions;
  label: string;
  hint: string;
  min: number;
  max: number;
  step: number;
}[] = [
  {
    key: "threshold",
    label: "유사도 기준",
    hint: "두 줄을 같은 줄로 볼 기준. 높을수록 엄격해요.",
    min: 0.5,
    max: 0.95,
    step: 0.01,
  },
  {
    key: "minRunLength",
    label: "최소 반복 줄 수",
    hint: "이 줄 수 이상 이어져야 반복 구간으로 봐요.",
    min: 1,
    max: 4,
    step: 1,
  },
  {
    key: "gapTolerance",
    label: "허용 불일치 줄",
    hint: "반복 구간 안에서 달라도 넘어가 줄 줄 수예요.",
    min: 0,
    max: 3,
    step: 1,
  },
];

const format = (key: keyof SegmentOptions, v: number) =>
  key === "threshold" ? v.toFixed(2) : String(v);

/** 구절 분석 설정 (접었다 펼 수 있음). 편집 카드의 "구절 분석" 버튼 위에 놓임 */
export function AnalysisOptions({ options, onChange }: Props) {
  const isDefault = FIELDS.every((f) => options[f.key] === DEFAULTS[f.key]);

  return (
    <details className="editorOpts">
      <summary>
        <span>분석 설정</span>
        <span className="optsSummary">
          유사도 {format("threshold", options.threshold)} · 최소{" "}
          {options.minRunLength}줄 · 불일치 {options.gapTolerance}줄
        </span>
      </summary>
      <div className="optsGrid">
        {FIELDS.map((f) => (
          <label key={f.key} className="optsRow" title={f.hint}>
            <span>{f.label}</span>
            <input
              type="range"
              min={f.min}
              max={f.max}
              step={f.step}
              value={options[f.key]}
              onChange={(e) =>
                onChange({ ...options, [f.key]: Number(e.target.value) })
              }
            />
            <output>{format(f.key, options[f.key])}</output>
          </label>
        ))}
      </div>
      <button
        type="button"
        className="editorBtn"
        onClick={() => onChange(DEFAULTS)}
        disabled={isDefault}
      >
        기본값으로
      </button>
    </details>
  );
}
