// 구간 분할 · 라벨링 평가: 합성 곡 구조 × 빈 줄 형식 × 시드
// 실행: npm run eval:segment  (실패 사례 보기: npm run eval:segment -- --verbose  ·  특정 구조만: -- --filter 이름)
// 직접 지어낸 가사 줄(pool.mts)로 흔한 CCM 곡 구조를 만들어, 빈 줄 형식(전부 있음·없음·일부·절 안에도)과 시드를 바꿔 가며 채점한다.
// 점수: 줄마다 태그가 맞는 비율, 구간 경계 F1, 완전히 맞힌 곡 수. 분할 로직을 고친 뒤 점수가 떨어지지 않는지 확인하는 용도.
import { segment, type SectionType } from '../../src/lib/lyricsSegmenter.ts';
import { POOL } from './pool.mts';

type Mode = 'blank' | 'none' | 'partial' | 'inner';
interface Spec {
  name: string;
  form: string; // 예) "V1 PC C V2 PC C B C x2"
  len?: Partial<Record<string, number>>; // 내용 키별 줄 수 (예: {V1: 4, C: 6})
  chorusInternal?: boolean; // 후렴 안에서 첫 줄이 다시 나옴 (A B A C)
  sharedVerseStart?: boolean; // V2 의 첫 줄 = V1 의 첫 줄
  parallel?: boolean; // V2 이후 절이 V1 과 같은 멜로디(줄마다 글자 수 비슷). 기본 true
}

const SPECS: Spec[] = [
  { name: 'V C V C B C', form: 'V1 C V2 C B C' },
  { name: 'V PC C ×2 B C C', form: 'V1 PC C V2 PC C B Cx2' },
  { name: '브릿지 2번', form: 'V1 C V2 C Bx2 Cx2' },
  { name: '워십 롱폼 (B×4, 태그)', form: 'V1 Cx2 V2 Cx2 Bx4 Cx2 Tx3' },
  { name: '찬송가 후렴', form: 'V1 C V2 C V3 C V4 C', len: { V1: 4, V2: 4, V3: 4, V4: 4, C: 4 } },
  { name: '찬송가 후렴 없음', form: 'V1 V2 V3 V4', len: { V1: 4, V2: 4, V3: 4, V4: 4 } },
  { name: '벌스 두 개 먼저', form: 'V1 V2 C V3 C B C' },
  { name: '인트로·아웃트로', form: 'I V1 C V2 C B C O', len: { I: 2, O: 3 } },
  { name: '브릿지 + 마무리로 끝', form: 'V1 C V2 C B O', len: { O: 4 } },
  { name: '브릿지로 끝', form: 'V1 C V2 C X' },
  { name: '마지막 후렴 변형', form: 'V1 C V2 C B C*' },
  { name: '포스트코러스', form: 'V1 C PO V2 C PO B C PO', len: { PO: 2 } },
  { name: '후렴 안 반복 (A B A C)', form: 'V1 C V2 C B C', chorusInternal: true, len: { C: 4 } },
  { name: '짧은 곡 V C C', form: 'V1 Cx2' },
  { name: '후렴으로 시작', form: 'C V1 C V2 C' },
  { name: '마지막 후렴 전 PC', form: 'V1 PC C V2 PC C B PC C' },
  { name: '벌스 첫 줄 공유', form: 'V1 C V2 C B C', sharedVerseStart: true },
  { name: '벌스마다 한 줄 후렴구', form: 'V1+H V2+H V3+H', len: { V1: 4, V2: 4, V3: 4, H: 1 } },
  { name: '롱폼 B×2 C×2 B×2 C 태그', form: 'V1 C V2 C Bx2 Cx2 Bx2 C Tx3' },
  { name: '후렴 미세 변형', form: 'V1 C V2 C~ B C~' },
  { name: 'V C V C C', form: 'V1 C V2 Cx2' },
  { name: '짧은 후렴 (2줄) 많이', form: 'V1 C V2 C V3 C', len: { C: 2 } },
  { name: 'V PC C V PC C (브릿지 없음)', form: 'V1 PC C V2 PC C' },
  { name: '긴 벌스 8줄', form: 'V1 C V2 C B C', len: { V1: 8, V2: 8 } },
];

