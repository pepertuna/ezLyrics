/**
 * lyricsSegmenter.ts
 * 가사 텍스트만으로 구절(Verse / Pre-Chorus / Chorus / Bridge / Outro)을
 * 자동으로 나누는 의존성 없는 순수 로직 모듈. (React/DOM 의존 없음)
 *
 * 원리
 *  1) 줄 정규화 (공백·문장부호 제거, 소문자화)
 *  2) 줄 × 줄 자기유사도 행렬(SSM) — 글자 bigram Dice 계수 (한국어 띄어쓰기 차이에 강함)
 *  3) SSM의 대각선 줄무늬 = 반복 블록 → 경계를 서로 전파해 조각낸 뒤, 실제로 닮은 조각끼리 묶음
 *  4) 잘게 쪼개진 조각 정리 — 한 줄짜리 자투리 흡수, 늘 붙어 다니는 조각 합치기, 연속 반복 접기
 *  5) 가장 많이 차지하는 반복 그룹 = 후렴, 나머지는 위치 규칙으로 라벨링
 *  6) 자동 분석이 틀렸으면 retagSection(태그 바꾸기) · mergeWithNext(합치기) · splitSection(나누기) 로 사람이 고칠 수 있음
 *
 * 사용법
 *  import { segment, toTaggedText } from './lib/lyricsSegmenter';
 *  const result = segment(text);
 *  console.log(toTaggedText(result));
 */

// ---------- 타입 ----------
/** 결과에 붙는 큰 갈래 태그 */
export type SectionType = 'verse' | 'pre-chorus' | 'chorus' | 'bridge' | 'outro';

/** 분석 과정에서만 쓰는 세부 분류. 결과로 내보낼 때 COARSE_TYPE 으로 큰 갈래에 합침 */
type DetailedType = SectionType | 'intro' | 'post-chorus' | 'refrain';

export interface SegmentOptions {
  /** 두 줄을 "같은 줄"로 볼 유사도 기준 (0~1) */
  threshold: number;
  /** 반복 블록으로 인정할 최소 줄 수 */
  minRunLength: number;
  /** 반복 블록 안에서 허용할 불일치 줄 수 (가사 일부 변형 대응) */
  gapTolerance: number;
}

export interface Section {
  /** 표시용 라벨. 예) "Verse 1", "Chorus" */
  label: string;
  type: SectionType;
  /** 반복 그룹 id. 반복되지 않는 구간은 -1 */
  group: number;
  /** [start, end) 줄 인덱스 */
  start: number;
  end: number;
  /** 구간의 모든 줄 (연속 반복분 포함) */
  lines: string[];
  /**
   * 같은 내용이 곧바로 이어서 반복된 횟수 (보통 1).
   * 2 이상이면 lines 는 "한 번 분량 × repeat" 이고, 한 번 분량은 lines.length / repeat 줄.
   */
  repeat: number;
}

export interface RepeatGroup {
  id: number;
  /** 그룹 한 번 등장의 줄 수 (등장마다 다르면 가장 흔한 값) */
  len: number;
  /** 각 등장 위치 [start, end) */
  occurrences: [number, number][];
}

export interface SegmentResult {
  lines: string[];
  /** 줄 × 줄 유사도 (소수 둘째 자리 반올림) — 히트맵 시각화용 */
  ssm: number[][];
  groups: RepeatGroup[];
  sections: Section[];
}

export interface DedupeOptions {
  /** [Verse 1] 같은 라벨 포함 여부 (기본 true) */
  labels: boolean;
  /** 생략된 자리에 "[Chorus 반복]" 표시 (기본 false) */
  markRepeats: boolean;
}

// ---------- 내부 타입 ----------
interface Line {
  text: string;
  norm: string;
  /** 음절 수 (한글은 글자 수). 같은 멜로디로 부르는 절끼리 비교할 때 씀 */
  syl: number;
  /** 이 줄 앞에 빈 줄(또는 [Chorus] 같은 라벨 줄)이 있었는지 */
  breakBefore: boolean;
  /** 빈 줄이 두 줄 이상이거나 라벨 줄로 나뉜, 더 강한 경계인지 */
  strongBefore?: boolean;
  /** 바로 앞 라벨 줄([Chorus], 후렴 등)이 알려 준 태그 */
  hint?: SectionType;
}
interface Run {
  a: number;
  b: number;
  len: number;
  score: number;
}
interface Piece {
  s: number;
  e: number;
  group: number;
}
interface RawSection {
  start: number;
  end: number;
  group: number;
  repeat: number;
}
interface Group {
  id: number;
  occ: RawSection[];
  len: number;
  score: number;
}
type LabeledSection = RawSection & { type: SectionType; label: string };

// ---------- 상수 ----------
export const DEFAULTS: SegmentOptions = {
  threshold: 0.7,
  minRunLength: 2,
  gapTolerance: 1,
};

export const TYPE_NAMES: Record<SectionType, string> = {
  verse: 'Verse',
  'pre-chorus': 'Pre-Chorus',
  chorus: 'Chorus',
  bridge: 'Bridge',
  outro: 'Outro',
};

/** 복사할 때 쓰는 한글 태그 이름 (toKoreanTags) */
export const TYPE_NAMES_KO: Record<SectionType, string> = {
  verse: '구절',
  'pre-chorus': '프리코러스',
  chorus: '코러스',
  bridge: '브릿지',
  outro: '아웃트로',
};

// 세부 분류 → 큰 갈래.
//  intro       → verse  (후렴 전에 나오는 짧은 도입부)
//  post-chorus → chorus (후렴 바로 뒤에 붙어 반복되는 구간)
//  refrain     → chorus (후렴과 떨어져 있지만 반복되는 구간)
const COARSE_TYPE: Record<DetailedType, SectionType> = {
  intro: 'verse',
  verse: 'verse',
  'pre-chorus': 'pre-chorus',
  chorus: 'chorus',
  'post-chorus': 'chorus',
  refrain: 'chorus',
  bridge: 'bridge',
  outro: 'outro',
};

// [Chorus], (후렴), Verse 1: 같은 기존 라벨 줄 → 제거하고 경계로만 사용
const TAG_WORDS =
  '(?:verse|chorus|hook|bridge|intro|outro|pre-?chorus|post-?chorus|refrain|rap|interlude|벌스|절|후렴|훅|브릿지|브리지|인트로|아웃트로|간주|랩)';
// 라벨 줄 글자 → 태그. 사람이 직접 적어 둔 라벨은 분석보다 믿을 만하므로 그 줄에서 시작하는 구절의 태그로 씀
// (rap·interlude·간주처럼 대응하는 태그가 없는 라벨은 경계로만 씀)
function tagHint(t: string): SectionType | undefined {
  const w = t.toLowerCase();
  if (/pre-?chorus/.test(w)) return 'pre-chorus';
  if (/post-?chorus|chorus|hook|refrain|후렴|훅/.test(w)) return 'chorus';
  if (/bridge|브릿지|브리지/.test(w)) return 'bridge';
  if (/outro|아웃트로/.test(w)) return 'outro';
  if (/verse|벌스|intro|인트로|절/.test(w)) return 'verse';
  return undefined;
}
const TAG_RE = new RegExp(
  `^\\s*(?:[\\[\\(（【]\\s*${TAG_WORDS}[^\\]\\)）】]{0,15}[\\]\\)）】]|${TAG_WORDS}\\s*\\d*\\s*:?)\\s*$`,
  'i',
);
// 줄 끝의 (x2), x3 같은 반복 표기.
// 앞이 공백·괄호일 때만 떼어 냄 — "Max 2", "relax 24" 처럼 낱말 끝의 x 는 건드리지 않음
const REPEAT_MARK_RE = /(?:^|\s+|(?=[\(\[]))[\(\[]?\s*[x×]\s*\d+\s*[\)\]]?\s*$/i;

/** 빈 줄이 이 비율보다 많이 끼어 있으면(한 줄 걸러 한 줄 등) 연 구분으로 쓸 수 없다고 봄 */
const MAX_BREAK_RATIO = 0.4;

// ---------- 1. 전처리 ----------
export function normalize(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 줄의 음절 수. 한글·한자·가나는 한 글자가 한 음절, 라틴 문자는 낱말마다 모음 덩어리 수로 어림함.
 * 한국어 가사는 대개 음표 하나에 한 글자씩 붙으므로, 같은 멜로디로 부르는 1절·2절은 줄마다 글자 수가 거의 같다.
 */
export function syllables(text: string): number {
  let n = 0;
  for (const w of text.normalize('NFC').split(/\s+/)) {
    n += (w.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFF]/g) || []).length;
    const latin = w.replace(/[^a-z]/gi, '').toLowerCase();
    if (latin) n += Math.max(1, (latin.match(/[aeiouy]+/g) || []).length);
    n += (w.match(/\d+/g) || []).length;
  }
  return n;
}

// 두 줄마다 빈 줄을 넣어 둔 가사(벅스에 종종 있음)는 빈 줄이 구절 경계가 아니라 두 줄 묶음 표시다.
// 빈 줄로 나뉜 연이 대부분 2줄이면, 2줄짜리 연이 잇달아 나오는 곳에서 두 연씩 짝지어 4줄 연으로 봄.
// 빈 줄 두 줄 이상·라벨 줄로 나뉜 경계는 그대로 두고, 거기서 짝을 새로 시작함
function pairCouplets(lines: Line[], strong: boolean[]): boolean {
  const starts = lines.flatMap((l, i) => (l.breakBefore ? [i] : []));
  const lens = starts.map((st, k) => (starts[k + 1] ?? lines.length) - st);
  const twos = lens.filter(n => n === 2).length;
  if (lens.length < 4 || twos * 2 <= lens.length) return false;
  let odd = false; // 짝의 두 번째 연 차례인지
  starts.forEach((st, k) => {
    if (lens[k] !== 2 || strong[st]) { odd = lens[k] === 2; return; }
    if (odd) lines[st].breakBefore = false;
    odd = !odd;
  });
  return true;
}

function parseLines(text: string, title = ''): Line[] {
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const lines: Line[] = [];
  const strong: boolean[] = []; // 빈 줄 두 줄 이상이나 라벨 줄로 나뉜 경계
  const blankCount: number[] = []; // 줄 앞의 빈 줄 수
  const taggedAt: boolean[] = [];
  let blanks = 0, tagged = false;
  let hint: SectionType | undefined;
  for (let ri = 0; ri < raw.length; ri++) {
    let t = raw[ri].trim();
    if (!t) { blanks++; continue; }
    if (TAG_RE.test(t)) { tagged = true; hint = tagHint(t); continue; }
    // 줄 앞의 별표("*…", "**…")는 후렴을 표시하는 관례 → 그 줄에서 새 연(후렴)이 시작. 줄 끝의 닫는 별표는 떼어 냄
    const star = /^\*+\s*(?=\S)/.exec(t);
    if (star && !/^\*+$/.test(t)) { t = t.slice(star[0].length); tagged = true; hint = 'chorus'; }
    t = t.replace(/\s*\*+$/, '').trim();
    if (!t) continue;
    // 절 번호: "1." 만 있는 줄은 라벨 줄처럼, "1.목마른 사슴이" 처럼 줄 앞에 붙은 번호는 떼고 연의 시작으로 봄.
    // 첫 줄의 "03. 오늘 이 하루도" 처럼 번호 붙은 머리줄 뒤에 빈 줄이 두 줄 이상 오면 앨범 트랙 제목이므로 버림
    const num = /^(\d{1,2})[.)]\s*(.*)$/.exec(t);
    if (num && !/^\d/.test(num[2])) {
      if (!num[2]) { tagged = true; continue; }
      if (!lines.length && !raw[ri + 1]?.trim() && !raw[ri + 2]?.trim()) { blanks = 0; continue; }
      t = num[2];
      tagged = true;
    }
    // 첫 줄의 "< 주만 바라볼찌라 >" 같은 꺾쇠 제목 줄은 가사가 아님
    if (!lines.length && /^[<〈《].+[>〉》]$/.test(t)) { blanks = 0; continue; }
    // 첫 줄이 "곡 제목 - 앨범/공연 이름" 이고 뒤에 빈 줄이 오면 머리줄이므로 버림
    if (!lines.length && title && /\s[-–]\s/.test(t) && normalize(t).startsWith(title) && !raw[ri + 1]?.trim()) {
      blanks = 0; continue;
    }
    const lineText = t.replace(REPEAT_MARK_RE, '').trim();
    // "(x2)" 만 있는 줄이나 "…………(×2)" 처럼 글자 없이 기호만 남는 줄
    if (!lineText || !normalize(lineText)) continue;
    const first = !lines.length;
    lines.push({ text: lineText, norm: normalize(lineText), syl: syllables(lineText), breakBefore: first || blanks > 0 || tagged, hint });
    hint = undefined;
    strong.push(first || blanks > 1 || tagged);
    blankCount.push(blanks);
    taggedAt.push(tagged);
    blanks = 0; tagged = false;
  }
  // 줄마다 빈 줄을 넣고(1줄·3줄 등) 연 사이엔 그보다 많이 넣은 가사: 늘 끼는 빈 줄 수를 빼고 남는 것만 연 구분으로 봄
  const inner = blankCount.slice(1).filter((_, i) => !taggedAt[i + 1]);
  const minBlanks = inner.length ? Math.min(...inner) : 0;
  if (lines.length >= 8 && minBlanks >= 1) {
    const big = blankCount.slice(1).filter((b, i) => b > minBlanks || taggedAt[i + 1]).length;
    if (big >= 1 && big / (lines.length - 1) <= MAX_BREAK_RATIO) {
      lines.forEach((l, i) => {
        if (!i) return;
        l.breakBefore = blankCount[i] > minBlanks || taggedAt[i];
        strong[i] = blankCount[i] > 2 * minBlanks + 1 || taggedAt[i];
      });
    }
  }
  lines.forEach((l, i) => { l.strongBefore = strong[i]; });
  const couplets = pairCouplets(lines, strong);
  // 줄마다 빈 줄을 넣어 둔 가사는 빈 줄이 연 구분 구실을 못 하므로 무시
  // (두 줄마다 넣은 가사는 위에서 두 연씩 짝지은 뒤라 여기 걸리지 않음)
  // 단, 두 줄 묶음 가사가 아니고 연이 대부분 2줄 이상이면(한 줄짜리 연이 절반 미만) 짧은 연이 많은 것일 뿐이므로 빈 줄을 그대로 믿음
  const breaks = lines.filter(l => l.breakBefore).length;
  const stanzaStarts = lines.flatMap((l, i) => (l.breakBefore ? [i] : []));
  const singles = stanzaStarts.filter((st, k) => (stanzaStarts[k + 1] ?? lines.length) - st === 1).length;
  if (lines.length >= 8 && breaks / lines.length > MAX_BREAK_RATIO && (couplets || singles * 2 >= stanzaStarts.length)) {
    lines.forEach((l, i) => { l.breakBefore = i === 0; });
  }
  return lines;
}

// ---------- 2. 유사도 ----------
function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  if (s.length === 1) { m.set(s, 1); return m; }
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) || 0) + 1);
  }
  return m;
}

function dice(a: string, b: string, ga: Map<string, number>, gb: Map<string, number>): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  let inter = 0, ta = 0, tb = 0;
  for (const v of ga.values()) ta += v;
  for (const v of gb.values()) tb += v;
  for (const [g, c] of ga) { const d = gb.get(g); if (d) inter += Math.min(c, d); }
  return (2 * inter) / (ta + tb);
}

function buildSSM(lines: Line[]): Float32Array[] {
  const n = lines.length;
  const grams = lines.map(l => bigrams(l.norm));
  const ssm = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    ssm[i][i] = 1;
    for (let j = i + 1; j < n; j++) {
      const s = dice(lines[i].norm, lines[j].norm, grams[i], grams[j]);
      ssm[i][j] = ssm[j][i] = s;
    }
  }
  return ssm;
}

// ---------- 3. 반복 블록 찾기 (대각선 줄무늬) ----------
// 반복 블록은 threshold 이상으로 닮은 줄에서 시작하고, 일단 시작되면 그보다 느슨한 기준(soft)으로 이어 감.
// 후렴을 다시 부를 때 끝말만 살짝 바뀐 줄(…하네 → …하리)이 블록에서 떨어져 나가지 않게 하려는 것.
// 서로 다른 가사 줄끼리 이 정도로 닮는 일은 드묾 (글자 bigram Dice 0.5 이상)
// 단, 느슨한 기준은 이미 두 줄 이상 확실히 맞은 블록을 바로 이어 갈 때만 씀.
//  - 불일치 줄을 건너뛴 직후에는 원래 기준으로 맞아야 함: 건너뛴 뒤 "여호와여 지체 말고 …" 와
//    "여호와여 속히 …" 처럼 앞말만 같은 줄로 블록이 엉뚱하게 늘어나 후렴이 잘게 쪼개지는 일을 막음
//  - 한 줄만 맞은 상태에서는 원래 기준: 1절·2절 첫 줄이 같고 둘째 줄 끝말("…로 걸어가는 것")만 닮은 경우를
//    반복 블록으로 잘못 잡지 않게 함
const softThreshold = (opt: SegmentOptions): number => opt.threshold * 0.7;

