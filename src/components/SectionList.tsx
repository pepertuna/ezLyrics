import { TYPE_NAMES, type Section, type SectionType } from '../lib/lyricsSegmenter';

/** 구절 타입 → index.css 의 색상 변수 */
export const TYPE_COLOR_VAR: Record<SectionType, string> = {
  verse: '--verse',
  'pre-chorus': '--pre',
  chorus: '--chorus',
  bridge: '--bridge',
  outro: '--outro',
};

const TYPES = Object.keys(TYPE_NAMES) as SectionType[];

interface Props {
  sections: Section[];
  /** 넘겨주면 라벨이 드롭다운이 되어 index 번째 구절의 태그를 바꿀 수 있음 */
  onChangeType?: (index: number, type: SectionType) => void;
  /** 넘겨주면 구절 머리에 "위와 합치기" 버튼이 생김. index 번째 구절을 바로 위 구절에 합침 */
  onMergeUp?: (index: number) => void;
  /** 넘겨주면 줄에 커서를 올렸을 때 "여기부터 나누기" 버튼이 생김. at 은 구절 안의 줄 위치 */
  onSplit?: (index: number, at: number) => void;
}

export function SectionList({ sections, onChangeType, onMergeUp, onSplit }: Props) {
  if (!sections.length) return <div className="empty">분석할 가사가 없어요</div>;
  return (
    <>
      {sections.map((s, index) => {
        const color = `var(${TYPE_COLOR_VAR[s.type]})`;
        // 같은 내용이 곧바로 이어 반복된 구간은 한 번 분량만 보여 주고 "×N" 으로 표시
        const once = s.repeat > 1 ? s.lines.slice(0, s.lines.length / s.repeat) : s.lines;
        const canSplit = !!onSplit && s.repeat === 1;
        return (
          <div key={s.start} className="sec" style={{ color, borderColor: color }}>
            <div className="lbl">
              <span>
                {onChangeType ? (
                  <select
                    className="tagSelect"
                    value={s.type}
                    onChange={e => onChangeType(index, e.target.value as SectionType)}
                    aria-label={`${s.label} 태그 바꾸기`}
                  >
                    {/* 고른 항목은 번호까지 붙은 라벨로, 나머지는 태그 이름으로 */}
                    {TYPES.map(t => (
                      <option key={t} value={t}>{t === s.type ? s.label : TYPE_NAMES[t]}</option>
                    ))}
                  </select>
                ) : s.label}
                {s.repeat > 1 ? ` ×${s.repeat}` : ''}
              </span>
              <span className="lblSide">
                {onMergeUp && index > 0 && (
                  <button
                    type="button"
                    className="secAction"
                    onClick={() => onMergeUp(index)}
                    aria-label={`${s.label}을(를) 위의 ${sections[index - 1].label}에 합치기`}
                  >
                    ↑ 위와 합치기
                  </button>
                )}
                <span>{s.start + 1}–{s.end}줄</span>
              </span>
            </div>
            <div className="txt">
              {once.map((line, at) => (
                <div key={at} className={'ln' + (canSplit && at > 0 ? ' canSplit' : '')}>
                  {line}
                  {canSplit && at > 0 && (
                    <button
                      type="button"
                      className="splitBtn"
                      onClick={() => onSplit(index, at)}
                      aria-label={`${s.label}을(를) ${s.start + at + 1}번째 줄부터 새 구절로 나누기`}
                    >
                      여기부터 나누기
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}
