import { Fragment, useEffect, useId, useState, type ReactNode } from 'react';
import { TYPE_NAMES, type Section, type SectionType } from '../lib/lyricsSegmenter';

/** 구절 타입 → index.css 의 색상 변수 */
export const TYPE_COLOR_VAR: Record<SectionType, string> = {
  verse: '--verse',
  'pre-chorus': '--pre',
  chorus: '--chorus',
  bridge: '--bridge',
  outro: '--outro',
};

/** 구조 띠에 쓰는 짧은 이름 (Verse 1 → V1) */
const TYPE_ABBR: Record<SectionType, string> = {
  verse: 'V',
  'pre-chorus': 'PC',
  chorus: 'C',
  bridge: 'B',
  outro: 'O',
};

/** 메뉴 순서 = 숫자키 순서 (1 Verse … 5 Outro) */
const TYPES = Object.keys(TYPE_NAMES) as SectionType[];

const colorOf = (t: SectionType) => `var(${TYPE_COLOR_VAR[t]})`;
const shortLabel = (s: Section) => TYPE_ABBR[s.type] + (s.label.match(/\d+$/)?.[0] ?? '');

interface Props {
  sections: Section[];
  /** 넘겨주면 태그 칩 메뉴 · 숫자키(1~5)로 index 번째 구절의 태그를 바꿀 수 있음 */
  onChangeType?: (index: number, type: SectionType) => void;
  /** 넘겨주면 구절 사이 경계선에 "위와 합치기" 버튼이 생김. index 번째 구절을 바로 위 구절에 합침 */
  onMergeUp?: (index: number) => void;
  /** 넘겨주면 줄 사이에 커서를 올렸을 때 "여기서 나누기" 버튼이 생김. at 은 구절 안의 줄 위치 */
  onSplit?: (index: number, at: number) => void;
  /** index 번째 구절 바로 아래에 덧붙일 내용 (예: 태그를 바꾼 뒤의 안내) */
  afterSection?: (index: number) => ReactNode;
}

export function SectionList({ sections, onChangeType, onMergeUp, onSplit, afterSection }: Props) {
  const baseId = useId();
  const secId = (index: number) => `${baseId}-sec-${index}`;
  // 태그 메뉴가 열린 구절 (구절 시작 줄로 기억)
  const [menuAt, setMenuAt] = useState<number | null>(null);

  // 메뉴가 열리면 지금 태그에 포커스, 메뉴 밖을 누르면 닫음
  useEffect(() => {
    if (menuAt === null) return;
    document.querySelector<HTMLElement>('.tagMenu [aria-checked="true"]')?.focus();
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.tagMenu, .tagChip')) setMenuAt(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [menuAt]);

  if (!sections.length) return <div className="empty">분석할 가사가 없어요</div>;

  const retag = (index: number, type: SectionType) => {
    setMenuAt(null);
    onChangeType?.(index, type);
  };

  // 구조 띠에서 고른 구절로 이동하고, 바로 숫자키로 태그를 바꿀 수 있게 포커스를 줌
  const jumpTo = (index: number) => {
    const el = document.getElementById(secId(index));
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    el.focus({ preventScroll: true });
  };

  return (
    <>
      <div className="structStrip" role="list" aria-label="곡 구조 (누르면 그 구절로 이동)">
        {sections.map((s, index) => (
          <button
            key={s.start}
            type="button"
            role="listitem"
            className="structBlock"
            style={{ flexGrow: s.end - s.start, color: colorOf(s.type) }}
            onClick={() => jumpTo(index)}
            title={`${s.label}${s.repeat > 1 ? ` ×${s.repeat}` : ''} · ${s.start + 1}–${s.end}줄`}
          >
            <span>{shortLabel(s)}</span>
          </button>
        ))}
      </div>

      {sections.map((s, index) => {
        const color = colorOf(s.type);
        // 같은 내용이 곧바로 이어 반복된 구간은 한 번 분량만 보여 주고 "×N" 으로 표시
        const once = s.repeat > 1 ? s.lines.slice(0, s.lines.length / s.repeat) : s.lines;
        const canSplit = !!onSplit && s.repeat === 1;
        const menuOpen = menuAt === s.start;
        return (
          <Fragment key={s.start}>
            {onMergeUp && index > 0 && (
              <div className="secBoundary">
                <button
                  type="button"
                  className="secAction"
                  onClick={() => onMergeUp(index)}
                  aria-label={`${s.label}을(를) 위의 ${sections[index - 1].label}에 합치기`}
                >
                  ↑ 위와 합치기
                </button>
              </div>
            )}
            <div
              id={secId(index)}
              className="sec"
              style={{ color, borderColor: color }}
              tabIndex={onChangeType ? 0 : undefined}
              aria-label={onChangeType ? `${s.label}, 숫자키 1~5로 태그 바꾸기` : undefined}
              onKeyDown={
                onChangeType &&
                (e => {
                  if (e.ctrlKey || e.metaKey || e.altKey) return;
                  const n = Number(e.key);
                  if (Number.isInteger(n) && n >= 1 && n <= TYPES.length) {
                    e.preventDefault();
                    retag(index, TYPES[n - 1]);
                  } else if (e.key === 'Escape' && menuOpen) {
                    e.preventDefault();
                    setMenuAt(null);
                    e.currentTarget.querySelector<HTMLElement>('.tagChip')?.focus();
                  }
                })
              }
            >
              <div className="lbl">
                <span>
                  {onChangeType ? (
                    <button
                      type="button"
                      className="tagChip"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={() => setMenuAt(menuOpen ? null : s.start)}
                    >
                      {s.label}
                      {s.repeat > 1 ? ` ×${s.repeat}` : ''} <span aria-hidden="true">▾</span>
                    </button>
                  ) : (
                    <>
                      {s.label}
                      {s.repeat > 1 ? ` ×${s.repeat}` : ''}
                    </>
                  )}
                </span>
                <span>{s.start + 1}–{s.end}줄</span>
              </div>

              {menuOpen && (
                <div className="tagMenu" role="menu" aria-label={`${s.label} 태그 바꾸기`}>
                  {TYPES.map((t, n) => (
                    <button
                      key={t}
                      type="button"
                      role="menuitemradio"
                      aria-checked={t === s.type}
                      className="tagMenuItem"
                      onClick={() => retag(index, t)}
                    >
                      <span className="tagDot" style={{ background: colorOf(t) }} aria-hidden="true" />
                      {TYPE_NAMES[t]}
                      <kbd>{n + 1}</kbd>
                    </button>
                  ))}
                </div>
              )}

              <div className="txt">
                {once.map((line, at) => (
                  <Fragment key={at}>
                    {canSplit && at > 0 && (
                      <div className="splitGap">
                        <button
                          type="button"
                          className="splitBtn"
                          onClick={() => onSplit(index, at)}
                          aria-label={`${s.label}을(를) ${s.start + at + 1}번째 줄부터 새 구절로 나누기`}
                        >
                          + 여기서 나누기
                        </button>
                      </div>
                    )}
                    <div className="ln">{line}</div>
                  </Fragment>
                ))}
              </div>
            </div>
            {afterSection?.(index)}
          </Fragment>
        );
      })}
    </>
  );
}
