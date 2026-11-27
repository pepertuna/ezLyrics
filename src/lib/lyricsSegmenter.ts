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
  /** 이 줄 앞에 빈 줄(또는 [Chorus] 같은 라벨 줄)이 있었는지 */
  breakBefore: boolean;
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

function parseLines(text: string): Line[] {
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const lines: Line[] = [];
  let pendingBreak = true;
  for (const r of raw) {
    const t = r.trim();
    if (!t) { pendingBreak = true; continue; }
    if (TAG_RE.test(t)) { pendingBreak = true; continue; }
    const lineText = t.replace(REPEAT_MARK_RE, '').trim();
    if (!lineText) continue; // "(x2)" 만 있는 줄
    lines.push({ text: lineText, norm: normalize(lineText), breakBefore: pendingBreak });
    pendingBreak = false;
  }
  // 줄마다 빈 줄을 넣어 둔 가사는 빈 줄이 연 구분 구실을 못 하므로 무시
  const breaks = lines.filter(l => l.breakBefore).length;
  if (lines.length >= 8 && breaks / lines.length > MAX_BREAK_RATIO) {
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
function findRuns(ssm: Float32Array[], opt: SegmentOptions): Run[] {
  const n = ssm.length;
  const runs: Run[] = [];
  for (let d = 1; d < n; d++) {
    let i = 0;
    while (i + d < n) {
      if (ssm[i][i + d] < opt.threshold) { i++; continue; }
      const start = i;
      let last = i, gaps = 0, score = 0;
      for (let k = i; k + d < n; k++) {
        if (ssm[k][k + d] >= opt.threshold) { last = k; gaps = 0; score += ssm[k][k + d]; }
        else if (++gaps > opt.gapTolerance) break;
      }
      const len = Math.min(last - start + 1, d); // 자기 자신과 겹치지 않게
      if (len >= opt.minRunLength) runs.push({ a: start, b: start + d, len, score });
      i = last + 1;
    }
  }
  return runs.sort((x, y) => y.len - x.len || y.score - x.score);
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
  const alike = (p: Piece, d: number): boolean => {
    let hit = 0;
    for (let k = p.s; k < p.e; k++) if (ssm[k][k + d] >= opt.threshold) hit++;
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
function absorbOrphans(sections: RawSection[], lines: Line[]): RawSection[] {
  const out: RawSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const prev = out[out.length - 1];
    const next = sections[i + 1];
    const isOrphan = s.group === -1 && s.end - s.start === 1 && i > 0 && i < sections.length - 1;
    if (!isOrphan) { out.push({ ...s }); continue; }
    const toPrev = prev.group !== -1 && !lines[s.start].breakBefore;
    const toNext = next.group !== -1 && !lines[next.start].breakBefore;
    if (toNext) { next.start = s.start; next.repeat = 1; }          // 다음 구간의 첫 줄로
    else if (toPrev) { prev.end = s.end; prev.repeat = 1; }         // 앞 구간의 마지막 줄로
    else out.push({ ...s });
  }
  return out;
}

// 같은 그룹이 같은 길이로 곧바로 이어지면 한 구간으로 접음 (한 줄짜리 훅이 다섯 번 이어지는 경우 등)
function collapseRepeats(sections: RawSection[]): RawSection[] {
  const out: RawSection[] = [];
  for (const s of sections) {
    const prev = out[out.length - 1];
    const unit = prev ? (prev.end - prev.start) / prev.repeat : 0;
    const sameUnit = !!prev && prev.group !== -1 && prev.group === s.group
      && s.repeat === 1 && s.end - s.start === unit;
    if (sameUnit) { prev.end = s.end; prev.repeat++; }
    else out.push({ ...s });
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

  for (let i = 0; i + 1 < sections.length; i++) {
    const ga = sections[i].group, gb = sections[i + 1].group;
    if (ga === -1 || gb === -1 || ga === gb) continue;
    const fwd = occ.get(ga)!.every(k => sections[k + 1]?.group === gb); // A 뒤에는 늘 B
    const bwd = occ.get(gb)!.every(k => sections[k - 1]?.group === ga); // B 앞에는 늘 A
    const singleA = single(ga), singleB = single(gb);
    if (!((fwd && bwd) || ((fwd || bwd) && (singleA || singleB)))) continue;

    const pairs = occ.get(ga)!.filter(k => sections[k + 1]?.group === gb);
    if (pairs.every(k => lines[sections[k + 1].start].breakBefore)) continue;

    // 합친 구간은 "몸통" 쪽 그룹을 따름 (한 줄짜리가 앞에 붙은 경우엔 뒤쪽 그룹)
    const group = singleA && !singleB ? gb : ga;
    const heads = new Set(pairs);
    const out: RawSection[] = [];
    for (let k = 0; k < sections.length; k++) {
      if (heads.has(k)) { out.push({ start: sections[k].start, end: sections[k + 1].end, group, repeat: 1 }); k++; }
      else out.push({ ...sections[k] });
    }
    return out;
  }
  return null;
}

// 조각 정리 순서: 자투리 흡수 → (붙어 다니는 조각 합치기 ↔ 연속 반복 접기) 를 더 바뀌지 않을 때까지
function tidySections(sections: RawSection[], lines: Line[]): RawSection[] {
  let cur = absorbOrphans(sections, lines);
  for (let guard = 0; guard < 500; guard++) {
    const merged = mergeCompanions(cur, lines);
    if (merged) { cur = merged; continue; }
    const collapsed = collapseRepeats(cur);
    if (collapsed.length === cur.length) break;
    cur = collapsed;
  }
  return cur;
}

// 정리가 끝난 섹션으로 반복 그룹을 다시 세고, 많이 차지하는 순서로 id 를 매김
function regroup(sections: RawSection[]): Group[] {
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
  // 점수 = 그 그룹이 차지하는 줄 수, 동점이면 처음 등장이 늦은 쪽(후렴은 보통 벌스 뒤)
  groups.sort((x, y) => y.score - x.score || y.occ[0].start - x.occ[0].start);
  groups.forEach((g, id) => { g.id = id; g.occ.forEach(s => (s.group = id)); });
  return groups;
}

// ---------- 6. 라벨링 ----------
function labelSections(sections: RawSection[], groups: Group[], ssm: Float32Array[]): LabeledSection[] {
  if (!groups.length) {
    return sections.map((s, k) => ({ ...s, type: 'verse', label: `Verse ${k + 1}` })); // 반복이 없으면 전부 Verse
  }
  const chorusId = groups[0].id; // 가장 많은 줄을 차지하는 반복 그룹
  const chorusIdx = sections.map((s, k) => (s.group === chorusId ? k : -1)).filter(k => k >= 0);
  const firstC = chorusIdx[0], lastC = chorusIdx[chorusIdx.length - 1];
  const chorusLines: number[] = [];
  sections.forEach(s => { if (s.group === chorusId) for (let k = s.start; k < s.end; k++) chorusLines.push(k); });

  // 다른 반복 그룹의 성격: 후렴 바로 앞 → Pre-Chorus, 바로 뒤 → Post-Chorus
  const groupType: Record<number, DetailedType> = {};
  for (const g of groups) {
    if (g.id === chorusId) { groupType[g.id] = 'chorus'; continue; }
    let before = 0, after = 0, total = 0;
    sections.forEach((s, k) => {
      if (s.group !== g.id) return;
      total++;
      if (sections[k + 1] && sections[k + 1].group === chorusId) before++;
      if (sections[k - 1] && sections[k - 1].group === chorusId) after++;
    });
    if (before * 2 >= total) groupType[g.id] = 'pre-chorus';
    else if (after * 2 >= total) groupType[g.id] = 'post-chorus';
    else groupType[g.id] = 'refrain';
  }

  const chorusLen = groups[0].len;
  // 섹션 줄들이 후렴 줄과 얼마나 닮았는지 (아웃트로 판별용)
  const nearChorus = (s: RawSection): number => {
    let sum = 0;
    for (let k = s.start; k < s.end; k++) sum += Math.max(0, ...chorusLines.map(c => ssm[k][c]));
    return sum / (s.end - s.start);
  };

  // 후렴이 연달아 두 번 나와도 "후렴 덩어리" 1개로 셈 (브릿지 판별용)
  const chorusBlocksBefore = (k: number): number =>
    chorusIdx.filter((c, i) => c < k && chorusIdx[i - 1] !== c - 1).length;

  const last = sections.length - 1;
  const typeOf = (s: RawSection, k: number): DetailedType => {
    const size = s.end - s.start;
    if (s.group !== -1) return groupType[s.group];
    if (k === 0 && k < firstC && size <= 2 && sections.length > 2 && sections[1].group === -1) return 'intro';
    if (k > lastC && k === last) {
      if (size <= Math.max(2, chorusLen / 2) || nearChorus(s) >= 0.5) return 'outro';
      // 마지막 후렴 뒤에 다른 구절이 먼저 있었으면(그게 브릿지) 이건 곡을 마무리하는 부분.
      // 마지막 후렴이 변형돼 반복으로 안 잡힌 경우에 흔함 (… Chorus · Bridge · 변형 후렴)
      if (k - 1 > lastC && chorusBlocksBefore(k) >= 2) return 'outro';
    }
    // 후렴이 두 번 나온 뒤의 반복 없는 구절 = 브릿지.
    // 뒤에 후렴이 또 나오는 경우뿐 아니라, 곡 끝까지 후렴이 다시 안 나오고 그 뒤에 구절이 더 있는 경우도 포함
    if (chorusBlocksBefore(k) >= 2 && k < last) return 'bridge';
    return 'verse';
  };

  const types = sections.map((s, k) => COARSE_TYPE[typeOf(s, k)]);

  const labels = makeLabels(sections.map((s, k) => ({ type: types[k], group: s.group })));
  return sections.map((s, k) => ({ ...s, type: types[k], label: labels[k] }));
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

// ---------- 공개 API ----------
export function segment(text: string, options?: Partial<SegmentOptions>): SegmentResult {
  const opt: SegmentOptions = { ...DEFAULTS, ...options };
  const lines = parseLines(text);
  const n = lines.length;
  if (!n) return { lines: [], ssm: [], groups: [], sections: [] };

  const ssm = buildSSM(lines);
  const runs = findRuns(ssm, opt);
  const pieces = buildPieces(runs, lines);
  groupPieces(pieces, runs, ssm, opt);
  const tidy = tidySections(buildSections(lines, pieces), lines);
  const groups = regroup(tidy);
  const sections = labelSections(tidy, groups, ssm);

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

/** [Verse 1] ... 형식 텍스트로 출력 (lyrics-structure 등 파서와 호환) */
export function toTaggedText(result: SegmentResult): string {
  return result.sections.map(s => `[${s.label}]\n${s.lines.join('\n')}`).join('\n\n');
}

/** 반복되는 구절은 처음 한 번만 남긴 정리본 (곧바로 이어 반복된 구간도 한 번 분량만 남김) */
export function toDedupedText(result: SegmentResult, options?: Partial<DedupeOptions>): string {
  const o: DedupeOptions = { labels: true, markRepeats: false, ...options };
  const seen = new Set<number>();
  const out: string[] = [];
  for (const s of result.sections) {
    if (s.group !== -1 && seen.has(s.group)) {
      if (o.markRepeats) out.push(`[${s.label} 반복]`);
      continue;
    }
    if (s.group !== -1) seen.add(s.group);
    const once = s.repeat > 1 ? s.lines.slice(0, s.lines.length / s.repeat) : s.lines;
    const mark = o.markRepeats && s.repeat > 1 ? `\n[${s.label} ×${s.repeat}]` : '';
    out.push((o.labels ? `[${s.label}]\n` : '') + once.join('\n') + mark);
  }
  return out.join('\n\n');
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