function findRuns(ssm: Float32Array[], opt: SegmentOptions): Run[] {
  const n = ssm.length;
  const runs: Run[] = [];
  const soft = softThreshold(opt);
  for (let d = 1; d < n; d++) {
    let i = 0;
    while (i + d < n) {
      if (ssm[i][i + d] < opt.threshold) { i++; continue; }
      const start = i;
      let last = i, gaps = 0, score = 0, strong = 0, streak = 0, bestStreak = 0;
      for (let k = i; k + d < n; k++) {
        const v = ssm[k][k + d];
        // 느슨한 기준으로 이어 붙이는 줄이 한쪽에서만 그 자리에서 곧바로 되풀이되는 줄이면(끝의 "예수님의 흔적 …" ×4)
        // 다른 구절(되풀이 태그)의 시작이므로 이어 붙이지 않음
        const selfRep = (x: number) => x + 1 < n && ssm[x][x + 1] >= opt.threshold;
        const softOk = v >= soft && !gaps && strong >= 2 && selfRep(k) === selfRep(k + d);
        if (v >= opt.threshold || softOk) {
          last = k; gaps = 0; score += v;
          if (v >= opt.threshold) strong++;
          bestStreak = Math.max(bestStreak, ++streak);
        } else {
          streak = 0;
          if (++gaps > opt.gapTolerance) break;
        }
      }
      const len = Math.min(last - start + 1, d); // 자기 자신과 겹치지 않게
      // 맞는 줄이 한 번도 연달아 나오지 않고 띄엄띄엄이면(후렴 A B A C 의 A 끼리 어긋난 자리에서 맞는 경우 등)
      // 블록이 반복된 것이 아니라 한 줄이 여러 번 쓰인 것뿐이므로 버림
      const contiguous = bestStreak >= Math.min(2, opt.minRunLength);
      if (len >= opt.minRunLength && contiguous) runs.push({ a: start, b: start + d, len, score });
      // 자기 자신과 겹쳐 잘린 경우엔 남은 부분을 다시 훑음 (후렴 ×2 바로 뒤 브릿지 ×2 가 같은 대각선에 이어지는 경우)
      i = last - start + 1 > d ? start + d : last + 1;
    }
  }
  return runs.sort((x, y) => y.len - x.len || y.score - x.score);
}

// 반복 블록의 첫 줄이, 그보다 앞에서 반복 없는 줄들 사이에 혼자 한 번 더 쓰였으면(절마다 끝에 붙는
// "당연한 것 아니라 은혜였소" 같은 연의 맺음 줄) 그 줄은 뒤 블록이 아니라 앞 절의 끝이므로 블록에서 뗌.
// 예) [1절 … 은혜였소][2절 … 은혜였소][후렴] … [3절 … 은혜였소][후렴] 에서 맺음 줄까지 후렴 블록으로 잡히는 것을 막음
function trimFloatingHeads(runs: Run[], ssm: Float32Array[], opt: SegmentOptions): Run[] {
  const n = ssm.length;
  const covered = new Array<boolean>(n).fill(false);
  for (const r of runs) for (let k = 0; k < r.len; k++) { covered[r.a + k] = true; covered[r.b + k] = true; }
  return runs.map(r => {
    if (r.len - 1 < opt.minRunLength) return r;
    const a = r.a;
    // 곡 첫 줄과 같은 줄이면 절의 맺음 줄이 아니라 절마다 되풀이되는 첫 줄("주의 자녀로 산다는 것은 …")
    if (ssm[0][a] >= opt.threshold) return r;
    const floating = Array.from({ length: a }, (_, c) => c).some(c => c > 0 && c + 1 < n
      && ssm[c][a] >= opt.threshold && !covered[c - 1] && !covered[c + 1]);
    return floating ? { ...r, a: a + 1, b: r.b + 1, len: r.len - 1 } : r;
  });
}

// 반복 블록 경계를 서로 전파해서 "원자 조각"으로 자르기.
// 예) [Pre+Chorus] 6줄 반복과 [Chorus] 4줄 반복이 겹치면 → Pre 2줄 / Chorus 4줄로 분리
// 빈 줄(연 구분)도 경계로 넣어, 반복 블록이 연을 걸쳐 한 덩어리가 되지 않게 함.
function buildPieces(runs: Run[], lines: Line[]): Piece[] {
  const n = lines.length;
  const cuts = new Set<number>([0, n]);
  lines.forEach((l, k) => { if (l.breakBefore) cuts.add(k); });
  for (const r of runs) { cuts.add(r.a); cuts.add(r.a + r.len); cuts.add(r.b); cuts.add(r.b + r.len); }
  for (let iter = 0; iter < 20; iter++) {
    let changed = false;
    for (const r of runs) {
      const d = r.b - r.a;
      for (const c of Array.from(cuts)) {
        if (c > r.a && c < r.a + r.len && !cuts.has(c + d)) { cuts.add(c + d); changed = true; }
        if (c > r.b && c < r.b + r.len && !cuts.has(c - d)) { cuts.add(c - d); changed = true; }
      }
    }
    if (!changed) break;
  }
  const pts = Array.from(cuts).sort((x, y) => x - y);
  const pieces: Piece[] = [];
  for (let k = 0; k < pts.length - 1; k++) pieces.push({ s: pts[k], e: pts[k + 1], group: -1 });
  return pieces;
}

// 같은 반복 블록 안에서 대응되는 조각끼리 묶기 (union-find). 묶인 조각은 group 에 임시 id 가 들어감.
function groupPieces(pieces: Piece[], runs: Run[], ssm: Float32Array[], opt: SegmentOptions): void {
  const idx = new Map<string, number>(pieces.map((p, i) => [p.s + ':' + p.e, i]));
  const parent = pieces.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const repeated = new Uint8Array(pieces.length);
  // 반복 블록 안의 "불일치 허용 줄"이 조각으로 따로 떨어진 경우, 위치만 대응될 뿐 내용은 다르다.
  // 그런 조각까지 묶으면 전혀 다른 줄들이 한 그룹이 되므로, 절반 이상의 줄이 실제로 닮았을 때만 묶음.
  const soft = softThreshold(opt);
  const alike = (p: Piece, d: number): boolean => {
    let hit = 0;
    for (let k = p.s; k < p.e; k++) if (ssm[k][k + d] >= soft) hit++;
    return hit * 2 >= p.e - p.s;
  };
  for (const r of runs) {
    const d = r.b - r.a;
    pieces.forEach((p, i) => {
      if (p.s < r.a || p.e > r.a + r.len) return;
      const j = idx.get((p.s + d) + ':' + (p.e + d));
      if (j === undefined || !alike(p, d)) return;
      repeated[i] = repeated[j] = 1;
      parent[find(i)] = find(j);
    });
  }
  pieces.forEach((p, i) => { p.group = repeated[i] ? find(i) : -1; });
}

// ---------- 4. 섹션 나누기 ----------
function buildSections(lines: Line[], pieces: Piece[]): RawSection[] {
  const sections: RawSection[] = [];
  for (const p of pieces) {
    if (p.group !== -1) { sections.push({ start: p.s, end: p.e, group: p.group, repeat: 1 }); continue; }
    // 반복되지 않은 구간은 빈 줄 기준으로 나눔
    let st = p.s;
    for (let k = p.s + 1; k <= p.e; k++) {
      if (k === p.e || lines[k].breakBefore) { sections.push({ start: st, end: k, group: -1, repeat: 1 }); st = k; }
    }
  }
  // 연속된 비반복 섹션이 빈 줄 없이 이어지면 합치기
  const merged: RawSection[] = [];
  for (const s of sections) {
    const prev = merged[merged.length - 1];
    if (prev && prev.group === -1 && s.group === -1 && !lines[s.start].breakBefore) prev.end = s.end;
    else merged.push(s);
  }
  return merged;
}

// ---------- 5. 조각 정리 ----------
// 반복 구간 사이에 한 줄만 덩그러니 남은 자투리(후렴의 마지막 줄만 바뀐 경우 등)를 이웃 반복 구간에 붙임.
// 빈 줄로 따로 떨어진 줄, 맨 처음·맨 끝 구간은 의도된 한 줄(도입·마무리)일 수 있으므로 그대로 둠.
// (맨 끝 한 줄은 정리가 다 끝난 뒤 absorbTrailingLine 에서 따로 판단)
function absorbOrphans(sections: RawSection[], lines: Line[]): RawSection[] {
  const out: RawSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const prev = out[out.length - 1];
    const next = sections[i + 1];
    // 곡 첫 줄도, 바로 뒤 그룹의 다른 등장 역시 한 줄짜리 자투리 뒤에 오면(절 첫 줄만 매번 바뀌는 곡) 그 그룹의 첫 줄로 붙임
    const openerLike = i === 0 && !!next && next.group !== -1 && sections.some((t, j) => j > 1 && t.group === next.group
      && sections[j - 1].group === -1 && sections[j - 1].end - sections[j - 1].start === 1);
    const isOrphan = s.group === -1 && s.end - s.start === 1 && (i > 0 || openerLike) && i < sections.length - 1;
    if (!isOrphan) { out.push({ ...s }); continue; }
    const toPrev = !!prev && prev.group !== -1 && !lines[s.start].breakBefore;
    const toNext = next.group !== -1 && !lines[next.start].breakBefore;
    // 여러 줄짜리 같은 구절이 두 번 이어 나오는 사이에 낀 줄은 앞 등장의 끝줄이 바뀐 것으로 봄
    // (구절을 알아보게 하는 첫 줄보다 끝줄을 바꿔 부르는 경우가 흔함).
    // 한 줄짜리 훅 사이에 낀 줄은 다음 훅과 짝 (훅 · 바뀌는 줄 · 훅 · 바뀌는 줄 … 로 된 후렴)
    if (toPrev && toNext && prev.group === next.group && prev.end - prev.start > 1) {
      prev.end = s.end; prev.repeat = 1; continue;
    }
    // 앞 구간의 끝줄을 그대로 한 번 더 부른 메아리 줄("… 나의 힘 나의 소망 되시네" ×2)이면 앞 구간에 붙임
    if (toPrev && prev.group !== next.group && lines[s.start].norm === lines[prev.end - 1].norm) { prev.end = s.end; prev.repeat = 1; continue; }
    if (toNext) { next.start = s.start; next.repeat = 1; }          // 다음 구간의 첫 줄로
    else if (toPrev) { prev.end = s.end; prev.repeat = 1; }         // 앞 구간의 마지막 줄로
    else out.push({ ...s });
  }
  return out;
}

// 한 줄짜리 반복 조각이 빈 줄 없이 앞의 반복 없는 연에 붙어 있고 뒤로는 빈 줄로 떨어져 있으면, 그 연의 끝줄로 붙임.
// 절마다 같은 끝줄("…은혜였소")로 마무리하는 곡에서 그 끝줄만 따로 반복 구절(프리코러스 등)로 떨어져 나가지 않게 함
function stickLoneLines(sections: RawSection[], lines: Line[]): RawSection[] {
  const out: RawSection[] = [];
  sections.forEach((s, i) => {
    const prev = out[out.length - 1], next = sections[i + 1];
    const lone = s.group !== -1 && s.end - s.start === 1 && prev && prev.group === -1
      && !lines[s.start].breakBefore && (!next || lines[next.start].breakBefore);
    if (lone) prev.end = s.end;
    else out.push({ ...s });
  });
  return out;
}

// 같은 그룹이 같은 길이·같은 내용으로 곧바로 이어지면 한 구간으로 접음 (한 줄짜리 훅이 다섯 번 이어지는 경우 등).
// 그 전에, 자투리 줄을 붙이다 생긴 [훅 1줄][훅+바뀐 줄 3줄] 처럼 같은 그룹의 한 줄짜리 조각이 바로 뒤 조각과
// 붙어 있으면 뒤 조각의 첫 줄로 합침. 길이나 내용이 다른 두 등장(끝줄만 바꿔 부른 브릿지 등)은 따로 둠
function collapseRepeats(sections: RawSection[], ssm: Float32Array[], opt: SegmentOptions): RawSection[] {
  const soft = softThreshold(opt);
  const joined: RawSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i], next = sections[i + 1];
    if (next && s.group !== -1 && s.group === next.group && s.end - s.start === 1 && next.end - next.start > 1) {
      joined.push({ start: s.start, end: next.end, group: s.group, repeat: 1 });
      i++;
    } else joined.push({ ...s });
  }
  const out: RawSection[] = [];
  for (const s of joined) {
    const prev = out[out.length - 1];
    const unit = prev ? (prev.end - prev.start) / prev.repeat : 0;
    let same = !!prev && prev.group !== -1 && prev.group === s.group && (s.end - s.start) / s.repeat === unit;
    for (let k = s.start; same && k < s.end; k++) if (ssm[prev.start + ((k - s.start) % unit)][k] < soft) same = false;
    if (same) { prev.end = s.end; prev.repeat += s.repeat; }
    else out.push(s);
  }
  return out;
}