const COARSE: Record<string, SectionType[]> = {
  I: ['verse'], V: ['verse'], PC: ['pre-chorus'], C: ['chorus'], PO: ['chorus'],
  B: ['bridge'], X: ['bridge', 'outro'], O: ['outro'], T: ['outro', 'chorus'], H: ['verse', 'chorus'],
};
const DEFAULT_LEN: Record<string, [number, number]> = {
  I: [1, 2], V: [4, 6], PC: [2, 3], C: [4, 6], PO: [2, 2], B: [2, 4], X: [2, 4], O: [2, 4], H: [1, 1],
};

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 미세 변형: 끝 두 글자 바꾸기 (같은 줄로 볼 만큼 닮게)
const tweak = (s: string) => s.replace(/..$/, m => (m === '하네' ? '하리' : m === '하리' ? '하네' : m[1] + m[0]));

interface Built { text: string; allowed: SectionType[][]; required: Set<number>; optional: Set<number> }

function build(spec: Spec, mode: Mode, seed: number): Built {
  const rand = rng(seed);
  const pool = [...POOL];
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  let p = 0;
  const used = new Set<string>();
  const take = (n: number) => {
    const out: string[] = [];
    while (out.length < n && p < pool.length) { const l = pool[p++]; if (!used.has(l)) { out.push(l); used.add(l); } }
    return out;
  };
  // 같은 멜로디의 절: 기준 절과 줄마다 글자 수가 ±1 인 줄을 남은 줄에서 고름 (없으면 가장 가까운 줄)
  const takeLike = (ref: string[]): string[] => ref.map(r => {
    const len = r.replace(/\s/g, '').length;
    let best = -1, bd = 1e9;
    for (let i = p; i < pool.length; i++) {
      if (used.has(pool[i])) continue;
      const d = Math.abs(pool[i].replace(/\s/g, '').length - len);
      if (d < bd) { bd = d; best = i; if (d <= 1) break; }
    }
    const line = pool[best]; used.add(line); return line;
  });
  const content = new Map<string, string[]>();
  const get = (key: string, type: string): string[] => {
    if (!content.has(key)) {
      const [lo, hi] = DEFAULT_LEN[type];
      // V2 이후 절은 기본으로 V1 과 같은 줄 수 · 같은 멜로디(줄마다 글자 수 비슷)
      const v1 = type === 'V' && key !== 'V1' && spec.parallel !== false ? content.get('V1') : undefined;
      const n = spec.len?.[key] ?? v1?.length ?? lo + Math.floor(rand() * (hi - lo + 1));
      let lines = v1 && v1.length === n ? takeLike(v1) : take(n);
      if (type === 'C' && spec.chorusInternal) lines = [lines[0], lines[1], lines[0], lines[2]];
      if (key === 'V2' && spec.sharedVerseStart) lines = [get('V1', 'V')[0], ...lines.slice(1)];
      content.set(key, lines);
    }
    return content.get(key)!;
  };

  const blocks: { lines: string[]; types: SectionType[][]; key: string }[] = [];
  for (const tok of spec.form.split(/\s+/)) {
    const m = tok.match(/^([A-Z0-9+*~]+?)(?:x(\d+))?$/)!;
    const times = Number(m[2] || 1);
    const parts = m[1].split('+');
    const lines: string[] = [], types: SectionType[][] = [];
    for (const part of parts) {
      const pm = part.match(/^(PC|PO|[IVCBOTHX])(\d*)([*~]?)$/)!;
      const type = pm[1], key = pm[1] + pm[2];
      let ls: string[];
      if (type === 'T') ls = get('C', 'C').slice(-2);
      else ls = get(key, type);
      if (pm[3] === '*') ls = [...ls.slice(0, -1), take(1)[0]];
      if (pm[3] === '~') ls = ls.map(tweak);
      lines.push(...ls);
      types.push(...ls.map(() => COARSE[type]));
    }
    for (let t = 0; t < times; t++) blocks.push({ lines, types, key: m[1] });
  }

  const out: string[] = [];
  const allowed: SectionType[][] = [];
  const required = new Set<number>(), optional = new Set<number>();
  let idx = 0;
  blocks.forEach((b, k) => {
    if (k > 0) {
      const sameAsPrev = blocks[k - 1].key === b.key || (blocks[k - 1].key === 'C' && b.key.startsWith('PO'));
      (sameAsPrev ? optional : required).add(idx);
      const blank = mode === 'blank' || mode === 'inner' || (mode === 'partial' && rand() < 0.5);
      if (blank) out.push('');
    }
    b.lines.forEach((l, i) => {
      if (mode === 'inner' && i > 0 && i % 4 === 0 && b.lines.length >= 8) { out.push(''); optional.add(idx); }
      out.push(l); allowed.push(b.types[i]); idx++;
    });
  });
  // '+' 로 붙인 한 줄 후렴구 앞의 경계는 있어도 되고 없어도 됨
  if (spec.form.includes('+')) {
    let i = 0;
    for (const b of blocks) {
      b.types.forEach((t, j) => { if (j > 0 && t !== b.types[j - 1]) optional.add(i + j); });
      i += b.lines.length;
    }
  }
  return { text: out.join('\n'), allowed, required, optional };
}