// 붙어 있는 두 반복 그룹 A·B 를 한 구간으로 합침. (경계 전파 때문에 후렴 하나가 여러 조각으로 갈라진 것을 되돌리는 단계)
//  - 언제나 "A 바로 뒤에 B" 로만 나오면(양쪽 모두 예외 없음) 따로 쪼갤 이유가 없으므로 합침
//  - 한쪽이 한 줄짜리 조각이면 한 방향만 성립해도 합침
//    (예: 후렴 끝줄이 다른 곳에서도 쓰여 따로 떨어져 나온 경우. 그 줄이 혼자 나오는 곳은 그대로 둠)
//  - 단, 두 조각 사이에 매번 빈 줄이 있으면 가사에서 일부러 나눈 연이므로 합치지 않음
// 합칠 것이 있으면 새 배열을, 없으면 null 을 돌려줌.
function mergeCompanions(sections: RawSection[], lines: Line[]): RawSection[] | null {
  const occ = new Map<number, number[]>();
  sections.forEach((s, i) => {
    if (s.group === -1) return;
    const list = occ.get(s.group);
    if (list) list.push(i); else occ.set(s.group, [i]);
  });
  const single = (g: number): boolean => occ.get(g)!.every(i => sections[i].end - sections[i].start === 1);
  const reliable = lines.filter((l, k) => k > 0 && l.breakBefore).length >= 2;
  const size = (x: RawSection) => x.end - x.start;

  // 먼저 서로 늘 붙어 다니는 짝(A 뒤엔 늘 B, B 앞엔 늘 A)을 찾고, 없을 때만 한쪽 방향만 성립하는 한 줄짜리 짝을 합침.
  // 예) 후렴 첫 줄이 앞 구절 뒤에도 늘 오지만(한쪽 방향) 후렴 몸통과는 서로 늘 붙어 다니면 후렴 쪽에 붙어야 함
  for (const mutualOnly of [true, false])
  for (let i = 0; i + 1 < sections.length; i++) {
    const ga = sections[i].group, gb = sections[i + 1].group;
    if (ga === -1 || gb === -1 || ga === gb) continue;
    let fwd = occ.get(ga)!.every(k => sections[k + 1]?.group === gb); // A 뒤에는 늘 B
    let bwd = occ.get(gb)!.every(k => sections[k - 1]?.group === ga); // B 앞에는 늘 A
    const singleA = single(ga), singleB = single(gb);
    const pairs = occ.get(ga)!.filter(k => sections[k + 1]?.group === gb);
    // 가사를 바꿔 부른 절: A·B 가 늘 한 연(빈 줄로 시작해 B 까지 빈 줄 없이)으로 붙어 나오는데, B 가 한 번쯤
    // A 대신 같은 길이의 처음 보는 줄들(같은 연 안)과 붙어 나오면, 그 연도 A 를 가사만 바꿔 부른 것으로 보고 함께 합침
    // 예) [A1 A2 | 사랑한다 …] ×3 과 [새 가사 두 줄 | 사랑한다 …] → 모두 같은 절
    let variants: number[] = [];
    // 한 연: k 에서 빈 줄로 시작해 k+1 까지 빈 줄 없이 이어지고, 그 뒤는 빈 줄(또는 곡 끝)
    const stanza = (k: number) => lines[sections[k].start].breakBefore && !lines[sections[k + 1].start].breakBefore
      && (!sections[k + 2] || lines[sections[k + 2].start].breakBefore);
    // 빈 줄이 없는 가사는 연 모양을 볼 수 없으므로, 같은 길이의 처음 보는 줄들이 같은 자리에 끼어 있으면 변형으로 봄
    // (예: 마지막 후렴에서 가운데 두 줄만 바꿔 부름 → [후렴 앞 2줄][새 2줄][후렴 끝 3줄])
    const shapeOk = (k: number) => (reliable ? stanza(k) : true);
    if (pairs.length && fwd !== bwd && pairs.every(shapeOk) && (reliable || pairs.length >= 2)) {
      const lenA = size(sections[pairs[0]]), lenB = size(sections[pairs[0] + 1]);
      const same = pairs.every(k => size(sections[k]) === lenA && size(sections[k + 1]) === lenB);
      // fwd 만 성립: B 가 처음 보는 줄들 뒤에 붙은 자리 / bwd 만 성립: A 뒤에 처음 보는 줄들이 붙은 자리
      variants = fwd
        ? occ.get(gb)!.filter(k => sections[k - 1]?.group !== ga).map(k => k - 1)
        : occ.get(ga)!.filter(k => sections[k + 1]?.group !== gb);
      // 빈 줄이 없으면, 끼어든 줄들이 같은 구절의 앞뒤 조각 사이에 있을 때만 변형으로 봄 (곡 끝 브릿지를 잘못 묶지 않게)
      const prevG = sections[pairs[0] - 1]?.group ?? -1, nextG = sections[pairs[0] + 2]?.group ?? -1;
      const sandwiched = (h: number) => reliable || (fwd
        ? prevG !== -1 && sections[h - 1]?.group === prevG
        : nextG !== -1 && sections[h + 2]?.group === nextG);
      // 같은 부분이 바뀐 부분보다 짧으면(찬송가 절마다 첫 줄 한 줄만 같고 나머지 세 줄은 다른 경우) 변형이 아니라 다른 절
      const sharedLong = fwd ? lenB >= lenA : lenA >= lenB;
      const ok = same && sharedLong && variants.every(h => h >= 0 && h + 1 < sections.length && shapeOk(h) && sandwiched(h)
        && (fwd ? sections[h].group === -1 && size(sections[h]) === lenA
          : sections[h + 1].group === -1 && size(sections[h + 1]) === lenB));
      if (ok) bwd = fwd = true; else variants = [];
    }
    // 후렴 뒷부분(B)으로 곡을 여는 경우: B 가 곡 첫머리 말고는 늘 A 바로 뒤에만 나오고 A 뒤엔 늘 B 이면 서로 붙어 다니는 짝으로 봄
    // 예) [B][절 …][A][B] … [A][B] — 첫머리 B 는 따로 두고 나머지 A·B 를 한 후렴으로 합침
    if (fwd && !bwd && occ.get(gb)!.length >= 3
      && occ.get(gb)!.every(k => k === 0 || sections[k - 1]?.group === ga)) bwd = true;
    // 브릿지가 후렴 뒷부분(B)을 한 번 빌려 쓰는 경우: A 뒤엔 늘 B 이고 A·B 짝이 세 번 이상인데, B 가 딱 한 번
    // 처음 보는 줄들 바로 뒤에 혼자 나오면(A·B 모두 두 줄 이상) 그 B 는 브릿지 속 인용으로 보고 나머지 A·B 를 한 후렴으로 합침
    const strayB = fwd && !bwd ? occ.get(gb)!.filter(k => sections[k - 1]?.group !== ga) : [];
    const borrowed = strayB.length === 1 && pairs.length >= 3 && !singleA && !singleB && strayB[0] > 0 && sections[strayB[0] - 1].group === -1;
    if (borrowed) bwd = true;
    if (mutualOnly ? !(fwd && bwd) : !((fwd || bwd) && (singleA || singleB))) continue;
    // 한 줄짜리 조각이 제 자신과 잇달아 나오면(후렴 안의 "주는 나의 힘이요" ×3 같은 훅) 다른 구절의 끝·첫 줄이 아니라
    // 후렴의 일부이므로, 한쪽 방향만 성립하는 짝으로 여러 줄짜리 구절(앞 절 등)에 붙이지 않음
    // (붙이면 앞 절이 후렴을 한 줄씩 먹어 들어감). 한 줄짜리끼리(훅 · 훅 · 훅 · 끝줄)는 합쳐도 됨
    const selfAdjacent = (g: number) => occ.get(g)!.some(k => sections[k + 1]?.group === g);
    if (!mutualOnly && ((singleA && !singleB && selfAdjacent(ga)) || (singleB && !singleA && selfAdjacent(gb)))) continue;

    // 매번 빈 줄로 떨어져 있으면 일부러 나눈 연이므로 합치지 않음. 단 양쪽 다 딱 두 줄이면 두 줄마다 빈 줄을 넣은 가사의
    // 한 연이 갈라진 것일 수 있어 합침
    const unitLen = (x: RawSection) => (x.end - x.start) / x.repeat;
    // 한 줄마다 빈 줄을 넣은 가사에서 늘 서로 붙어 다니는 한 줄짜리 둘(A 뒤엔 늘 B, B 앞엔 늘 A)도 한 연이 갈라진 것
    const pairLen = fwd && bwd && singleA && singleB ? 1 : 2;
    const couplets = pairs.every(k => unitLen(sections[k]) === pairLen && unitLen(sections[k + 1]) === pairLen
      && !lines[sections[k + 1].start].strongBefore); // 빈 줄 두 줄 이상으로 나뉜 곳은 일부러 나눈 연
    if (!couplets && pairs.every(k => lines[sections[k + 1].start].breakBefore)) continue;
    // 맞닿은 자리에서 한쪽이 곧바로 여러 번 되풀이됐다면 그쪽은 혼자서도 불리는 구절이다.
    // 양쪽 모두 한 구절 길이(되풀이된 쪽 4줄 이상, 상대 3줄 이상)면 (A 후렴 ×3 처럼) 따로 선 구절이므로 합치지 않고,
    // 그보다 짧은 조각이면 합침 (후렴 끝 두세 줄을 더 부르는 태그 등)
    // (곧바로 되풀이된 쪽이 4줄 이상이고, 상대가 3줄 이상이거나 그 절반도 안 되는 조각이면 따로 선 구절)
    const own = (x: RawSection, other: RawSection) => x.repeat > 1 && unitLen(x) >= 4
      && (unitLen(other) >= 3 || unitLen(x) >= 2 * unitLen(other));
    // 앞쪽 조각이 그 자리에서 곧바로 되풀이된 두 줄 이상(“걷고 있네 …” 두 줄 ×2)이고 뒤가 세 줄 이상이면 역시 따로 선 구절
    const ownHead = (x: RawSection, other: RawSection) => x.repeat > 1 && unitLen(x) >= 2 && unitLen(other) >= 3;
    // 양쪽 다 그 자리에서 곧바로 되풀이된 두 줄 이상(A ×2 · B ×2)이면 각각 따로 선 구절
    const bothOwn = (x: RawSection, y: RawSection) => x.repeat > 1 && y.repeat > 1 && unitLen(x) >= 2 && unitLen(y) >= 2;
    const standalone = pairs.some(k => own(sections[k], sections[k + 1]) || own(sections[k + 1], sections[k])
      || ownHead(sections[k], sections[k + 1]) || bothOwn(sections[k], sections[k + 1]));
    if (standalone) continue;
    // 한쪽이 반복 없는 다른 연과 같은 멜로디(같은 길이·줄마다 음절 수)면 따로 선 절이다.
    // 예) 1절(반복 없음) · [2절 · 후렴] · … · [2절 · 후렴] — 2절이 1절과 같은 멜로디면 후렴과 합치지 않음
    const stanzaLike = (x: RawSection) => sections.some(t => t.group === -1 && size(t) === size(x)
      && sameMelody(lines, t.start, x.start, size(x)));
    if (pairs.some(k => stanzaLike(sections[k]) || stanzaLike(sections[k + 1]))) continue;

    // 합친 구간은 "몸통" 쪽 그룹을 따름 (한 줄짜리가 앞에 붙은 경우엔 뒤쪽 그룹).
    // 단 한 줄짜리끼리 합칠 때는 새 번호를 줌: 같은 한 줄(후렴의 "은혜로다 주의 은혜")이 서로 다른 짝과 합쳐질 때
    // 원래 번호를 물려주면, 내용이 다른 [앞 반쪽]·[뒤 반쪽] 이 한 그룹이 되어 후렴이 쪼개진 채 남음.
    // 한쪽이 그 자리에서 곧바로 여러 번 되풀이됐으면 맞닿은 한 번 분량만 합치고 나머지는 따로 둠.
    // 예) 마지막 후렴 끝 두 줄을 세 번 더 부르는 태그: [후렴 앞부분][끝 두 줄 ×4] → [후렴][끝 두 줄 ×3]
    const group = singleA && singleB ? Math.max(...sections.map(x => x.group)) + 1 : singleA ? gb : ga;
    const heads = new Set([...pairs, ...variants]);
    const out: RawSection[] = [];
    for (let k = 0; k < sections.length; k++) {
      // 브릿지 속 인용으로 본 B 는 앞의 처음 보는 줄들과 한 구절로 합침
      if (borrowed && k === strayB[0] && sections[k].repeat === 1) { out[out.length - 1].end = sections[k].end; continue; }
      if (!heads.has(k)) { out.push({ ...sections[k] }); continue; }
      const a = sections[k], b = sections[k + 1];
      const aStart = a.end - unitLen(a), bEnd = b.start + unitLen(b);
      if (a.repeat > 1) out.push({ start: a.start, end: aStart, group: a.group, repeat: a.repeat - 1 });
      out.push({ start: aStart, end: bEnd, group, repeat: 1 });
      if (b.repeat > 1) out.push({ start: bEnd, end: b.end, group: b.group, repeat: b.repeat - 1 });
      k++;
    }
    return out;
  }
  return null;
}

// ---- 같은 멜로디 판별 (줄마다 음절 수 비교) ----
// 한국어 가사는 한 곡 안에서 줄 길이가 7~10음절 정도로 고른 경우가 많아서, 음절 수가 비슷하다는 것만으로는
// 우연히 맞는 일이 잦다. 그래서 그 곡의 서로 다른 두 줄을 아무렇게나 골랐을 때 음절 수 차이가 이만큼 작을 확률을
// 줄마다 구해 곱하고(우연히 맞을 확률), 그 값이 충분히 작을 때만 같은 멜로디로 인정함.
// 줄 길이가 들쭉날쭉한 곡은 쉽게, 고른 곡은 어렵게 인정되는 셈 — 판단이 안 서면 원래 규칙(위치)을 따름.
const CHANCE_LIMIT = 0.01;
const closenessCache = new WeakMap<Line[], number[]>();

/** closeness[d] = 이 곡의 서로 다른 두 줄을 골랐을 때 음절 수 차이가 d 이하일 확률 */
function closeness(lines: Line[]): number[] {
  const hit = closenessCache.get(lines);
  if (hit) return hit;
  const seen = new Set<string>();
  const syl: number[] = [];
  for (const l of lines) if (!seen.has(l.norm)) { seen.add(l.norm); syl.push(l.syl); }
  const max = Math.max(1, ...syl);
  const counts = new Array<number>(max + 1).fill(0);
  let pairs = 0;
  for (let i = 0; i < syl.length; i++) {
    for (let j = i + 1; j < syl.length; j++) { counts[Math.abs(syl[i] - syl[j])]++; pairs++; }
  }
  const cdf: number[] = [];
  let acc = 0;
  for (let d = 0; d <= max; d++) { acc += counts[d]; cdf.push(pairs ? acc / pairs : 1); }
  closenessCache.set(lines, cdf);
  return cdf;
}

// 두 구간 [a, a+len) · [b, b+len) 의 줄마다 음절 수가 이만큼 비슷할 "우연 확률" (작을수록 같은 멜로디일 가능성이 큼).
// 3줄 미만이거나 어느 한 줄이라도 ±2음절(긴 줄은 25%)을 넘게 다르면 1
function melodyChance(lines: Line[], a: number, b: number, len: number): number {
  if (len < 3) return 1;
  const cdf = closeness(lines);
  let chance = 1;
  for (let i = 0; i < len; i++) {
    const x = lines[a + i].syl, y = lines[b + i].syl;
    const d = Math.abs(x - y);
    if (d > Math.max(2, Math.round(Math.max(x, y) * 0.25))) return 1;
    chance *= Math.max(0.05, cdf[Math.min(d, cdf.length - 1)]);
  }
  return chance;
}

/** 두 구간이 같은 멜로디로 부르는 절처럼 보이는지 (우연 확률이 CHANCE_LIMIT 이하) */
const sameMelody = (lines: Line[], a: number, b: number, len: number): boolean =>
  melodyChance(lines, a, b, len) <= CHANCE_LIMIT;

/**
 * 같은 멜로디의 다른 절인지. sameMelody 에 더해, 줄마다 음절 수가 고르게 비슷한 곡이라 음절만으로는 확신이 안 서도
 * 첫 줄이 같은 말(네 글자 이상)로 시작하면("주 사랑이 나를 숨쉬게 해" / "주 사랑이 나를 이끄시네") 기준을 늦춰 같은 절로 봄
 */
function sameVerse(lines: Line[], a: number, b: number, len: number): boolean {
  if (sameMelody(lines, a, b, len)) return true;
  const x = lines[a].norm, y = lines[b].norm;
  let k = 0;
  while (k < x.length && x[k] === y[k]) k++;
  return k >= 4 && x !== y && melodyChance(lines, a, b, len) <= CHANCE_LIMIT * 20;
}

// 빈 줄 없이 길게 이어진 반복 없는 구간을, 같은 멜로디가 되풀이되는 길이(주기)로 나눔.
// 예) 1절·2절이 빈 줄 없이 붙어 있으면 줄마다 음절 수가 4줄 주기로 되풀이되므로 4줄씩 자름.
// 주기는 흔한 절 길이(4~8줄)부터 찾고, 없으면 3줄. 마지막에 한 줄만 남으면 앞 조각에 붙임.
// 6줄짜리 절이 3줄씩 우연히 맞아 잘리지 않도록 8줄 이상인 구간만 보고, 3줄 주기는 세 번 이어서 맞아야 인정.
// 가사에 빈 줄이 제대로 들어 있으면 빈 줄 없는 긴 구간도 일부러 한 연으로 둔 것일 수 있으므로,
// 빈 줄로 따로 떨어진 다른 절 중에 같은 멜로디·같은 길이인 것이 있거나, 두 조각이 아주 확실히 같은 멜로디일 때만
// (우연 확률이 기준의 1/10 이하) 자름.
// 반복 구절도 한 번 분량 안에 같은 멜로디가 아주 확실히 두 번 들어 있으면(1절·2절을 늘 붙여 부르는 곡) 모든 등장을
// 같은 자리에서 자르고, 앞뒤 조각을 각각 새 반복 그룹으로 만듦
function splitStanzas(sections: RawSection[], lines: Line[]): RawSection[] {
  const breaks = lines.filter((l, k) => k > 0 && l.breakBefore).length;
  const reliable = breaks >= 2;
  const periodOf = (s: RawSection, size: number): number => {
    const cands = [4, 5, 6, 7, 8, 3];
    for (let p = 9; p * 2 <= size; p++) cands.push(p);
    const fits = (p: number): boolean => {
      const need = p === 3 ? 2 : 1; // 맞아야 하는 이웃 쌍 수
      if (p * (need + 1) > size) return false;
      let chance = 0; // 이웃 쌍 중 가장 덜 확실한 쪽
      for (let r = 0; r < need; r++) chance = Math.max(chance, melodyChance(lines, s.start + r * p, s.start + (r + 1) * p, p));
      if (chance > CHANCE_LIMIT) return false;
      if (s.group !== -1 || reliable) {
        if (chance <= CHANCE_LIMIT / 10) return true;
        if (s.group !== -1) return false;
        return sections.some(t => t !== s && t.group === -1 && t.end - t.start === p
          && (sameMelody(lines, t.start, s.start, p) || sameMelody(lines, t.start, s.start + p, p)));
      }
      return true;
    };
    return cands.find(fits) ?? 0;
  };
  // 반복 그룹마다 한 번 분량 안의 주기 (모든 등장이 같은 길이일 때만).
  // 주기가 없더라도 앞부분이 반복 없는 다른 연과 같은 멜로디면 그 길이에서 한 번 자름 (prefix).
  // 예) 1절(반복 없음) 뒤로 [2절+후렴] 이 통째로 두 번 나오면, 2절이 1절과 같은 멜로디이므로 2절 | 후렴으로 나눔
  const groupPeriod = new Map<number, number>();
  const groupPrefix = new Map<number, number>();
  for (const s of sections) {
    if (s.group === -1 || groupPeriod.has(s.group)) continue;
    const occ = sections.filter(t => t.group === s.group);
    const len = (s.end - s.start) / s.repeat;
    const same = occ.every(t => (t.end - t.start) / t.repeat === len);
    const ok = len >= 6 && same;
    const period = ok && len >= 8 && occ.every(t => t.repeat === 1) ? periodOf(s, len) : 0;
    groupPeriod.set(s.group, period);
    if (ok && !period) {
      const ref = sections.find(t => t.group === -1 && t.end - t.start >= 3 && t.end - t.start <= len - 3
        && sameVerse(lines, t.start, s.start, t.end - t.start));
      if (ref) groupPrefix.set(s.group, ref.end - ref.start);
    }
  }
  let nextId = Math.max(-1, ...sections.map(t => t.group)) + 1;
  const pieceId = new Map<string, number>();
  const out: RawSection[] = [];
  for (const s of sections) {
    const size = s.end - s.start;
    const idOf = (k: number): number => {
      if (s.group === -1) return -1;
      const key = `${s.group}:${k}`;
      if (!pieceId.has(key)) pieceId.set(key, nextId++);
      return pieceId.get(key)!;
    };
    const prefix = s.group === -1 ? 0 : groupPrefix.get(s.group) ?? 0;
    if (prefix) {
      const unit = size / s.repeat; // 곧바로 되풀이된 구간(×N)은 한 번 분량마다 자름
      for (let u = s.start; u < s.end; u += unit) {
        out.push({ start: u, end: u + prefix, group: idOf(0), repeat: 1 });
        out.push({ start: u + prefix, end: u + unit, group: idOf(1), repeat: 1 });
      }
      continue;
    }
    const period = s.group === -1 ? (size >= 8 ? periodOf(s, size) : 0) : groupPeriod.get(s.group) ?? 0;
    if (!period && s.group === -1 && size >= 7) {
      // 주기가 없는 반복 없는 긴 덩어리라도, 앞부분이 앞에서 되풀이된 절(반복 그룹)과 같은 멜로디면 그 길이에서 한 번 자름.
      // 예) 절 · 후렴을 세 번 부른 뒤 같은 멜로디의 새 4절 가사에 브릿지가 빈 줄 없이 이어짐 → 4절 | 브릿지
      const ref = sections.find(t => t.group !== -1 && t.end <= s.start && t.repeat === 1 && t.end - t.start >= 4
        && t.end - t.start <= size - 3 && sameMelody(lines, t.start, s.start, t.end - t.start));
      if (ref) {
        const cut = s.start + ref.end - ref.start;
        out.push({ ...s, end: cut }, { ...s, start: cut });
        continue;
      }
    }
    if (!period && s.group === -1 && size >= 6) {
      // 반복 없는 덩어리 안에서, 앞의 다른 연을 여는 줄과 같은 말(네 글자 이상)로 시작하는 줄이 있으면 그 앞에서 자름.
      // 예) 1연 "참 아름다운 곳이라 …" · [2연 … "참 아름다워라 …"] → 2연 | 3연 (빈 줄 없이 붙은 새 연이 1연처럼 시작)
      // (덩어리 자신의 첫 줄과 닮은 줄은 연 안의 대구일 수 있어 보지 않음)
      const head4 = (k: number) => lines[k].norm.slice(0, 4);
      const opener = new Set(sections.filter(t => t.end <= s.start).map(t => head4(t.start)).filter(h => h.length === 4));
      const cut = Array.from({ length: size - 5 }, (_, i) => s.start + 3 + i)
        .find(k => opener.has(head4(k)) && head4(k) !== head4(s.start) && lines[k].norm !== lines[s.start].norm);
      if (cut !== undefined) { out.push({ ...s, end: cut }, { ...s, start: cut }); continue; }
    }
    if (!period) { out.push(s); continue; }
    let st = s.start, k = 0;
    while (s.end - st - period >= 2) { // 한 줄만 남으면 끝 조각에 붙여 둠
      out.push({ start: st, end: st + period, group: idOf(k++), repeat: 1 });
      st += period;
    }
    out.push({ start: st, end: s.end, group: idOf(k), repeat: 1 });
  }
  return out;
}

// 곡 맨 끝에 한 줄만 남았고 빈 줄 없이 반복 구간(후렴 등) 바로 뒤에 붙어 있으면, 그 반복 구간의 끝줄로 붙임.
// 마지막 후렴의 끝줄만 새로 바꿔 부르는 경우. 단, 곡의 다른 줄을 되풀이하는 줄이면
// (끝줄 한 번 더 부르기 같은 태그) 따로 두어 Outro 가 되게 함
function absorbTrailingLine(sections: RawSection[], lines: Line[], ssm: Float32Array[], opt: SegmentOptions): RawSection[] {
  const n = sections.length;
  const s = sections[n - 1], prev = sections[n - 2];
  if (!prev || s.group !== -1 || s.end - s.start !== 1 || prev.group === -1 || lines[s.start].breakBefore) return sections;
  const k = s.start;
  if (ssm[k].some((v, j) => j !== k && v >= opt.threshold)) return sections;
  if (lines.slice(prev.start, prev.end).some(l => l.norm.length > lines[k].norm.length && l.norm.endsWith(lines[k].norm))) {
    return sections; // 앞 줄의 끝부분을 한 번 더 부르는 메아리 → Outro
  }
  return [...sections.slice(0, n - 2), { ...prev, end: s.end, repeat: 1 }];
}

// 조각 정리 순서: 자투리 흡수 → 연 끝줄 붙이기 → (붙어 다니는 조각 합치기 ↔ 연속 반복 접기) 를 더 바뀌지 않을 때까지
//  → 끝에 남은 한 줄 → 빈 줄 없이 붙은 절 나누기
// 한 줄짜리 반복 그룹 안에 글자가 거의 같은 서로 다른 두 줄이 섞여 있으면("주의 이름 높이며" ×4 · "주의 이름 높이리" ×5)
// 두 줄이 한 그룹으로 묶여 구절이 그 줄에서 잘림. 똑같은 줄끼리 두 번 이상씩 나오는 무리가 둘 이상이면 무리마다 그룹을 나눔
function splitLookalikeGroups(sections: RawSection[], lines: Line[]): RawSection[] {
  let nextId = Math.max(-1, ...sections.map(t => t.group)) + 1;
  const newId = new Map<string, number>();
  const out = sections.map(t => ({ ...t }));
  for (const g of new Set(sections.filter(t => t.group !== -1).map(t => t.group))) {
    const occ = out.filter(t => t.group === g);
    if (occ.some(t => t.end - t.start !== 1 || t.repeat !== 1)) continue;
    const byText = new Map<string, RawSection[]>();
    for (const t of occ) byText.set(lines[t.start].norm, [...(byText.get(lines[t.start].norm) ?? []), t]);
    const clusters = [...byText.values()];
    if (clusters.length < 2 || clusters.some(c => c.length < 2)) continue;
    // 한 무리는 늘 같은 구절 바로 앞에만 나오고(그 구절의 첫 줄), 다른 무리는 그 앞에 한 번도 안 올 때만
    const nextOf = (t: RawSection) => out[out.indexOf(t) + 1]?.group ?? -1;
    const leads = clusters.some(c => {
      const n = nextOf(c[0]);
      return n !== -1 && n !== g && c.every(t => nextOf(t) === n)
        && clusters.every(o => o === c || o.every(t => nextOf(t) !== n));
    });
    if (!leads) continue;
    clusters.slice(1).forEach((c, k) => {
      const key = `${g}:${k}`;
      if (!newId.has(key)) newId.set(key, nextId++);
      c.forEach(t => { t.group = newId.get(key)!; });
    });
  }
  return out;
}

function tidySections(sections: RawSection[], lines: Line[], ssm: Float32Array[], opt: SegmentOptions): RawSection[] {
  let cur = stickLoneLines(absorbOrphans(splitLookalikeGroups(sections, lines), lines), lines);
  for (let guard = 0; guard < 500; guard++) {
    const merged = mergeCompanions(cur, lines);
    if (merged) { cur = merged; continue; }
    const collapsed = collapseRepeats(cur, ssm, opt);
    if (collapsed.length === cur.length) break;
    cur = collapsed;
  }
  cur = collapseRepeats(mergeRecurringRuns(pairAlternatingHalves(cur, ssm, opt)), ssm, opt);
  return realignRepeatPhase(pairShortStanzas(mergeVerseOpeners(splitStanzas(absorbTrailingLine(absorbStanzaTails(mergeCutStanzas(dissolveStanzaHeads(cur, lines), lines), lines), lines, ssm, opt), lines), lines)), lines, ssm, opt);
}

// 후렴 첫 줄이 매번 조금씩 다르면("그래도 …" / "오 나의 …") 반복 블록이 한 줄 늦게 시작해
// 각 반복의 마지막 줄이 실은 다음 반복의 첫 줄인 상태로 잡힘. 반복 구절 바로 앞 줄(빈 줄 없이 이어짐)이
// 반복 단위의 마지막 줄과 닮았고 뒤에 같은 그룹의 한 줄 모자란 조각이 이어지면, 구절 전체를 한 줄 앞당김
function realignRepeatPhase(sections: RawSection[], lines: Line[], ssm: Float32Array[], opt: SegmentOptions): RawSection[] {
  const out = sections.map(s => ({ ...s }));
  for (let i = 1; i + 1 < out.length; i++) {
    const p = out[i - 1], s = out[i], n = out[i + 1];
    if (s.group === -1 || s.repeat < 2 || p.group !== -1 || p.end - p.start < 2) continue;
    const unit = (s.end - s.start) / s.repeat;
    if (unit < 3 || !Number.isInteger(unit) || lines[s.start].breakBefore || lines[s.end].breakBefore) continue;
    if (n.group !== s.group || n.repeat !== 1 || n.end - n.start !== unit - 1) continue;
    if (ssm[s.start - 1][s.start + unit - 1] < softThreshold(opt)) continue;
    p.end--; s.start--; s.end--; n.start--;
  }
  return out;
}

// 2절이 1절과 같은 첫 한두 줄로 시작하고 나머지는 가사가 다르면, 그 첫 줄들만 반복 그룹으로 떨어져 나와 절이 둘로 잘림.
// 곡 첫머리에서 시작하는 두 줄 이하 그룹이 매번 반복 없는 세 줄 이상 구절 바로 앞에만(빈 줄 없이) 나오면 그 구절에 붙임
function mergeVerseOpeners(sections: RawSection[], lines: Line[]): RawSection[] {
  const g = sections[0]?.group;
  if (g === undefined || g === -1) return sections;
  const at = sections.flatMap((s, i) => (s.group === g ? [i] : []));
  const size = (x: RawSection) => x.end - x.start;
  const ok = at.length >= 2 && at.every(i => {
    const s = sections[i], t = sections[i + 1];
    return s.repeat === 1 && size(s) <= 2 && !!t && t.group === -1 && t.repeat === 1 && size(t) >= 3 && !lines[t.start].breakBefore;
  });
  if (!ok) return sections;
  const out: RawSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (at.includes(i)) { out.push({ start: sections[i].start, end: sections[i + 1].end, group: -1, repeat: 1 }); i++; }
    else out.push(sections[i]);
  }
  return out;
}

// 빈 줄을 두 줄마다 넣은 가사: 반복 없는 두 줄짜리 조각이 셋 이상 잇따르면 절 하나가 여러 조각으로 잘린 것.
// 두 조각씩 묶어 네 줄 절로 만듦 (홀수로 남는 끝 조각은 그대로)
function pairShortStanzas(sections: RawSection[]): RawSection[] {
  const short = (s?: RawSection) => !!s && s.group === -1 && s.repeat === 1 && s.end - s.start === 2;
  const out: RawSection[] = [];
  for (let i = 0; i < sections.length;) {
    let j = i;
    while (short(sections[j])) j++;
    if (j - i < 3) { out.push(sections[i]); i++; continue; }
    for (let k = i; k < j; k += 2) {
      out.push(k + 1 < j ? { start: sections[k].start, end: sections[k + 1].end, group: -1, repeat: 1 } : sections[k]);
    }
    i = j;
  }
  return out;
}

// 후렴 안에서 한 소절이 되풀이되면("예배합니다 / 찬양합니다 / 셋째 줄 A" + "예배합니다 / 찬양합니다 / 셋째 줄 B")
// 후렴이 [X][Y][X][Z] 처럼 여러 조각으로 잘림. 이런 조각 순서(안에 같은 조각이 두 번 이상 들어 있음)가 곡에서 두 번 이상 나오고
// 그 조각들이 이 순서 밖에서는 한 번도 나오지 않으면, 순서마다 한 구절로 합침
function mergeRecurringRuns(sections: RawSection[]): RawSection[] {
  for (let k = 6; k >= 3; k--) {
    for (let i = 0; i + k <= sections.length; i++) {
      const run = sections.slice(i, i + k);
      if (run.some(s => s.group === -1 || s.repeat !== 1)) continue;
      const key = run.map(s => s.group);
      const groups = new Set(key);
      if (groups.size === key.length || groups.size < 2) continue;
      const at: number[] = [];
      for (let j = 0; j + k <= sections.length;) {
        if (sections.slice(j, j + k).every((s, r) => s.group === key[r] && s.repeat === 1)) { at.push(j); j += k; } else j++;
      }
      const inside = sections.filter(s => groups.has(s.group)).length;
      if (at.length < 2 || inside !== at.length * k) continue;
      const g = Math.max(...sections.map(s => s.group)) + 1;
      const out: RawSection[] = [];
      for (let j = 0; j < sections.length;) {
        if (at.includes(j)) { out.push({ start: sections[j].start, end: sections[j + k - 1].end, group: g, repeat: 1 }); j += k; }
        else out.push(sections[j++]);
      }
      return mergeRecurringRuns(out);
    }
  }
  return sections;
}

// 후렴이 비슷한 두 반쪽으로 된 경우("주님 감사해요 ×2 / 셋째 줄 A" + "주님 감사해요 ×2 / 셋째 줄 B"): 두 반쪽이 같은 그룹으로
// 잡히지만 셋째 줄이 달라 접히지 않고 3줄씩 따로 남음. 같은 그룹이 늘 [반쪽 A][반쪽 B] 짝으로만 이어서 나오면 한 구절로 합침
function pairAlternatingHalves(sections: RawSection[], ssm: Float32Array[], opt: SegmentOptions): RawSection[] {
  const same = (a: RawSection, b: RawSection) => a.end - a.start === b.end - b.start
    && Array.from({ length: a.end - a.start }, (_, i) => ssm[a.start + i][b.start + i] >= opt.threshold).every(Boolean);
  let out = sections;
  for (const g of new Set(sections.filter(s => s.group !== -1).map(s => s.group))) {
    const at = out.flatMap((s, i) => (s.group === g ? [i] : []));
    if (at.length < 4 || at.length % 2 || at.some(i => out[i].repeat !== 1)) continue;
    // 짝마다 바로 붙어 있고, 짝 안의 두 반쪽은 서로 다르며, 모든 짝의 앞쪽끼리 · 뒤쪽끼리는 같아야 함
    let ok = true;
    for (let p = 0; p < at.length && ok; p += 2) {
      const a = out[at[p]], b = out[at[p + 1]];
      ok = at[p + 1] === at[p] + 1 && !same(a, b) && same(a, out[at[0]]) && same(b, out[at[1]]);
    }
    if (!ok) continue;
    const firsts = new Set(at.filter((_, p) => p % 2 === 0));
    const next: RawSection[] = [];
    for (let i = 0; i < out.length; i++) {
      if (firsts.has(i)) { next.push({ start: out[i].start, end: out[i + 1].end, group: g, repeat: 1 }); i++; }
      else next.push(out[i]);
    }
    out = next;
  }
  return out;
}

// 반복 구절 바로 뒤에 빈 줄 없이 붙은 처음 보는 한두 줄이 그 연을 끝내면, 반복 구절의 끝을 바꿔 부른 것으로 보고 붙임.
// 예) 마지막 후렴: "그 생명 내 …" 세 줄 + "믿음의 닻 주 …" / "주께 붙들려 …" (원래 끝줄 대신 새 두 줄)
function absorbStanzaTails(sections: RawSection[], lines: Line[]): RawSection[] {
  if (lines.filter((l, k) => k > 0 && l.breakBefore).length < 2) return mergeVerseTails(sections);
  sections = mergeStanzaTails(sections, lines);
  const brk = (i: number) => i === 0 || i >= lines.length || lines[i].breakBefore;
  const out: RawSection[] = [];
  for (const s of sections) {
    const prev = out[out.length - 1];
    const size = s.end - s.start;
    // 앞 구절이 같은 그룹의 다른 자리보다 짧을 때만(끝줄을 새 줄로 바꿔 부른 경우) — 온전한 후렴 뒤에 빈 줄만 빠진
    // 브릿지까지 후렴에 붙이지 않게
    const full = Math.max(...sections.filter(t => t.group === prev?.group).map(t => (t.end - t.start) / t.repeat));
    if (prev && s.group === -1 && prev.group !== -1 && prev.repeat === 1 && !brk(s.start) && brk(s.end)
      && size <= 2 && size < prev.end - prev.start && prev.end - prev.start < full) {
      prev.end = s.end;
      continue;
    }
    // 찬송가처럼 연 끝 한두 줄을 곧바로 한 번 더 부르는 경우(“무슨 일을 만나든지 / 만사형통하리라” ×2): 연 첫머리부터
    // 반복 없이 이어지다 같은 연 안에서 끝줄들만 되풀이하고 연이 끝나면 그 되풀이까지 한 연으로 봄
    const unit = (s.end - s.start) / s.repeat;
    if (prev && prev.group === -1 && brk(prev.start) && s.group !== -1 && s.repeat === 2 && unit <= 2
      && !brk(s.start) && brk(s.end) && prev.end - prev.start >= unit) {
      prev.end = s.end;
      continue;
    }
    out.push({ ...s });
  }
  return mergeVerseTails(out);
}

// 절마다 끝 한두 줄만 같은 곡(“… / 살아가는 그 은혜 / 얼마나 크고 아름다운지”): 같은 끝줄이 반복으로 잡혀
// [다른 앞줄][같은 끝줄] 로 쪼개짐. [앞줄 A][끝줄][앞줄 B][끝줄] 처럼 절이 연달아 두 번 나오는 자리가 있고,
// 끝줄이 나오는 곳마다 바로 앞이 같은 길이의 반복 없는 앞줄이면 앞줄과 끝줄을 한 절로 붙임.
// (프리코러스는 늘 후렴으로 넘어가므로 [절][프리][절][프리] 가 연달아 나오지 않음)
function mergeVerseTails(sections: RawSection[]): RawSection[] {
  const size = (x: RawSection) => x.end - x.start;
  let out = sections;
  for (const g of new Set(sections.filter(s => s.group !== -1).map(s => s.group))) {
    const at = out.flatMap((s, i) => (s.group === g ? [i] : []));
    if (at.length < 2 || at[0] === 0 || at.some(i => out[i].repeat !== 1)) continue;
    const heads = at.map(i => out[i - 1]);
    const hl = size(heads[0]);
    if (heads.some(h => h.group !== -1 || size(h) !== hl) || at.some(i => size(out[i]) > hl)) continue;
    // 끝줄 그룹이 곡에서 가장 많이 불리는 구절이면 후렴이다(절 · 후렴 · 절 · 후렴). 더 크게 반복되는 다른 구절이 있을 때만
    const lines = (id: number) => out.filter(s => s.group === id).reduce((n, s) => n + size(s), 0);
    const mine = lines(g);
    if (![...new Set(out.map(s => s.group))].some(id => id !== -1 && id !== g && lines(id) > mine)) continue;
    // 연달아 두 절: 끝줄 바로 뒤에 같은 길이의 반복 없는 앞줄, 그 뒤에 다시 이 끝줄
    if (!at.some(i => out[i + 1]?.group === -1 && size(out[i + 1]) === hl && out[i + 2]?.group === g)) continue;
    const next: RawSection[] = [];
    for (let i = 0; i < out.length; i++) {
      if (at.includes(i + 1)) { next.push({ start: out[i].start, end: out[i + 1].end, group: -1, repeat: 1 }); i++; }
      else next.push(out[i]);
    }
    out = next;
  }
  return out;
}

// 빈 줄로 연을 나눈 가사에서, 절마다 연 끝에 같은 한두 줄이 빈 줄 없이 붙어 있으면(“… / 성령 그분이 계시네 / 나와 함께 하시네”)
// 그 줄들은 프리코러스가 아니라 절의 끝. 그 그룹이 나오는 자리마다 연 첫머리부터 이어진 앞 구절 바로 뒤, 같은 연 안에서
// 연을 끝내고, 절이 연달아 두 번 나오는 자리([절 A + 끝줄][절 B + 끝줄])가 있을 때만 붙임
function mergeStanzaTails(sections: RawSection[], lines: Line[]): RawSection[] {
  const brk = (i: number) => i === 0 || i >= lines.length || lines[i].breakBefore;
  const size = (x: RawSection) => x.end - x.start;
  let out = sections;
  for (const g of new Set(sections.filter(s => s.group !== -1).map(s => s.group))) {
    const at = out.flatMap((s, i) => (s.group === g ? [i] : []));
    if (at.length < 2 || at[0] === 0 || at.some(i => out[i].repeat !== 1 || size(out[i]) > 2)) continue;
    const ok = at.every(i => {
      const h = out[i - 1], t = out[i];
      return h.group !== g && h.repeat === 1 && size(h) > size(t) && brk(h.start) && !brk(t.start) && brk(t.end);
    });
    if (!ok || !at.some(i => out[i + 2]?.group === g && out[i + 1].group !== g)) continue;
    const next: RawSection[] = [];
    for (let i = 0; i < out.length; i++) {
      if (at.includes(i + 1)) { next.push({ start: out[i].start, end: out[i + 1].end, group: out[i].group, repeat: 1 }); i++; }
      else next.push(out[i]);
    }
    out = next;
  }
  return out;
}