interface Score { lines: number; correct: number; tp: number; fp: number; fn: number; exact: number; n: number }
const empty = (): Score => ({ lines: 0, correct: 0, tp: 0, fp: 0, fn: 0, exact: 0, n: 0 });
const add = (a: Score, b: Score) => { for (const k of Object.keys(a) as (keyof Score)[]) a[k] += b[k]; };

function evaluate(b: Built) {
  const r = segment(b.text);
  const pred: SectionType[] = [];
  const bounds = new Set<number>();
  for (const s of r.sections) {
    if (s.start > 0) bounds.add(s.start);
    const unit = (s.end - s.start) / s.repeat;
    for (let k = 1; k < s.repeat; k++) bounds.add(s.start + k * unit);
    for (let k = s.start; k < s.end; k++) pred.push(s.type);
  }
  const sc = empty();
  sc.n = 1;
  sc.lines = b.allowed.length;
  sc.correct = b.allowed.filter((a, i) => a.includes(pred[i])).length;
  for (const x of bounds) {
    if (b.required.has(x)) sc.tp++;
    else if (!b.optional.has(x)) sc.fp++;
  }
  for (const x of b.required) if (!bounds.has(x)) sc.fn++;
  sc.exact = sc.correct === sc.lines && sc.fp === 0 && sc.fn === 0 ? 1 : 0;
  const summary = r.sections.map(s => `${s.label}${s.repeat > 1 ? `×${s.repeat}` : ''}(${s.start}-${s.end})`).join(' · ');
  return { sc, summary };
}

const verbose = process.argv.includes('--verbose');
const fi = process.argv.indexOf('--filter');
const filter = fi > 0 ? process.argv[fi + 1] : '';
const MODES: Mode[] = ['blank', 'none', 'partial', 'inner'];
const SEEDS = [1, 2, 3, 4, 5];
const byMode = new Map<Mode, Score>(MODES.map(m => [m, empty()]));
const bySpec = new Map<string, Score>();
const total = empty();
for (const spec of SPECS) {
  if (filter && !spec.name.includes(filter)) continue;
  const s = empty();
  for (const mode of MODES) for (const seed of SEEDS) {
    const b = build(spec, mode, seed);
    const { sc, summary } = evaluate(b);
    add(s, sc); add(byMode.get(mode)!, sc); add(total, sc);
    if (verbose && !sc.exact) console.log(`  ✗ ${spec.name} [${mode} #${seed}] acc ${sc.correct}/${sc.lines} fp ${sc.fp} fn ${sc.fn}\n     ${summary}`);
  }
  bySpec.set(spec.name, s);
}
const f1 = (s: Score) => (2 * s.tp) / (2 * s.tp + s.fp + s.fn || 1);
const fmt = (s: Score) => `줄 정확도 ${(100 * s.correct / s.lines).toFixed(1)}%  경계 F1 ${(100 * f1(s)).toFixed(1)}%  완전 일치 ${s.exact}/${s.n}`;
for (const [name, s] of bySpec) console.log(`${s.exact === s.n ? 'OK  ' : '    '}${name.padEnd(28)} ${fmt(s)}`);
console.log('---');
for (const [m, s] of byMode) if (s.n) console.log(`형식 ${m.padEnd(8)} ${fmt(s)}`);
console.log(`전체          ${fmt(total)}`);