// 찬송가처럼 절마다 첫 줄(또는 첫 두 줄)만 같고("찬양하라 복되신 구세주 예수 …") 나머지가 다른 연에서, 그 첫 줄만
// 반복으로 잡혀 연이 [첫 줄][나머지] 로 쪼개지면 다시 한 연으로 붙임 (나머지가 첫 줄들보다 짧지 않을 때). 그 그룹이 나오는 자리가 모두 연의 첫 줄이고
// 바로 뒤가 같은 연 안의 반복 없는 줄들일 때만 (후렴 첫 줄 등 다른 쓰임이 있으면 그대로 둠)
function dissolveStanzaHeads(sections: RawSection[], lines: Line[]): RawSection[] {
  if (lines.filter((l, k) => k > 0 && l.breakBefore).length < 2) return sections;
  const brk = (i: number) => i === 0 || i >= lines.length || lines[i].breakBefore;
  const ids = new Set(sections.filter(s => s.group !== -1).map(s => s.group));
  let out = sections;
  for (const g of ids) {
    const at = out.flatMap((s, i) => (s.group === g ? [i] : []));
    const ok = at.length >= 2 && at.every(i => {
      const s = out[i], nx = out[i + 1];
      return s.repeat === 1 && s.end - s.start <= 2 && brk(s.start) && nx && nx.group === -1 && nx.end - nx.start >= s.end - s.start
        && !brk(nx.start) && brk(nx.end);
    });
    if (!ok) continue;
    const next: RawSection[] = [];
    for (let i = 0; i < out.length; i++) {
      if (at.includes(i)) { next.push({ start: out[i].start, end: out[i + 1].end, group: -1, repeat: 1 }); i++; }
      else next.push(out[i]);
    }
    out = next;
  }
  return out;
}

// 연(빈 줄로 나뉜 덩어리) 한가운데를 자른 조각들이 늘 같은 순서로 함께 다니면 하나로 합침.
// 예) 절이 같은 두 줄로 시작하고 끝나면("내 안에 가장 귀한 것 / 예수를 앎이라" … 같은 두 줄) 그 두 줄이 따로 반복으로
// 잡혀 [두 줄][가운데 넉 줄][두 줄] 로 쪼개지는데, 이 순서 그대로 연 경계에 맞춰 두 번 이상 나오고 각 조각이
// 그 밖에서는 나오지 않으면 한 절이다
function mergeCutStanzas(sections: RawSection[], lines: Line[]): RawSection[] {
  if (lines.filter((l, k) => k > 0 && l.breakBefore).length < 2) return sections; // 빈 줄을 믿을 수 없는 가사
  const brk = (i: number) => i === 0 || i >= lines.length || lines[i].breakBefore;
  const keyOf = (j: number, len: number) => sections.slice(j, j + len).map(s => `${s.group}:${s.end - s.start}`).join(',');
  for (let len = Math.min(6, sections.length); len >= 2; len--) {
    for (let k = 0; k + len <= sections.length; k++) {
      const seq = sections.slice(k, k + len);
      if (seq.some(s => s.group === -1 || s.repeat > 1)) continue;
      if (seq.slice(1).every(s => brk(s.start))) continue; // 모두 빈 줄에서 나뉨 = 일부러 나눈 연
      const key = keyOf(k, len);
      const hits: number[] = [];
      for (let j = 0; j + len <= sections.length; j++) if (keyOf(j, len) === key) { hits.push(j); j += len - 1; }
      if (hits.length < 2 || !hits.every(j => brk(sections[j].start) && brk(sections[j + len - 1].end))) continue;
      const groups = new Set(seq.map(s => s.group));
      const covered = new Set(hits.flatMap(j => Array.from({ length: len }, (_, i) => j + i)));
      if (sections.some((s, i) => groups.has(s.group) && !covered.has(i))) continue;
      const group = Math.max(...sections.map(s => s.group)) + 1;
      const out: RawSection[] = [];
      for (let i = 0; i < sections.length; i++) {
        if (hits.includes(i)) {
          out.push({ start: sections[i].start, end: sections[i + len - 1].end, group, repeat: 1 });
          i += len - 1;
        } else out.push(sections[i]);
      }
      return out;
    }
  }
  return sections;
}

// 제목에서 괄호 앞부분만 정규화해서 씀. 예) "은혜 (Feat. …)" → "은혜". 두 글자 미만이면 쓰지 않음
function titleKey(title: string | undefined): string {
  const key = normalize(String(title ?? '').split(/[(\[（]/)[0]);
  return key.length >= 2 ? key : '';
}

// 정리가 끝난 섹션으로 반복 그룹을 다시 세고, 많이 차지하는 순서로 id 를 매김
function regroup(sections: RawSection[], lines: Line[], title: string): Group[] {
  const byId = new Map<number, RawSection[]>();
  for (const s of sections) {
    if (s.group === -1) continue;
    const list = byId.get(s.group);
    if (list) list.push(s); else byId.set(s.group, [s]);
  }
  const groups: Group[] = [];
  for (const occ of byId.values()) {
    // 그룹이 한 번만 남았고 연속 반복도 없다면 더는 "반복 구간"이 아님
    if (occ.length === 1 && occ[0].repeat === 1) { occ[0].group = -1; continue; }
    const counts = new Map<number, number>();
    let len = 0, best = 0, score = 0;
    for (const s of occ) {
      const unit = (s.end - s.start) / s.repeat;
      const c = (counts.get(unit) || 0) + s.repeat;
      counts.set(unit, c);
      if (c > best) { best = c; len = unit; }
      score += s.end - s.start;
    }
    groups.push({ id: -1, occ, len, score });
  }
  // 후렴 후보 순서: 곡의 더 많은 자리에 나오는 그룹이 먼저 (후렴 = 가장 자주 돌아오는 구절).
  // 한 자리에서만 곧바로 되풀이되는 그룹(브릿지 ×4 등)이나, 1절을 통째로 한 번 더 부른 12줄짜리 절은
  // 줄을 많이 차지해도 후렴이 아님. 자리 수가 같으면 곡을 여는 구절이 아닌 쪽(곡은 대개 절로 시작하고,
  // 절을 두 번씩 부르면 줄 수로는 절이 앞설 수 있음), 그다음 제목이 들어 있는 쪽(곡을 여는 절에 제목이 있는
  // 경우는 앞 조건에서 걸러짐), 차지하는 줄 수, 그것도 같으면 처음 등장이 늦은 쪽(후렴은 보통 벌스 뒤)
  // 반복 없는 첫 절의 첫 줄이 제목으로 시작하고 그 줄이 다시 안 나오면(“네 안에 착한 일을 …”) 제목은 절 첫머리를 딴 것이라
  // 후렴 단서가 못 됨 (첫 줄이 후렴 첫 줄로 다시 나오는 곡은 제외)
  const titleOpensVerse = !!title && sections[0]?.group === -1 && lines[0]?.norm.startsWith(title)
    && !lines.some((l, i) => i > 0 && l.norm === lines[0].norm);
  const hasTitle = (g: Group): number => {
    if (!title || titleOpensVerse) return 0;
    const o = g.occ[0];
    return lines.slice(o.start, o.end).some(l => l.norm.includes(title)) ? 1 : 0;
  };
  const opens = (g: Group): number => (g.occ[0].start === 0 ? 1 : 0);
  // 여러 자리에 돌아오는 후보끼리는 차지하는 줄 수가 비슷할 때(1.5배 안)만 제목을 단서로 씀 — 제목이 든 3줄짜리
  // 프리코러스가 25줄 넘게 불리는 후렴을 이기지 않게. 한 자리에서만 되풀이되는 후보끼리는 제목이 더 믿을 만함
  const close = (x: Group, y: Group) => x.occ.length < 2
    || Math.max(x.score, y.score) <= 1.5 * Math.min(x.score, y.score);
  groups.sort((x, y) => y.occ.length - x.occ.length || opens(x) - opens(y)
    || (close(x, y) ? hasTitle(y) - hasTitle(x) : 0) || y.score - x.score
    || y.occ[0].start - x.occ[0].start);
  // 1등이 곡을 여는 구절(첫 연의 일부)이고, 자리가 하나 적을 뿐 줄은 같거나 더 많이 차지하는 다음 후보가 있으면 그쪽이 후렴.
  // 예) 1절 첫 세 줄("주님의 마음 있는 곳 …")이 끝에서도 되풀이되어 자리 수로는 앞서지만, 실제 후렴은 6줄 × 3번
  if (groups.length > 1 && opens(groups[0]) && !opens(groups[1])
    && groups[1].occ.length >= groups[0].occ.length - 1 && groups[1].score >= groups[0].score) {
    [groups[0], groups[1]] = [groups[1], groups[0]];
  }
  // 1등이 두 줄 이하의 짧은 후크("예수의 보혈 / 그것뿐일세")라 여러 자리에 끼어 있을 뿐이고, 4줄 이상인 구절이 두 자리 넘게
  // 나오며 줄은 같거나 더 많이 차지하고, 그 구절이 후크의 끝줄로 끝나면(후크 = 후렴 끝 한 마디를 절 끝에도 붙여 부른 것)
  // 그 긴 구절이 후렴. (끝줄을 공유하지 않으면 두 줄 후렴 + 같은 가사로 되풀이하는 4줄 절일 수 있어 그대로 둠)
  if (groups.length > 1 && groups[0].len <= 2) {
    const hookEnd = lines[groups[0].occ[0].end - 1].norm;
    const k = groups.findIndex((g, i) => i > 0 && g.len >= 4 && g.occ.length >= 2 && g.score >= groups[0].score
      && hookEnd.length >= 3 && lines[g.occ[0].end - 1].norm.endsWith(hookEnd));
    if (k > 0) groups.unshift(...groups.splice(k, 1));
  }
  // 1등이 한 번도 그 자리에서 되풀이되지 않는데, 자리가 하나 적을 뿐 그 자리에서 거듭 불리며 줄을 두 배 넘게 차지하는
  // 후보가 있으면 그쪽이 후렴. 예) [절 A · 절 B] 를 세 번 부르는 사이 "주의 나라 주의 뜻이 …" 가 ×2, ×5 로 불림.
  // 처음 나올 때부터 두 번 불리고(첫 후렴 ×2) 1등이 두 번째로 나오기 전에 등장하면 줄 수가 같기만 해도 후렴으로 봄
  if (groups.length > 1 && groups[0].occ.every(s => s.repeat === 1)) {
    const k = groups.findIndex((g, i) => i > 0 && g.occ.length >= 2 && g.occ.length === groups[0].occ.length - 1
      && g.occ.some(s => s.repeat > 1) && (g.score >= 2 * groups[0].score || (g.occ[0].repeat > 1 && g.score >= groups[0].score && g.occ[0].start < groups[0].occ[1].start)));
    if (k > 0) groups.unshift(...groups.splice(k, 1));
    // 1등이 두 자리뿐인데, 곡 끝에서 한 자리에 세 번 넘게 몰아 부르며 줄을 두 배 넘게 차지하는 구절이 있으면 그쪽이 후렴
    // 예) 절 · "찬양해 크신 왕께 …" · 절 · "찬양해 …" · "만유의 주재 …" ×4 · 마무리
    else if (groups[0].occ.length === 2) {
      const j = groups.findIndex((g, i) => i > 0 && g.occ.length === 1 && g.occ[0].repeat >= 3
        && g.score >= 2 * groups[0].score && g.occ[0].start > groups[0].occ[1].start);
      if (j > 0) groups.unshift(...groups.splice(j, 1));
    }
  }
  // 1등이 곡을 열고, 나올 때마다 가사가 조금씩 다른데(“날마다 … 처럼” / “봄마다 … 처럼” — 1절 · 2절이 닮아 한 그룹이 됨)
  // 가사가 매번 똑같고 그 자리에서 거듭 불리는 다른 후보가 있으면 그쪽이 후렴 (절은 가사가 바뀌고 후렴은 그대로)
  if (groups.length > 1 && opens(groups[0])) {
    const text = (s: RawSection) => lines.slice(s.start, s.start + (s.end - s.start) / s.repeat).map(l => l.norm).join('|');
    const exact = (g: Group) => g.occ.every(s => text(s) === text(g.occ[0]));
    if (!exact(groups[0])) {
      const k = groups.findIndex((g, i) => i > 0 && g.occ.length >= 2 && exact(g) && !opens(g)
        && g.occ.some(s => s.repeat > 1) && 2 * g.score >= groups[0].score);
      if (k > 0) groups.unshift(...groups.splice(k, 1));
    }
  }
  // 1위 그룹(A)이 나올 때마다 빈 줄 없이 곧바로 2위 그룹(B)이 이어지고, B가 A만큼 길면(줄 수 차이 1 이하)
  // A는 후렴으로 올라가는 Pre-Chorus, B가 후렴 ([Pre-Chorus 5줄 → Chorus 4줄] 이 늘 붙어 나오는 곡)
  if (groups.length >= 2) {
    const [a, b] = groups;
    const follows = a.occ.length >= 2 && a.occ.length === b.occ.length && a.occ.every(s => s.repeat === 1)
      && a.occ.every(s => b.occ.some(t => t.start === s.end && t.repeat === 1 && lines[t.start].breakBefore))
      && b.len >= 3 && a.len - b.len <= 1 && a.len > b.len;
    if (follows) groups.unshift(...groups.splice(1, 1));
  }
  groups.forEach((g, id) => { g.id = id; g.occ.forEach(s => (s.group = id)); });
  return groups;
}

// ---------- 6. 라벨링 ----------
function labelSections(sections: RawSection[], groups: Group[], ssm: Float32Array[], lines: Line[], title = ''): LabeledSection[] {
  if (!groups.length) {
    // 반복이 없으면 전부 Verse. 단, 연이 둘뿐이고 둘째 연만 안에서 같은 줄을 되풀이하면
    // (“십자가 십자가 그 그늘 아래 …”가 두 번) 그 연은 후크를 되풀이하는 후렴
    const hooked = (s: RawSection): boolean => {
      for (let i = s.start; i < s.end; i++) for (let j = i + 1; j < s.end; j++) if (ssm[i][j] >= 0.9) return true;
      return false;
    };
    const chorus2 = sections.length === 2 && sections.every(s => s.repeat === 1 && s.end - s.start >= 4)
      && hooked(sections[1]) && !hooked(sections[0]);
    // 연이 여럿인데 곡 제목(세 글자 이상)이 마지막 연에만, 그것도 그 연의 첫 줄에 들어 있으면 그 연이 후렴
    // (후렴은 제목으로 여는 경우가 많음. 끝줄에만 제목이 있으면 곡을 맺는 한 마디일 수 있어 제외)
    const titled = title.length >= 3
      ? sections.flatMap((s, k) => (lines.slice(s.start, s.end).some(l => l.norm.includes(title)) ? [k] : [])) : [];
    // 빈 줄도 반복도 없는 한 덩어리 곡에서, 앞쪽 세 줄 이상 뒤·끝 세 줄 이상 앞의 줄이 제목으로 처음 시작하면
    // 거기서부터가 제목을 부르는 후렴 ("… 6줄 · 주님을 예배하는 것 … 4줄")
    if (sections.length === 1 && title.length >= 4) {
      const s = sections[0];
      const k = lines.findIndex((l, i) => i >= s.start + 3 && i <= s.end - 3 && l.norm.startsWith(title));
      if (k > 0 && !lines.slice(s.start, k).some(l => l.norm.includes(title)))
        return finishLabels([{ ...s, end: k }, { ...s, start: k }], ['verse', 'chorus'], lines);
    }
    const last = sections.length - 1;
    // 연의 거의 모든 줄(3/4 이상)이 같은 첫 낱말로 시작하면(“(예수) 나를 덮어주시네 / (예수) 나를 안아주시네 …”) 후크를 되풀이하는 후렴
    const anaphoric = (s: RawSection): boolean => {
      if (s.end - s.start < 5) return false;
      const heads = lines.slice(s.start, s.end).map(l => l.text.trim().split(/\s+/)[0]);
      const most = Math.max(...heads.map(h => heads.filter(x => x === h).length));
      return most * 4 >= heads.length * 3;
    };
    const parallel = (a: RawSection, b: RawSection): boolean => {
      const len = a.end - a.start;
      return len >= 3 && b.end - b.start === len && sameVerse(lines, a.start, b.start, len);
    };
    const head2 = (i: number) => lines[i].text.trim().split(/\s+/).slice(0, 2).join(' ');
    // 연 안에서 같은 줄을 한 번 더 부르는(“여호와께 돌아가자 / … / 여호와께 돌아가자 / …”) 넉 줄 이상 연은 후크를 되풀이하는 후렴.
    // (바로 잇달아 되풀이하는 줄 — 끝맺음 후크나 “A A A B” 꼴 절 — 은 제외) 곡 첫 연이 아니고 그런 연이 딱 하나일 때만
    const echoes = (s: RawSection): boolean => s.end - s.start >= 4
      && lines.slice(s.start, s.end).some((l, i, arr) => l.norm.length >= 4 && arr[i - 1]?.norm !== l.norm
        && arr.some((m, j) => j < i - 1 && m.norm === l.norm && arr[j + 1].norm !== l.norm));
    const echoAt = sections.flatMap((s, k) => (echoes(s) ? [k] : []));
    const chorusAt = chorus2 ? 1 : titled.length === 1 && titled[0] === last && last > 0
      && sections[last].end - sections[last].start >= 3 && lines[sections[last].start].norm.includes(title) ? last
      : last > 0 && anaphoric(sections[last]) && !sections.slice(0, last).some(anaphoric) ? last
      // 첫 두 연이 같은 길이·같은 멜로디의 절 짝이고 셋째 연이 길이가 다르면 그 셋째 연이 후렴.
      // 단, 뒤쪽 연이 절과 같은 말로 다시 열리면(절 첫머리가 돌아오는 후렴) 판단을 미룸
      : sections.length >= 4 && sections.every(s => s.repeat === 1) && parallel(sections[0], sections[1])
        && sections[2].end - sections[2].start !== sections[0].end - sections[0].start
        && !sections.slice(2).some(s => head2(s.start) === head2(sections[0].start)) ? 2
      : echoAt.length === 1 && echoAt[0] > 0 ? echoAt[0] : -1;
    // 맨 끝의 한 줄짜리 연(“영원히-” 같은 맺음말)은 아웃트로
    const tail = last >= 2 && sections[last].end - sections[last].start === 1 && chorusAt !== last ? last : -1;
    return finishLabels(sections, sections.map((_, k) => (k === chorusAt ? 'chorus' : k === tail ? 'outro' : 'verse')), lines);
  }
  const chorusId = groups[0].id; // 가장 많은 줄을 차지하는 반복 그룹
  const chorusIdx = sections.map((s, k) => (s.group === chorusId ? k : -1)).filter(k => k >= 0);
  const firstC = chorusIdx[0], lastC = chorusIdx[chorusIdx.length - 1];
  const chorusLines: number[] = [];
  sections.forEach(s => { if (s.group === chorusId) for (let k = s.start; k < s.end; k++) chorusLines.push(k); });

  // 후렴이 연달아 두 번 나와도 "후렴 덩어리" 1개로 셈 (브릿지 판별용)
  const chorusBlocksBefore = (k: number): number =>
    chorusIdx.filter((c, i) => c < k && chorusIdx[i - 1] !== c - 1).length;
  // [start, start+len) 이 후렴과 같은 멜로디(가사만 바꾼 후렴)인지
  const chorusMelody = (start: number, len: number): boolean => chorusIdx.some(c => {
    const t = sections[c];
    return (t.end - t.start) / t.repeat === len && sameMelody(lines, t.start, start, len);
  });

  // 다른 반복 그룹의 성격: 후렴 바로 앞 → Pre-Chorus, 바로 뒤 → Post-Chorus
  // 한 자리에서만 곧바로 되풀이되는 그룹(브릿지 ×2 등)은 반복 없는 구절처럼 위치로 판단 (groupType 에 넣지 않음)
  const groupType: Record<number, DetailedType> = {};
  // A · X · A · X · 후렴 처럼 X 뒤에 바로 앞 구절(A)이 다시 오는 자리가 있으면, X 는 후렴으로 넘어가는 다리가 아니라
  // 절의 뒷부분 (1절 = A + X 를 두 번 부른 뒤 후렴)
  const loopsBack = (id: number) => sections.some((s, k) => s.group === id && k > 0
    && sections[k + 1] && sections[k + 1].group !== chorusId && sections[k + 1].group !== -1
    && sections[k + 1].group === sections[k - 1].group);
  for (const g of groups) {
    if (g.id === chorusId) { groupType[g.id] = 'chorus'; continue; }
    if (g.occ.length === 1) continue;
    const first = g.occ[0], len = (first.end - first.start) / first.repeat;
    let before = 0, after = 0, total = 0, afterVerse = 0;
    sections.forEach((s, k) => {
      if (s.group !== g.id) return;
      total++;
      if (sections[k + 1] && sections[k + 1].group === chorusId) before++;
      if (sections[k - 1] && sections[k - 1].group === chorusId) after++;
      else if (k > 0 && sections[k - 1].group !== g.id) afterVerse++; // 자기 자신(곧바로 되풀이)은 앞 구절로 안 침
    });
    // 후렴 앞에 붙어 다니더라도 앞에 다른 구절(절)이 한 번도 없으면 — 곡 처음이나 후렴 바로 뒤에서만 나오면 —
    // 같은 가사로 되풀이하는 절이다 (A 후렴 B 후렴 … 처럼 절 가사가 매번 같은 곡)
    const firstIdx = sections.indexOf(first);
    if (chorusBlocksBefore(firstIdx) >= 2) {
      // 후렴이 두 번 나온 뒤에야 처음 나오는 그룹은 곡 후반에 새로 등장한 브릿지 (브릿지 ×2 → 후렴 → 브릿지 ×2 …).
      // 단, 후렴과 같은 멜로디에 가사만 바꾼 것이거나, 늘 후렴 바로 뒤에 붙어 나오고 그 뒤로 후렴이 다시 이어지지
      // 않으면 후렴의 일부
      const tail = after * 2 > total && before * 2 < total; // 대부분(절반 넘게) 후렴 바로 뒤
      groupType[g.id] = tail ? 'post-chorus' : chorusMelody(first.start, len) ? 'refrain' : 'bridge';
    } else if (before * 2 >= total) {
      // 앞에 나온 절(후렴이 아닌 구절)과 같은 멜로디(줄마다 음절 수)면 프리코러스가 아니라 2절을 되풀이하는 것.
      // 절 뒤에 오면서 후렴과 같은 멜로디면 가사만 바꾼 후렴의 앞부분(후렴이 두 연으로 된 곡),
      // 첫 후렴 뒤에서 처음 나오고 늘 후렴 바로 뒤에 붙으면(후렴 · 꼬리 · 후렴 …) 후렴의 꼬리
      const likeVerse = sections.some(t => t.group !== chorusId && t.end <= first.start
        && (t.end - t.start) / t.repeat === len && sameVerse(lines, t.start, first.start, len));
      // 후렴과 첫 줄이 닮았으면(“주님 여기 계시기에 …” / “주님 여기 계시기에 …”) 같은 후렴의 앞 연
      const chorusFirst = sections[chorusIdx[0]].start;
      const parallel = ssm[first.start][chorusFirst] >= softThreshold(DEFAULTS);
      // 후렴의 끝줄("… 그것뿐일세")로 끝나는 짧은 구절은 후렴으로 넘어가는 다리가 아니라 절 끝에 붙인 후렴의 메아리 → 절
      const chorusEnd = lines[sections[chorusIdx[0]].end - 1].norm;
      const echoesChorusEnd = g.len <= 2 && chorusEnd.length >= 3 && lines[first.end - 1].norm === chorusEnd;
      // (후렴으로 곡을 여는 곡에서 늘 후렴 사이에 끼는 구절은 꼬리가 아니라 절: 후렴 · X · 후렴 ×2 · X · 후렴)
      // 두 줄 이하이고 세 번 넘게 나오며 첫 등장 말고는 늘 후렴 바로 뒤에 오는(후렴 · X · 후렴 · X · 후렴) 구절은, 늘 후렴 바로 앞에 붙어도
      // 절에서 후렴으로 넘어가는 다리가 아니라 빈 줄로 떼어 적은 후렴의 앞부분
      // 곡 맨 앞에 빈 줄로 떨어진 반복 없는 한 줄("우리 함께 고백합시다")은 인트로 — 그 뒤 구절도 곡을 여는 구절로 봄
      // 빈 줄이 없어도 그 한 줄이 후렴 첫 줄을 그대로 미리 부른 것("기뻐하고 감사하라" → 절 → 후렴 "기뻐하고 감사하라 …")이면 인트로
      const introLen = sections[0].group === -1 && sections[0].end - sections[0].start === 1
        && (lines[sections[0].end]?.breakBefore || lines[sections[0].start].norm === lines[chorusFirst].norm) ? 1 : 0;
      const chorusHeadPart = g.len <= 2 && g.len < groups[0].len && total >= 3 && after === total - 1 && before === total;
      groupType[g.id] = chorusHeadPart || afterVerse && (chorusMelody(first.start, len) || parallel) ? 'refrain'
        : firstIdx > firstC && after === total && (before < total || firstC > 0) && len <= groups[0].len ? 'post-chorus'
        : afterVerse && !likeVerse && !loopsBack(g.id) && firstIdx > introLen && !echoesChorusEnd ? 'pre-chorus' : 'verse'; // 곡을 여는 구절은 프리코러스가 아님
    } else if (firstIdx < firstC) {
      groupType[g.id] = 'verse'; // 첫 후렴보다 먼저 나와 되풀이되는 구절 = 같은 가사로 다시 부르는 절
    } else if (after * 2 >= total) groupType[g.id] = 'post-chorus';
    else groupType[g.id] = 'refrain';
  }

  const chorusLen = groups[0].len;
  // 섹션 줄들이 후렴 줄과 얼마나 닮았는지 (아웃트로 판별용)
  const nearChorus = (s: RawSection): number => {
    let sum = 0;
    for (let k = s.start; k < s.end; k++) sum += Math.max(0, ...chorusLines.map(c => ssm[k][c]));
    return sum / (s.end - s.start);
  };

  const last = sections.length - 1;
  const detailed: DetailedType[] = [];
  const unitLen = (s: RawSection) => (s.end - s.start) / s.repeat;
  // 앞에 나온 절(verse)과 같은 멜로디로 부르는지 — 찬송가 3·4절, 후렴으로 시작하는 곡의 2절 등을 브릿지와 구별
  const verseLike = (k: number): boolean => {
    const s = sections[k], len = unitLen(s);
    const prior = sections.filter((t, j) => j < k && detailed[j] === 'verse' && unitLen(t) === len);
    if (prior.some(t => sameMelody(lines, t.start, s.start, len))) return true;
    // 줄 길이가 고른 찬송가는 한 절과의 비교만으로는 우연이 아니라고 하기 어려우므로,
    // 앞의 절 둘 이상과 줄마다 음절 수가 똑같으면 같은 멜로디로 봄 (8·6·8·6 으로 이어지는 3절·4절)
    // (두 연이 한 절로 묶인 앞 절은 그 길이만큼씩 나눠서도 비교: [1절 · 2절] 4줄과 4절 2줄)
    const exactAt = (start: number) => len >= 2
      && Array.from({ length: len }, (_, i) => lines[start + i].syl === lines[s.start + i].syl).every(Boolean);
    const starts = sections.flatMap((t, j) => (j < k && detailed[j] === 'verse' && t.repeat === 1
      && (t.end - t.start) % len === 0 ? Array.from({ length: (t.end - t.start) / len }, (_, m) => t.start + m * len) : []));
    return starts.filter(exactAt).length >= 2;
  };
  // 후렴이 두 번 나온 뒤에, 후렴이 아닌 서로 다른 구절이 각각 후렴 바로 앞에 두 번 이상 나오면(…V3 C V4 C)
  // 브릿지가 한 번 끼어든 곡이 아니라 절과 후렴을 번갈아 부르는 곡(찬송가 등)으로 봄
  // 또, 첫 후렴 뒤에 후렴 바로 앞에 오는 반복 없는 구절이 셋 이상이고 모두 줄 수가 같아도(찬송가: 2절 · 3절 · 4절이
  // 같은 길이로 후렴 앞에 놓임) 절과 후렴을 번갈아 부르는 곡으로 봄. (팝 곡의 2절 · 브릿지는 길이가 다른 경우가 많음)
  const beforeChorus = sections.flatMap((t, k) =>
    k > 0 && t.group !== chorusId && sections[k + 1]?.group === chorusId && !(t.group !== -1 && groupType[t.group])
      ? [{ k, t }] : []);
  const strophic = new Set(beforeChorus.filter(({ k }) => chorusBlocksBefore(k) >= 2)
    .map(({ k, t }) => (t.group === -1 ? `s${k}` : `g${t.group}`))).size >= 2
    || (() => {
      const after = beforeChorus.filter(({ k }) => chorusBlocksBefore(k) >= 1 && sections[k].group === -1);
      return after.length >= 3 && after.every(({ t }) => t.end - t.start === after[0].t.end - after[0].t.start);
    })();
  const typeOf = (s: RawSection, k: number): DetailedType => {
    if (s.group !== -1 && groupType[s.group]) return groupType[s.group];
    // 여기부터는 반복 없는 구절 (또는 한 자리에서만 곧바로 되풀이되는 구절)
    const size = unitLen(s);
    if (k === 0 && k < firstC && size <= 2 && sections.length > 2 && sections[1].group === -1) return 'intro';
    // 가사가 거의 그대로 후렴 줄인 조각(후렴 끝 두 줄을 한 번 더 부르는 태그 등)은 후렴의 일부,
    // 마지막 후렴 뒤에 나오면 곡을 마무리하는 Outro
    if (k > firstC && nearChorus(s) >= 0.9) return k > lastC ? 'outro' : 'refrain';
    // 곡을 여는 구절이 거의 그대로 후렴 줄이면(후렴 뒷부분으로 시작) 절이 아니라 후렴의 일부
    // 첫 후렴 전 두 절 사이에 후렴 줄 하나만 따로 떨어져 있어도(“교회여 일어나라 …” 한 줄) 후렴의 일부
    if ((k === 0 || size === 1) && k < firstC && nearChorus(s) >= 0.9) return 'refrain';
    // 후렴과 같은 멜로디이고 첫 줄도 닮은(“이 하루도 정직하게 …” / “이 하루도 평화롭게 …”) 반복 없는 구절은
    // 가사만 바꿔 부른 후렴 (첫 후렴만 다른 가사로 부르는 곡)
    const chorusHead = sections[chorusIdx[0]].start;
    if (ssm[s.start][chorusHead] >= softThreshold(DEFAULTS) && ssm[s.start][chorusHead] < 1 && chorusMelody(s.start, size)) {
      return 'refrain';
    }
    // 후렴과 같은 멜로디이고 같은 자리의 줄을 그대로 공유하면(“찬양 거룩 거룩 … / 주님을 찬양 …” ↔
    // “그는 존귀 존귀 … / 주님을 찬양 …”) 가사 일부만 바꿔 부른 후렴
    // 음절 수만으로 확신이 안 서도, 구간 안에서 되풀이되는 줄의 배치(1·2·3번 줄이 같은 줄)까지 후렴과 같으면 인정
    const innerRepeats = (start: number): string => {
      const out: string[] = [];
      for (let i = 0; i < size; i++) for (let j = i + 1; j < size; j++) if (ssm[start + i][start + j] >= 0.9) out.push(`${i}-${j}`);
      return out.join(',');
    };
    const sharesChorusLine = chorusIdx.some(c => {
      const t = sections[c];
      if (unitLen(t) !== size || melodyChance(lines, s.start, t.start, size) >= 1) return false;
      let shared = false;
      // 공유한 줄이 앞의 절에도 나오면(연마다 끝에 붙는 “나의 주 …” 같은 맺음 줄) 후렴만의 줄이 아님
      const inVerse = (x: number) => sections.some((u, j) => j < k && u.group !== chorusId
        && lines.slice(u.start, u.end).some((_, m) => ssm[u.start + m][x] >= 0.9));
      for (let i = 0; i < size; i++) if (ssm[s.start + i][t.start + i] >= 0.9 && !inVerse(s.start + i)) shared = true;
      if (!shared) return false;
      const inner = innerRepeats(s.start);
      return sameMelody(lines, t.start, s.start, size) || (inner !== '' && inner === innerRepeats(t.start));
    });
    if (k > firstC && size >= 3 && sharesChorusLine) return 'refrain';
    const afterTwo = chorusBlocksBefore(k) >= 2;
    // 후렴이 두 번 나온 뒤 곡 제목을 부르는 새 구절은 절이 아니라 곡을 끌어올리는 브릿지 (제목은 절보다 후렴·브릿지에 들어감)
    // (앞의 절에도 제목이 들어 있던 곡이면 절이 제목을 품는 곡이므로 이 단서를 쓰지 않음)
    const titleIn = (t: RawSection) => !!title && lines.slice(t.start, t.end).some(l => l.norm.includes(title));
    const versesHaveTitle = sections.some((t, j) => j < k && detailed[j] === 'verse' && titleIn(t));
    // (제목이 "경배"처럼 두 글자면 가사 여기저기 흔히 나오므로 단서로 쓰지 않음)
    if (afterTwo && title.length >= 3 && titleIn(s) && !versesHaveTitle && k < last) return chorusMelody(s.start, size) ? 'refrain' : 'bridge';
    if (k > lastC && k === last) {
      // 브릿지가 이미 나왔으면 이건 곡을 마무리하는 부분.
      // 마지막 후렴이 변형돼 반복으로 안 잡힌 경우에 흔함 (… Chorus · Bridge · 변형 후렴)
      if (detailed.includes('bridge')) return 'outro';
      // 두 줄 이하이고 후렴 줄을 거의 그대로(한두 낱말만 바꿔) 부르면, 절과 음절 수가 맞아도 후렴 끝 마무리
      if (size <= 2 && nearChorus(s) >= 0.8) return 'outro';
      if (afterTwo && verseLike(k)) return 'verse';
      if (size <= Math.max(2, chorusLen / 2) || nearChorus(s) >= 0.5) return 'outro';
      // 마지막 후렴 뒤 새 구절로 끝나면 브릿지로 끝나는 곡으로 봄 (워십 곡에 흔함. 절로 끝나는 곡은 드묾)
      return 'bridge';
    }
    // 마지막 후렴 뒤에서 곧바로 되풀이해 부르는 구절(…후렴 · X ×2 · 마무리)은 절이 아니라 브릿지
    if (k > lastC && s.repeat > 1 && !verseLike(k)) return chorusMelody(s.start, size) ? 'refrain' : 'bridge';
    // 후렴 사이에서 한 번만, 그 자리에서 곧바로 되풀이해 부르는 새 구절(V PC C ×4 · X ×2 · C ×4)도 브릿지
    // (후렴 바로 뒤 · 바로 앞에 끼어 있을 때만. 후렴으로 곡을 여는 곡이면 절일 수 있어 제외)
    if (firstC > 0 && k > firstC && k < lastC && s.repeat > 1 && !verseLike(k)
      && sections[k - 1].group === chorusId && sections[k + 1]?.group === chorusId) return chorusMelody(s.start, size) ? 'refrain' : 'bridge';
    // 후렴으로 여는 곡에서 앞의 절과 같은 자리(같은 그룹 뒤, 후렴이 아닌 같은 반복 그룹 앞)에 같은 길이로 끼는 구절은
    // 가사만 바꾼 둘째 절 (후렴 · 절 · 프리코러스 · 후렴 · 절' · 프리코러스 · 브릿지 …의 절'이 브릿지로 떨어지던 것).
    // 절로 여는 곡의 같은 자리는 셋째 절이 아니라 브릿지인 경우가 많아 제외
    const next = sections[k + 1];
    const sameSlot = k > 0 && !!next && next.group !== -1 && sections[k - 1].group !== -1
      && sections.some((t, j) => j > 0 && j < k && detailed[j] === 'verse' && t.group === -1 && unitLen(t) === size
        && sections[j - 1].group === sections[k - 1].group && sections[j + 1]?.group === next.group);
    if (firstC === 0 && chorusBlocksBefore(k) === 2 && sameSlot) return 'verse';
    // 후렴이 두 번 나온 뒤의 반복 없는 구절 = 브릿지. 단, 앞 절과 같은 멜로디면 3절·4절,
    // 후렴과 같은 멜로디면 가사만 바꾼 후렴, 후렴 사이사이 새 구절이 여러 번 나오는 곡(찬송가)이면 절
    if (afterTwo && !verseLike(k)) {
      if (chorusMelody(s.start, size)) return 'refrain';
      // 앞의 절들은 한 번씩만 불렸는데 이 구절만 그 자리에서 거듭 불리면(“위대하신 주 …” ×2) 절이 아니라 브릿지
      if (s.repeat > 1 && sections.slice(0, k).every((t, j) => detailed[j] !== 'verse' || t.repeat === 1)
        && detailed.includes('verse')) return 'bridge';
      return strophic ? 'verse' : 'bridge';
    }
    return 'verse';
  };
  sections.forEach((s, k) => detailed.push(typeOf(s, k)));

  const types = detailed.map(t => COARSE_TYPE[t]);
  // 곡 맨 끝 구절은 뒤에 후렴이 없으므로 Pre-Chorus 일 수 없음 → Outro
  if (types.length > 1 && types[types.length - 1] === 'pre-chorus') types[types.length - 1] = 'outro';
  // 마지막 후렴 바로 뒤에 두 줄 이하로 붙어 곡을 끝내는 절 조각(절 끝 후크를 한 번 더 부르기 등)도 Outro
  if (last > 0 && (types[last] === 'verse' || types[last] === 'bridge') && unitLen(sections[last]) <= 2 && sections[last - 1].group === chorusId) types[last] = 'outro';
  // 후렴 바로 뒤에서 후렴과 같은 첫 줄로 다시 시작하는 같은 길이의 Bridge는 가사만 바꾼 후렴 뒷부분
  const cFirst = sections[firstC], cLen = unitLen(cFirst);
  sections.forEach((s, k) => {
    if (types[k] === 'bridge' && k > 0 && sections[k - 1].group === chorusId && unitLen(s) === cLen && cLen >= 3
      && lines[s.start].norm === lines[cFirst.start].norm) types[k] = 'chorus';
  });
  return finishLabels(sections, types, lines);
}

// 라벨 줄이 알려 준 태그를 덮어쓰고, 끝의 Outro 조각을 합친 뒤 표시용 라벨을 붙임.
// 라벨 줄은 보통 첫 등장에만 적으므로(“후렴”은 처음 한 번), 같은 반복 그룹의 다른 등장에도 같은 태그를 씀
function finishLabels(sections: RawSection[], types: SectionType[], lines: Line[]): LabeledSection[] {
  const groupHint = new Map<number, SectionType | null>();
  sections.forEach(s => {
    const h = lines[s.start]?.hint;
    if (!h || s.group === -1) return;
    const prev = groupHint.get(s.group);
    groupHint.set(s.group, prev === undefined || prev === h ? h : null); // 서로 다른 라벨이 붙은 그룹은 건드리지 않음
  });
  types = sections.map((s, k) => lines[s.start]?.hint ?? ((s.group !== -1 && groupHint.get(s.group)) || types[k]));

  // 곡 끝의 Outro 가 여러 조각으로 나뉘었으면(후렴 끝줄 태그 + 메아리 한 줄 등) 하나로 합침
  // 같은 첫 줄로 시작하는 3줄 이하 후렴 조각 둘이 붙어 있으면(끝줄만 바꿔 두 번 부르는 후렴)
  // 한 후렴으로 합침. 왼쪽부터 둘씩 짝지음
  const items: { s: RawSection; type: SectionType; paired?: boolean }[] = [];
  const short = (x: RawSection) => x.repeat === 1 && x.end - x.start <= 3;
  // 두 줄 이하 반복 그룹이 매번 빈 줄 없이 Verse 바로 뒤에 붙어 나오면(절마다 같은 끝 두 줄) 앞 절의 꼬리로 붙임
  const tailGroup = (g: number): boolean => g !== -1 && sections.every((t, j) => t.group !== g
    || (j > 0 && types[j] === 'verse' && types[j - 1] === 'verse' && t.repeat === 1 && t.end - t.start <= 2
      && !lines[t.start].breakBefore && sections[j - 1].end === t.start && sections[j - 1].group !== g));
  sections.forEach((s, k) => {
    const last = items[items.length - 1];
    if (last && tailGroup(s.group) && last.type === 'verse') { last.s = { ...last.s, end: s.end, repeat: 1 }; return; }
    const prev = items[items.length - 1];
    if (prev && prev.type === 'outro' && types[k] === 'outro') prev.s = { ...prev.s, end: s.end, group: -1, repeat: 1 };
    else if (prev && !prev.paired && prev.type === 'chorus' && types[k] === 'chorus' && prev.s.end === s.start
      && short(prev.s) && short(s) && lines[prev.s.start].norm === lines[s.start].norm
      && lines[prev.s.end - 1].norm !== lines[s.end - 1].norm) {
      prev.s = { ...prev.s, end: s.end };
      prev.paired = true;
    } else items.push({ s, type: types[k] });
  });
  const labels = makeLabels(items.map(it => ({ type: it.type, group: it.s.group })));
  return items.map((it, k) => ({ ...it.s, type: it.type, label: labels[k] }));
}

// 태그(큰 갈래)와 반복 그룹만 보고 표시용 라벨을 만듦.
//  - 같은 태그 안에서 내용이 서로 다른 것이 여러 개면 처음 등장한 순서로 번호를 붙임
//  - 같은 반복 그룹은 다시 나와도 같은 번호를 씀 (반복되지 않는 구간은 각각 다른 내용으로 침)
//  - Verse 는 하나뿐이어도 번호를 붙이고, 나머지는 한 종류뿐이면 번호 없이 씀
function makeLabels(items: { type: SectionType; group: number }[]): string[] {
  const kinds = new Map<SectionType, (number | string)[]>(); // 태그 → 그 태그에 속한 "내용" 열쇠들 (등장 순)
  const keys = items.map((it, k) => (it.group === -1 ? `s${k}` : it.group));
  items.forEach((it, k) => {
    const list = kinds.get(it.type) ?? [];
    if (!list.includes(keys[k])) list.push(keys[k]);
    kinds.set(it.type, list);
  });
  return items.map((it, k) => {
    const list = kinds.get(it.type)!;
    const numbered = it.type === 'verse' || list.length > 1;
    return TYPE_NAMES[it.type] + (numbered ? ` ${list.indexOf(keys[k]) + 1}` : '');
  });
}

// ---------- 줄 나눔이 다른 반복 맞추기 ----------
// 같은 후렴을 다시 적으면서 두 줄을 한 줄로 합쳐 적는 경우가 있다 (벅스 가사에 흔함).
//   "열매 맺는 온전한" / "가지로"  ↔  "열매 맺는 온전한 가지로"
// 이러면 줄 단위 비교에서 그 뒤로 한 칸씩 어긋나 반복 블록을 못 찾으므로, 다른 곳의 이어진 두 줄을 그대로 붙인
// 줄은 비교할 때만 두 조각(atom)으로 나눠 분석하고, 결과는 원래 줄 번호로 되돌린다.
interface Atoms { atoms: Line[]; lineOf: number[] }

function splitMergedLines(lines: Line[]): Atoms | null {
  const pairAt = new Map<string, number>(); // 이어진 두 줄을 붙인 정규화 문자열 → 앞 줄 위치
  for (let j = 0; j + 1 < lines.length; j++) {
    if (lines[j + 1].breakBefore) continue; // 연이 바뀌는 곳은 한 줄로 합쳐 적을 일이 없음
    const key = lines[j].norm + lines[j + 1].norm;
    if (!pairAt.has(key)) pairAt.set(key, j);
  }
  const atoms: Line[] = [];
  const lineOf: number[] = [];
  let split = false;
  lines.forEach((l, i) => {
    const j = pairAt.get(l.norm) ?? -1;
    const a = lines[j], b = lines[j + 1];
    if (j >= 0 && j !== i && j + 1 !== i && a.norm.length >= 2 && b.norm.length >= 2) {
      atoms.push({ text: a.text, norm: a.norm, syl: a.syl, breakBefore: l.breakBefore });
      atoms.push({ text: b.text, norm: b.norm, syl: b.syl, breakBefore: false });
      lineOf.push(i, i);
      split = true;
    } else {
      atoms.push(l);
      lineOf.push(i);
    }
  });
  return split ? { atoms, lineOf } : null;
}

// 조각(atom) 기준 구간을 원래 줄 기준으로 되돌림. 한 줄의 두 조각 사이에 경계가 생기면 그 줄은 앞 구간에 둠.
// 곧바로 되풀이(×N)는 줄 기준으로도 한 번 분량의 줄 수가 같을 때만 유지하고, 다르면(한 번은 두 줄, 다음엔 한 줄로
// 적은 후렴) 한 번 분량마다 따로 떼어 같은 반복 구절로 둠 → "Chorus · Chorus" 로 보이고 정리본에는 한 번만 남음
function sectionsToLines(sections: LabeledSection[], lineOf: number[], n: number): LabeledSection[] {
  const lineStart = (a: number): number =>
    a === 0 ? 0 : a >= lineOf.length ? n : lineOf[a] === lineOf[a - 1] ? lineOf[a] + 1 : lineOf[a];
  const out: LabeledSection[] = [];
  sections.forEach((s, k) => {
    const start = lineStart(s.start);
    const end = k + 1 < sections.length ? lineStart(sections[k + 1].start) : n;
    if (start >= end) return;
    if (s.repeat > 1) {
      const unit = (s.end - s.start) / s.repeat;
      const starts = Array.from({ length: s.repeat }, (_, r) => lineStart(s.start + r * unit));
      const ends = starts.map((_, r) => (r + 1 < s.repeat ? starts[r + 1] : end));
      const lens = starts.map((st, r) => ends[r] - st);
      if (lens.some(x => x !== lens[0])) {
        // 한 줄짜리를 되풀이한 덩어리("일어나라 (일어나라)" / "일어나라" …)는 한 줄씩 쪼개지 않고 한 구절로 둠
        if (unit === 1) { out.push({ ...s, start, end, repeat: 1 }); return; }
        starts.forEach((st, r) => { if (ends[r] > st) out.push({ ...s, start: st, end: ends[r], repeat: 1 }); });
        return;
      }
    }
    out.push({ ...s, start, end });
  });
  return out;
}

// ---------- 공개 API ----------
/**
 * 가사를 구절로 나누고 태그를 붙임.
 * title(선택): 곡 제목. 후렴 후보 두 개가 자리 수·줄 수까지 같을 때 제목이 들어 있는 쪽을 후렴으로 고름
 * (후렴에 곡 제목이 들어가는 경우가 많다는 가사 구조 연구의 단서. 절에 제목이 있는 곡도 있어 동점일 때만 씀)
 */
export function segment(text: string, options?: Partial<SegmentOptions>, title?: string): SegmentResult {
  const opt: SegmentOptions = { ...DEFAULTS, ...options };
  const lines = parseLines(text, titleKey(title));
  const n = lines.length;
  if (!n) return { lines: [], ssm: [], groups: [], sections: [] };

  const ssm = buildSSM(lines);
  // 분석은 조각(atom) 기준으로 하고 결과만 줄 기준으로 되돌림. 합쳐 적은 줄이 없으면 줄 그대로
  const split = splitMergedLines(lines);
  const units = split ? split.atoms : lines;
  const unitSsm = split ? buildSSM(units) : ssm;
  const runs = trimFloatingHeads(findRuns(unitSsm, opt), unitSsm, opt);
  const pieces = buildPieces(runs, units);
  groupPieces(pieces, runs, unitSsm, opt);
  const tidy = tidySections(buildSections(units, pieces), units, unitSsm, opt);
  const groups = regroup(tidy, units, titleKey(title));
  const labeled = labelSections(tidy, groups, unitSsm, units, titleKey(title));
  const sections = split ? sectionsToLines(labeled, split.lineOf, n) : labeled;
  // 반복 그룹의 등장 위치도 줄 기준으로 (구간 목록에서 다시 모음)
  for (const g of groups) {
    g.occ = sections.filter(x => x.group === g.id);
    if (split && g.occ.length) g.len = (g.occ[0].end - g.occ[0].start) / g.occ[0].repeat;
  }

  return {
    lines: lines.map(l => l.text),
    ssm: ssm.map(r => Array.from(r, v => Math.round(v * 100) / 100)),
    groups: groups.map(g => ({
      id: g.id,
      len: g.len,
      occurrences: g.occ.map((o): [number, number] => [o.start, o.end]),
    })),
    sections: sections.map(s => ({
      label: s.label,
      type: s.type,
      group: s.group,
      start: s.start,
      end: s.end,
      lines: lines.slice(s.start, s.end).map(l => l.text),
      repeat: s.repeat,
    })),
  };
}

// ---------- 사람이 고치기 (자동 분석이 틀렸을 때) ----------
// 아래 함수들은 결과를 고친 "새 결과"를 돌려주고 원본은 건드리지 않는다.
// 다시 고칠 때는 돌려받은 결과에 이어서 적용하면 된다.

/** 같은 내용으로 취급되는 단위. 반복 그룹에 속한 구절은 그룹 전체, 나머지는 구절 하나 */
const sameUnit = (a: Section, b: Section): boolean =>
  a.group === -1 ? a.start === b.start : a.group === b.group;

// 구절 목록이 바뀐 뒤 라벨(번호)과 반복 그룹 목록을 다시 맞춤
function finalizeEdit(result: SegmentResult, sections: Section[]): SegmentResult {
  // 한 번만 남아 더는 반복이 아닌 그룹은 일반 구절로 되돌림
  const count = new Map<number, number>();
  for (const s of sections) if (s.group !== -1) count.set(s.group, (count.get(s.group) || 0) + s.repeat);
  const fixed = sections.map(s => (s.group !== -1 && count.get(s.group) === 1 ? { ...s, group: -1 } : s));

  const labels = makeLabels(fixed.map(s => ({ type: s.type, group: s.group })));
  const byGroup = new Map<number, Section[]>();
  for (const s of fixed) {
    if (s.group === -1) continue;
    const list = byGroup.get(s.group);
    if (list) list.push(s); else byGroup.set(s.group, [s]);
  }
  return {
    ...result,
    sections: fixed.map((s, k) => ({ ...s, label: labels[k] })),
    groups: Array.from(byGroup, ([id, occ]) => ({
      id,
      len: (occ[0].end - occ[0].start) / occ[0].repeat,
      occurrences: occ.map((o): [number, number] => [o.start, o.end]),
    })),
  };
}

/**
 * index 번째 구절의 태그를 바꿈. 예) Chorus 로 나온 구절을 Verse 로.
 * withRepeats 가 true(기본)면 같은 내용이 반복되는 구절도 전부 함께 바뀌고, false 면 그 구절만 바뀜.
 */
export function retagSection(
  result: SegmentResult,
  index: number,
  type: SectionType,
  options: { withRepeats?: boolean } = {},
): SegmentResult {
  const target = result.sections[index];
  if (!target) return result;
  const withRepeats = options.withRepeats ?? true;
  const hit = (s: Section) => (withRepeats ? sameUnit(s, target) : s === target);
  if (result.sections.every(s => !hit(s) || s.type === type)) return result;
  return finalizeEdit(result, result.sections.map(s => (hit(s) ? { ...s, type } : s)));
}

/** index 번째 구절과 가사가 같은데(같은 반복 그룹) 태그가 다른 구절들의 인덱스 */
export function repeatsWithOtherType(result: SegmentResult, index: number): number[] {
  const target = result.sections[index];
  if (!target || target.group === -1) return [];
  return result.sections.flatMap((s, k) =>
    k !== index && s.group === target.group && s.type !== target.type ? [k] : [],
  );
}

/**
 * index 번째 구절을 바로 다음 구절과 하나로 합침.
 *  - 둘 다 반복 구절(서로 다른 그룹)이면, 같은 순서로 붙어 나오는 다른 자리도 함께 합쳐 새 반복 구절로 만듦
 *  - 한쪽만 반복 구절이고 다른 쪽이 한 줄짜리면, 그 줄이 반복 구절의 이번 등장에 덧붙음 (태그도 반복 구절 쪽)
 *  - 그 밖에는 반복과 무관한 새 구절 하나가 됨. 여러 줄을 반복 구절에 덧붙이면 중복 제거 정리본에서
 *    그 줄들이 "반복"으로 함께 빠질 수 있어서, 내용이 사라지지 않도록 따로 둠
 * 태그는 줄 수가 많은 쪽(같으면 앞쪽)을 따른다. (합친 뒤 retagSection 으로 바꿀 수 있음)
 */
export function mergeWithNext(result: SegmentResult, index: number): SegmentResult {
  const { sections } = result;
  const a = sections[index], b = sections[index + 1];
  if (!a || !b) return result;

  const bothRepeated = a.group !== -1 && b.group !== -1 && a.group !== b.group;
  // 함께 합칠 자리들 (각 쌍의 앞 구절 인덱스)
  const heads = bothRepeated
    ? sections.flatMap((s, k) => (s.group === a.group && sections[k + 1]?.group === b.group ? [k] : []))
    : [index];

  const size = (s: Section) => s.end - s.start;
  // 한쪽만 반복 구절이고 다른 쪽이 한 줄짜리인 경우: 그 반복 구절(host)에 덧붙임
  const host =
    a.group !== -1 && b.group === -1 && size(b) === 1 ? a
    : b.group !== -1 && a.group === -1 && size(a) === 1 ? b
    : null;

  let group = -1;
  if (bothRepeated) { if (heads.length > 1) group = Math.max(...sections.map(s => s.group)) + 1; }
  else if (host) group = host.group;
  else if (a.group === b.group) group = a.group; // 같은 반복 구절이 이어진 경우 (또는 둘 다 -1)

  const lead = host ?? (size(b) > size(a) ? b : a); // 줄 수가 많은 쪽, 같으면 앞쪽

  const headSet = new Set(heads);
  const out: Section[] = [];
  for (let k = 0; k < sections.length; k++) {
    if (!headSet.has(k)) { out.push(sections[k]); continue; }
    const x = sections[k], y = sections[k + 1];
    out.push({
      label: '',
      type: lead.type,
      group,
      start: x.start,
      end: y.end,
      lines: [...x.lines, ...y.lines],
      repeat: 1,
    });
    k++;
  }
  return finalizeEdit(result, out);
}

/**
 * index 번째 구절을 둘로 나눔. at 은 구절 안에서 뒤쪽 조각이 시작하는 줄 위치 (1 이상, 구절 줄 수 미만).
 *  - 같은 내용이 반복되는 구절이면, 줄 수가 같은 다른 등장도 같은 자리에서 함께 나눔
 *    (앞 조각끼리 · 뒤 조각끼리 다시 반복 구절이 되어 중복 제거가 그대로 동작)
 *  - 곧바로 이어 반복된 구절(×N)은 한 번 분량이 어디까지인지가 달라지므로 나누지 않음
 * 두 조각 모두 원래 태그를 물려받는다. (나눈 뒤 retagSection 으로 바꿀 수 있음)
 */
export function splitSection(result: SegmentResult, index: number, at: number): SegmentResult {
  const { sections } = result;
  const target = sections[index];
  if (!target || target.repeat !== 1) return result;
  const size = target.end - target.start;
  if (!Number.isInteger(at) || at < 1 || at >= size) return result;

  const together = (s: Section): boolean =>
    s === target || (target.group !== -1 && s.group === target.group && s.repeat === 1 && s.end - s.start === size);
  const nextId = Math.max(-1, ...sections.map(s => s.group)) + 1;
  const [headGroup, tailGroup] = target.group === -1 ? [-1, -1] : [nextId, nextId + 1];

  const out: Section[] = [];
  for (const s of sections) {
    if (!together(s)) { out.push(s); continue; }
    out.push({ ...s, group: headGroup, end: s.start + at, lines: s.lines.slice(0, at) });
    out.push({ ...s, group: tailGroup, start: s.start + at, lines: s.lines.slice(at) });
  }
  return finalizeEdit(result, out);
}

/** reorganize 가 고친 내용 (화면 안내용) */
export interface ReorganizeSummary {
  /** 다른 곳과 모양을 맞추려고 나눈 구절 수 */
  split: number;
  /** 다른 곳과 모양을 맞추려고 합친 자리 수 */
  merged: number;
  /** 가사가 같은 구절과 태그를 맞춘 구절 수 */
  retyped: number;
  /** 가사가 같아서 새로 같은 구절(같은 번호)로 묶인 구절 수 */
  linked: number;
}

/**
 * 재정렬: 합치기 · 나누기 · 태그 바꾸기를 하다 보면 생기는 어긋남을 가사 내용 기준으로 다시 맞춤.
 *  1) 모양 맞추기 — 어떤 구절의 가사가 다른 곳에서 잇달아 나오는 두 개 이상의 구절을 이어 붙인 것과 똑같으면
 *     한 가지 모양으로 통일. options.focus(방금 합치거나 나눈 줄)가 걸린 쪽의 모양을 따르고, 없으면 더 많이
 *     쓰인 모양(같으면 나눈 모양)을 따름. (예: 한 곳만 [Pre-Chorus | Chorus] 로 나눴으면 같은 가사를 모두 그렇게)
 *     같은 구절 가사를 두세 번 이어 적은 한 구절(후렴 두 번을 한 구절로 합친 것 등)은 한 번씩 나눔
 *  2) 묶기 — 가사가 완전히 같은(띄어쓰기 · 문장부호 · 줄 나눔 무시) 구절은 같은 반복 구절로 묶어 같은 번호를 씀.
 *     이미 같은 반복 구절로 묶여 있던 것(한두 줄만 바꿔 부른 후렴 등)은 그대로 둠
 *  3) 태그 맞추기 — 같은 반복 구절은 가장 많이 쓰인 태그로 통일 (같으면 처음 나온 구절의 태그)
 *  4) 곧바로 이어 나오는 같은 가사는 ×N 으로 접음
 * 바뀐 게 없으면 원래 결과를 그대로 돌려줌 (result 가 같은 객체).
 */
export function reorganize(
  result: SegmentResult,
  options: { focus?: number } = {},
): { result: SegmentResult; summary: ReorganizeSummary } {
  const summary: ReorganizeSummary = { split: 0, merged: 0, retyped: 0, linked: 0 };
  const lineKeys = result.lines.map(normalize);

  // 한 번 분량(×N 은 N 개로 펼침) 단위로 작업
  interface Unit { start: number; end: number; type: SectionType; group: number }
  let units: Unit[] = result.sections.flatMap(sec => {
    const len = (sec.end - sec.start) / sec.repeat;
    return Array.from({ length: sec.repeat }, (_, r) => ({
      start: sec.start + r * len, end: sec.start + (r + 1) * len, type: sec.type, group: sec.group,
    }));
  });
  const keyOf = (u: Unit) => lineKeys.slice(u.start, u.end).join('\n'); // 줄 나눔까지 같은지
  const flatOf = (u: Unit) => lineKeys.slice(u.start, u.end).join(''); // 줄 나눔은 무시한 가사 전체
  const size = (u: Unit) => u.end - u.start;

  const covers = (u: Unit) => options.focus !== undefined && u.start <= options.focus && options.focus < u.end;

  // 1) 모양 맞추기
  for (let guard = 0; guard < 50; guard++) {
    let changed = false;
    for (let x = 0; x < units.length && !changed; x++) {
      const X = units[x];
      if (size(X) < 2) continue;
      // 다른 구절 Y 의 가사를 그대로 두세 번 이어 적은 구절이면 Y 한 번 분량씩 나눔 (나중에 ×N 으로 접힘)
      const copyOf = units.find(Y => Y !== X && size(Y) < size(X) && size(X) % size(Y) === 0
        && keyOf(X) === Array(size(X) / size(Y)).fill(keyOf(Y)).join('\n'));
      if (copyOf) {
        const n = size(X) / size(copyOf);
        units.splice(x, 1, ...Array.from({ length: n }, (_, r) => ({
          start: X.start + r * size(copyOf), end: X.start + (r + 1) * size(copyOf), type: copyOf.type, group: -1,
        })));
        summary.split++;
        changed = true;
        break;
      }
      // X 와 가사가 같은 구절들 (합친 모양). 줄 나눔은 무시하고 가사 전체로 비교
      // (한 번은 두 줄, 다음엔 한 줄로 적은 같은 후렴도 같은 구절로 봄)
      const text = flatOf(X);
      const whole = units.flatMap((u, k) => (flatOf(u) === text ? [k] : []));
      // 잇달아 나오는 두 개 이상의 구절을 이어 붙이면 X 와 가사가 같은 자리들 (나뉜 모양), 겹치지 않게 앞에서부터
      const parts: [number, number][] = [];
      for (let i = 0; i < units.length; i++) {
        if (whole.includes(i)) continue;
        let acc = '', j = i;
        while (j < units.length && acc.length < text.length && !whole.includes(j)) {
          const next = acc + flatOf(units[j]);
          if (!text.startsWith(next)) break;
          acc = next;
          j++;
        }
        if (acc === text && j - i >= 2) { parts.push([i, j]); i = j - 1; }
      }
      if (!parts.length) continue;
      // 방금 고친 자리가 걸린 쪽을 따르고, 아니면 더 많이 쓰인 모양 (같으면 나눈 모양)
      const focusSplit = parts.some(([i, j]) => units.slice(i, j).some(covers));
      const focusWhole = whole.some(k => covers(units[k]));
      let splitWins = focusSplit || (!focusWhole && parts.length >= whole.length);
      // 나눌 자리(가사 글자 수 기준)가 합친 모양의 줄 경계와 맞아야 나눌 수 있음 (한 줄 가운데서는 못 나눔)
      const [pi, pj] = parts[0];
      const pieceText = units.slice(pi, pj).map(flatOf);
      const cutsOf = (u: Unit): number[] | null => {
        const lineEndAt = new Map<number, number>(); // 앞에서부터 센 가사 글자 수 → 그 자리에서 끝나는 줄 다음 위치
        let acc = 0;
        for (let k = u.start; k < u.end; k++) { acc += lineKeys[k].length; lineEndAt.set(acc, k + 1); }
        const cuts: number[] = [];
        let pos = 0;
        for (const t of pieceText.slice(0, -1)) {
          pos += t.length;
          const at = lineEndAt.get(pos);
          if (at === undefined) return null;
          cuts.push(at);
        }
        return cuts;
      };
      if (splitWins && whole.some(k => !cutsOf(units[k]))) splitWins = false;
      if (splitWins) {
        // 합친 모양을 첫 번째 나뉜 자리와 똑같이 나눔 (태그도 그 자리 것을 따름)
        const types = units.slice(pi, pj).map(u => u.type);
        const out: Unit[] = [];
        units.forEach((u, k) => {
          if (!whole.includes(k)) { out.push(u); return; }
          const bounds = [u.start, ...cutsOf(u)!, u.end];
          for (let r = 0; r + 1 < bounds.length; r++) {
            if (bounds[r + 1] > bounds[r]) out.push({ start: bounds[r], end: bounds[r + 1], type: types[r], group: -1 });
          }
          summary.split++;
        });
        units = out;
      } else {
        // 나뉜 자리들을 하나로 합침 (태그는 합친 모양 중 처음 나온 구절 것)
        const type = units[whole[0]].type;
        const heads = new Map(parts.map(([i, j]) => [i, j]));
        const out: Unit[] = [];
        for (let k = 0; k < units.length; k++) {
          const j = heads.get(k);
          if (j === undefined) { out.push(units[k]); continue; }
          out.push({ start: units[k].start, end: units[j - 1].end, type, group: -1 });
          summary.merged++;
          k = j - 1;
        }
        units = out;
      }
      changed = true;
    }
    if (!changed) break;
  }

  // 2) 묶기: 원래 같은 반복 구절이던 것 + 가사가 똑같은 것 (union-find)
  const parent = units.map((_, k) => k);
  const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  const join = (a: number, b: number) => { parent[find(a)] = find(b); };
  const byGroup = new Map<number, number>(), byKey = new Map<string, number>();
  units.forEach((u, k) => {
    if (u.group !== -1) {
      const g = byGroup.get(u.group);
      if (g === undefined) byGroup.set(u.group, k); else join(k, g);
    }
    const key = flatOf(u); // 줄 나눔은 무시하고 가사 전체로 비교
    const same = byKey.get(key);
    if (same === undefined) byKey.set(key, k);
    else {
      if (u.group === -1 || units[same].group !== u.group) summary.linked++;
      join(k, same);
    }
  });

  // 3) 태그 맞추기: 묶음마다 가장 많은 태그, 같으면 처음 나온 구절의 태그
  const members = new Map<number, number[]>();
  units.forEach((_, k) => {
    const r = find(k);
    const list = members.get(r);
    if (list) list.push(k); else members.set(r, [k]);
  });
  const typeOf = new Map<number, SectionType>();
  for (const [r, ks] of members) {
    const count = new Map<SectionType, number>();
    for (const k of ks) count.set(units[k].type, (count.get(units[k].type) || 0) + 1);
    let best = units[ks[0]].type, bestN = count.get(best)!;
    for (const [t, c] of count) if (c > bestN) { best = t; bestN = c; }
    typeOf.set(r, best);
    for (const k of ks) if (units[k].type !== best) summary.retyped++;
  }

  // 4) 구절 다시 만들기: 묶음 번호는 처음 나온 순서, 혼자인 구절은 -1. 곧바로 이어지는 같은 가사는 ×N
  const ids = new Map<number, number>();
  const sections: Section[] = [];
  units.forEach((u, k) => {
    const r = find(k);
    const many = members.get(r)!.length > 1;
    if (many && !ids.has(r)) ids.set(r, ids.size);
    const group = many ? ids.get(r)! : -1;
    const type = typeOf.get(r)!;
    const prev = sections[sections.length - 1];
    const prevUnit = prev ? (prev.end - prev.start) / prev.repeat : 0;
    if (prev && group !== -1 && prev.group === group && prevUnit === size(u)
      && lineKeys.slice(prev.start, prev.start + prevUnit).join('\n') === keyOf(u)) {
      prev.end = u.end; prev.repeat++;
      prev.lines = result.lines.slice(prev.start, prev.end);
      return;
    }
    sections.push({ label: '', type, group, start: u.start, end: u.end, lines: result.lines.slice(u.start, u.end), repeat: 1 });
  });

  const next = finalizeEdit(result, sections);
  // 바뀐 게 없으면 원래 결과를 그대로 (묶음 번호가 달라도 같은 묶음이면 같은 것으로 봄)
  const shape = (r: SegmentResult) => {
    const order = new Map<number, number>();
    return JSON.stringify(r.sections.map(x => {
      if (x.group !== -1 && !order.has(x.group)) order.set(x.group, order.size);
      return [x.start, x.end, x.type, x.repeat, x.label, x.group === -1 ? -1 : order.get(x.group)];
    }));
  };
  if (shape(next) === shape(result)) return { result, summary: { split: 0, merged: 0, retyped: 0, linked: 0 } };
  return { result: next, summary };
}

/** [Verse 1] ... 형식 텍스트로 출력 (lyrics-structure 등 파서와 호환) */
export function toTaggedText(result: SegmentResult): string {
  return result.sections.map(s => `[${s.label}]\n${s.lines.join('\n')}`).join('\n\n');
}

/** 반복되는 구절은 처음 한 번만 남긴 정리본 (곧바로 이어 반복된 구간도 한 번 분량만 남김) */
// 같은 반복 그룹으로 묶였어도 한두 줄을 바꿔 부른 경우가 있으므로, 이미 적은 줄만으로 이뤄진 구간·반복분만 뺀다.
// 처음 보는 줄이 하나라도 있으면 그 구간(또는 곧바로 이어진 반복분 전체)을 그대로 남겨 가사가 사라지지 않게 함.
export function toDedupedText(result: SegmentResult, options?: Partial<DedupeOptions>): string {
  const o: DedupeOptions = { labels: true, markRepeats: false, ...options };
  const out: string[] = [];
  for (const { section: s, lines, repeated, timesRepeated } of dedupeSections(result)) {
    if (repeated) {
      if (o.markRepeats) out.push(`[${s.label} 반복]`);
      continue;
    }
    const mark = o.markRepeats && timesRepeated > 1 ? `\n[${s.label} ×${timesRepeated}]` : '';
    out.push((o.labels ? `[${s.label}]\n` : '') + lines.join('\n') + mark);
  }
  return out.join('\n\n');
}

/** 중복 제거 판정 결과 한 구간분 */
export interface DedupedSection {
  section: Section;
  /** 앞에서 이미 적은 가사의 반복이라 빼는 구간이면 true (lines 는 빈 배열) */
  repeated: boolean;
  /** 남길 줄 (곧바로 이어 반복된 구간은 한 번 분량) */
  lines: string[];
  /** 한 번 분량만 남긴 경우 원래 반복 횟수, 아니면 1 */
  timesRepeated: number;
}

/**
 * 정리본(중복 제거)에서 구간마다 뺄지 · 무엇을 남길지 판정. 텍스트 정리본과 ProPresenter 내보내기가 같은 판정을 씀
 */
export function dedupeSections(result: SegmentResult): DedupedSection[] {
  const written = new Map<number, Set<string>>(); // 그룹 → 이미 적은 줄 (정규화)
  const writtenWhole = new Map<number, Set<string>>(); // 그룹 → 이미 적은 구간 가사 전체 (줄 나눔 무시)
  const flat = (ls: string[]) => ls.map(normalize).join('');
  const out: DedupedSection[] = [];
  for (const s of result.sections) {
    const known = s.group !== -1 ? written.get(s.group) : undefined;
    const knownWhole = s.group !== -1 ? writtenWhole.get(s.group) : undefined;
    const unitLines = s.repeat > 1 ? s.lines.slice(0, s.lines.length / s.repeat) : s.lines;
    // 이미 적은 줄만으로 이뤄졌거나, 줄 나눔만 다르고 가사가 통째로 같으면 반복이므로 뺌
    if ((known && s.lines.every(l => known.has(normalize(l)))) || knownWhole?.has(flat(unitLines))) {
      out.push({ section: s, repeated: true, lines: [], timesRepeated: 1 });
      continue;
    }
    if (s.group !== -1) {
      const set = knownWhole ?? new Set<string>();
      set.add(flat(unitLines));
      writtenWhole.set(s.group, set);
    }
    const first = s.repeat > 1 ? s.lines.slice(0, s.lines.length / s.repeat) : s.lines;
    const firstSet = new Set(first.map(normalize));
    const allRepeat = s.lines.every(l => firstSet.has(normalize(l)));
    const once = allRepeat ? first : s.lines;
    if (s.group !== -1) {
      const set = known ?? new Set<string>();
      s.lines.forEach(l => set.add(normalize(l)));
      written.set(s.group, set);
    }
    out.push({ section: s, repeated: false, lines: once, timesRepeated: s.repeat > 1 && allRepeat ? s.repeat : 1 });
  }
  return out;
}

// 영어 태그 이름 → 한글 (긴 이름부터 맞춰 보게 정렬: "Pre-Chorus" 가 "Chorus" 보다 먼저)
const KO_BY_NAME = new Map(
  (Object.keys(TYPE_NAMES) as SectionType[]).map(t => [TYPE_NAMES[t], TYPE_NAMES_KO[t]]),
);
const TAG_LINE_RE = new RegExp(
  `^\\[(${[...KO_BY_NAME.keys()].sort((a, b) => b.length - a.length).join('|')})(?: (\\d+))?((?: 반복| ×\\d+)?)\\]$`,
  'gm',
);

/**
 * 라벨 줄만 한글 괄호 표기로 바꿈 (가사 줄은 그대로).
 *  [Verse 1] → (구절 1) · [Chorus] → (코러스) · [Chorus 2 반복] → (코러스 2 반복) · [Bridge ×2] → (브릿지 ×2)
 */
export function toKoreanTags(text: string): string {
  return text.replace(TAG_LINE_RE, (_, name: string, num: string | undefined, rest: string) =>
    `(${KO_BY_NAME.get(name)}${num ? ` ${num}` : ''}${rest})`,
  );
}
