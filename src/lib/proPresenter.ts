/**
 * 구절 분석 결과 → ProPresenter 7 파일(.proBundle).
 *
 * 형식 설명은 docs/propresenter-pro-format.md. 슬라이드 서식(글꼴 · 크기 · 색 · 외곽선 · 그림자 · 글상자 위치)은
 * 교회에서 실제로 쓰는 .pro 파일 3개(example_file/)와 똑같은 값으로 채움 — Pretendard-Light 100pt, 흰 글자,
 * 검정 외곽선 3pt, 그림자 317° 9 · 10, 가운데 정렬, 1920×1080 화면에 위아래 135px 여백.
 *
 * - 그룹(구절 1 · 코러스 …)은 가사가 같은 구절마다 한 번만 만들고, 곡 순서(반복 포함)는 배열(arrangement)로 넣음
 * - 슬라이드는 구절을 linesPerSlide 줄씩 나눔 (예시 파일은 모두 두 줄씩)
 * - 배경 영상은 넣지 않음 (ProPresenter 에서 테마 · 배경을 따로 입히면 됨)
 */
import {
  normalize,
  TYPE_NAMES,
  TYPE_NAMES_KO,
  type SectionType,
  type SegmentResult,
} from './lyricsSegmenter';

export interface ProPresenterOptions {
  /** 슬라이드 한 장에 넣을 줄 수 (기본 2) */
  linesPerSlide: number;
}

// ---------- protobuf 쓰기 (스키마 없이 wire format 만) ----------
type Bytes = Uint8Array;
const enc = new TextEncoder();

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}
const concat = (parts: Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const tag = (field: number, wire: number) => varint(field * 8 + wire);
/** varint 필드 (enum · bool · 정수) */
const u = (field: number, n: number): Bytes => new Uint8Array([...tag(field, 0), ...varint(n)]);
/** double 필드 */
const d = (field: number, x: number): Bytes => {
  const t = tag(field, 1);
  const b = new Uint8Array(t.length + 8);
  b.set(t, 0);
  new DataView(b.buffer).setFloat64(t.length, x, true);
  return b;
};
/** float 필드 */
const f = (field: number, x: number): Bytes => {
  const t = tag(field, 5);
  const b = new Uint8Array(t.length + 4);
  b.set(t, 0);
  new DataView(b.buffer).setFloat32(t.length, x, true);
  return b;
};
/** 길이가 붙는 필드 (하위 메시지 · 바이트) */
const raw = (field: number, body: Bytes): Bytes => concat([new Uint8Array([...tag(field, 2), ...varint(body.length)]), body]);
/** 하위 메시지 */
const m = (field: number, ...parts: Bytes[]): Bytes => raw(field, concat(parts));
/** 문자열 */
const s = (field: number, text: string): Bytes => raw(field, enc.encode(text));

// ---------- 공통 타입 ----------
const uuidMsg = (field: number, id: string) => m(field, s(1, id));
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
/** Color {1:r 2:g 3:b 4:a} — 0 인 성분은 ProPresenter 처럼 빼고 씀 */
const color = (field: number, [r, g, b, a]: readonly number[]) =>
  m(field, ...[r, g, b, a].flatMap((x, i) => (x ? [f(i + 1, x)] : [])));
const BLACK = [0, 0, 0, 1] as const;
const WHITE = [1, 1, 1, 1] as const;

function newUuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  const h = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  h[12] = '4';
  h[16] = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  const x = h.join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// ---------- 그룹 색 · 단축키 (예시 파일 값) ----------
// 구절 1·2·3 은 파랑 계열 진하기만 다르고, 코러스 분홍 · 브릿지 보라. 나머지는 ProPresenter 기본 그룹과 비슷한 색
const VERSE_COLORS = [
  [0, 0.46666666865348816, 0.800000011920929, 1],
  [0, 0.3490196168422699, 0.6000000238418579, 1],
  [0, 0.23529411852359772, 0.4000000059604645, 1],
] as const;
const TYPE_COLORS: Record<SectionType, readonly number[]> = {
  verse: VERSE_COLORS[0],
  'pre-chorus': [0.800000011920929, 0.4000000059604645, 0, 1],
  chorus: [0.800000011920929, 0, 0.30588236451148987, 1],
  bridge: [0.4627451002597809, 0, 0.800000011920929, 1],
  outro: [0.4, 0.4, 0.4, 1],
};
// 예시 파일의 단축키 값: 구절 1 → 1, 구절 2 → 19, 구절 3 → 4, 코러스 → 3, 브릿지 → 2
const VERSE_HOTKEYS = [1, 19, 4];
const TYPE_HOTKEYS: Partial<Record<SectionType, number>> = { chorus: 3, bridge: 2 };

/** "Verse 2" → "구절 2", "Chorus" → "코러스" */
function koreanName(label: string, type: SectionType): string {
  const num = label.slice(TYPE_NAMES[type].length).trim();
  return TYPE_NAMES_KO[type] + (num ? ` ${num}` : '');
}

// ---------- 슬라이드 RTF ----------
// 예시 파일과 같은 머리말(글꼴표 · 색표). 색표 1=흰색(글자) 2·4=검정(외곽선) 3=투명 흰색(배경)
const RTF_HEAD =
  '{\\rtf0\\ansi\\ansicpg1252{\\fonttbl\\f0\\fnil Pretendard-Light;}' +
  '{\\colortbl;\\red255\\green255\\blue255;\\red0\\green0\\blue0;\\red255\\green255\\blue255;\\red0\\green0\\blue0;}' +
  '{\\*\\expandedcolortbl;\\csgenericrgb\\c100000\\c100000\\c100000\\c100000;\\csgenericrgb\\c0\\c0\\c0\\c100000;' +
  '\\csgenericrgb\\c100000\\c100000\\c100000\\c0;\\csgenericrgb\\c0\\c0\\c0\\c100000;}' +
  '{\\*\\listtable}{\\*\\listoverridetable}\\uc1\\paperw38399\\margl0\\margr0\\margt0\\margb0';
// 문단(줄)마다 붙는 서식. 예시 파일은 첫 줄 외곽선 색이 2번, 둘째 줄부터 4번(둘 다 검정)
const rtfPara = (first: boolean) =>
  '\\pard\\li0\\fi0\\ri0\\qc\\sb0\\sa0\\sl240\\slmult1\\slleading40\\f0\\b0\\i0\\ul0\\strike0\\fs200' +
  `\\expnd0\\expndtw0\\cf1\\strokewidth60\\strokec${first ? 2 : 4}\\nosupersub\\ulc0\\highlight3\\cb3`;
// 슬라이드 노트(비어 있음) — 예시 파일 그대로
const NOTES_RTF =
  '{\\rtf0\\ansi\\ansicpg1252{\\fonttbl\\f0\\fnil ArialMT;}{\\colortbl;\\red0\\green0\\blue0;\\red255\\green255\\blue255;\\red255\\green255\\blue255;}' +
  '{\\*\\expandedcolortbl;\\csgenericrgb\\c0\\c0\\c0\\c100000;\\csgenericrgb\\c100000\\c100000\\c100000\\c100000;\\csgenericrgb\\c100000\\c100000\\c100000\\c0;}' +
  '{\\*\\listtable}{\\*\\listoverridetable}\\uc1\\paperw12240\\margl0\\margr0\\margt0\\margb0' +
  '\\pard\\li0\\fi0\\ri0\\ql\\sb0\\sa0\\sl240\\slmult1\\slleading0\\f0\\b0\\i0\\ul0\\strike0\\fs100\\expnd0\\expndtw0' +
  '\\cf1\\strokewidth0\\strokec2\\nosupersub\\ulc0\\highlight3\\cb3}';

/** 줄 하나를 RTF 글자로. 한글 등 ASCII 밖 글자는 \uN ?(N 은 16비트 부호 있는 정수), 특수 기호는 \ 로 감쌈 */
function rtfText(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i); // UTF-16 단위 (BMP 밖 글자는 서로게이트 두 개로 나뉘어 들어옴)
    const ch = line[i];
    if (ch === '\\' || ch === '{' || ch === '}') out += '\\' + ch;
    else if (c === 9) out += '\\tab ';
    else if (c >= 0x20 && c < 0x7f) out += ch;
    else out += `\\u${c > 0x7fff ? c - 0x10000 : c} ?`;
  }
  // 제어어(\cb3) 바로 뒤에 영문 · 숫자 · 공백이 오면 제어어의 일부로 읽히므로 띄어쓰기 하나로 구분
  return /^[A-Za-z0-9 ]/.test(out) ? ' ' + out : out;
}

function slideRtf(lines: string[]): string {
  return RTF_HEAD + lines.map((l, i) => rtfPara(i === 0) + rtfText(l)).join('\\par') + '}';
}

// ---------- 슬라이드(cue) ----------
function textElement(lines: string[]): Bytes {
  // 줄마다의 글자 범위 [시작, 끝) — UTF-16 단위, 줄바꿈 한 글자 포함해 이어서 셈
  let at = 0;
  const ranges = lines.map(l => {
    const r = [at, at + l.length];
    at += l.length + 1;
    return r;
  });
  const font = m(1,
    s(1, 'Pretendard-Light'),
    d(2, 100),
    s(9, 'Pretendard-Light'),
    s(10, 'Regular'),
  );
  const attributes = m(3,
    font,
    u(2, 1),
    color(3, WHITE),
    m(6, u(1, 2), d(5, 1), d(8, 2), m(13)),
    d(11, 3),
    color(12, BLACK),
    ...ranges.map(([a, b]) => m(13, m(1, ...(a ? [u(1, a)] : []), u(2, b)), u(2, 1))),
  );
  const shadow = m(4, d(2, 317), d(3, 9), d(4, 10), color(5, BLACK), d(6, 1), u(7, 1));
  const text = m(13,
    attributes,
    shadow,
    s(5, slideRtf(lines)),
    u(6, 1),
    m(8),
    u(9, 1),
    s(11, '  •  '),
    m(12, color(3, BLACK)),
  );
  // 글상자 모양(사각형 꼭짓점) — 예시 파일 그대로
  const corner = (x: number, y: number) => {
    const p = (field: number) => m(field, ...(x ? [d(1, x)] : []), ...(y ? [d(2, y)] : []));
    return m(2, p(1), p(2), p(3));
  };
  const path = m(8, u(1, 1), corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1), m(3, u(1, 1)));
  const element = m(1,
    uuidMsg(1, newUuid()),
    m(3, m(1, d(2, 135)), m(2, d(1, 1919.999999999999), d(2, 810))),
    d(5, 1),
    path,
    m(9, color(1, [0.11764705926179886, 0.5647059082984924, 1, 1])),
    m(10, d(2, 3), color(3, WHITE)),
    m(11, d(2, 315), d(3, 5), d(4, 5), color(5, BLACK), d(6, 0.75)),
    m(12, d(2, 0.05)),
    text,
    m(14),
  );
  return m(1, element, u(4, 3), m(9, d(2, 0.5), u(3, 1), d(4, 0.052083333333333356)));
}

function cue(id: string, lines: string[]): Bytes {
  const notes = m(2,
    s(1, NOTES_RTF),
    m(2,
      m(1, s(1, 'ArialMT'), d(2, 50), s(9, 'Arial'), s(10, 'Regular')),
      color(3, BLACK),
      m(6, d(5, 1), m(13)),
      color(12, WHITE),
    ),
  );
  const slide = m(23, m(2,
    m(1, textElement(lines), color(5, BLACK), m(6, d(1, 1920), d(2, 1080)), uuidMsg(7, newUuid())),
    notes,
    s(4, ''),
  ));
  const action = m(10, uuidMsg(1, newUuid()), u(6, 1), u(9, 11), slide);
  return m(13, uuidMsg(1, id), uuidMsg(4, ZERO_UUID), u(5, 1), uuidMsg(6, ZERO_UUID), m(7), action, u(12, 1));
}

// ---------- 그룹 · 배열 ----------
interface ProGroup {
  id: string;
  name: string;
  type: SectionType;
  slides: string[][];
}

/**
 * 곡 순서대로 그룹을 만듦. 앞에서 이미 만든 그룹과 가사가 같은 구절은 새로 만들지 않고 배열에서 그 그룹을 다시 부름.
 * 같은 라벨인데 가사를 바꿔 부른 구절은 따로 그룹을 만듦 ("코러스 (2)")
 */
function buildGroups(result: SegmentResult, linesPerSlide: number): { groups: ProGroup[]; order: string[] } {
  const groups: ProGroup[] = [];
  const order: string[] = [];
  const byText = new Map<string, ProGroup>(); // 라벨 + 가사 → 그룹
  const nameCount = new Map<string, number>();
  for (const sec of result.sections) {
    const unitLen = sec.lines.length / sec.repeat;
    const unit = sec.lines.slice(0, unitLen);
    // 곧바로 되풀이한 구간(×N)은 가사가 매번 같을 때만 한 그룹을 N번 부름
    const same = sec.repeat > 1 && sec.lines.every((l, i) => normalize(l) === normalize(unit[i % unitLen]));
    const chunks = same ? Array.from({ length: sec.repeat }, () => unit) : [sec.lines];
    for (const lines of chunks) {
      const key = sec.label + '\n' + lines.map(normalize).join('\n');
      let g = byText.get(key);
      if (!g) {
        const base = koreanName(sec.label, sec.type);
        const n = (nameCount.get(base) ?? 0) + 1;
        nameCount.set(base, n);
        const slides: string[][] = [];
        const text = lines.filter(l => l.trim());
        for (let i = 0; i < text.length; i += linesPerSlide) slides.push(text.slice(i, i + linesPerSlide));
        g = { id: newUuid(), name: n > 1 ? `${base} (${n})` : base, type: sec.type, slides };
        byText.set(key, g);
        groups.push(g);
      }
      order.push(g.id);
    }
  }
  return { groups, order };
}

/** .pro 파일 내용 (protobuf) */
export function buildProFile(result: SegmentResult, title: string, options?: Partial<ProPresenterOptions>): Bytes {
  const linesPerSlide = Math.max(1, Math.round(options?.linesPerSlide ?? 2));
  const { groups, order } = buildGroups(result, linesPerSlide);
  const now = Math.floor(Date.now() / 1000);
  const arrangementId = newUuid();
  let verseNo = 0;
  const cueParts: Bytes[] = [];
  const groupParts = groups.map(g => {
    const cueIds = g.slides.map(lines => {
      const id = newUuid();
      cueParts.push(cue(id, lines));
      return id;
    });
    const verseIdx = g.type === 'verse' ? verseNo++ : -1;
    const col = verseIdx >= 0 ? VERSE_COLORS[verseIdx % VERSE_COLORS.length] : TYPE_COLORS[g.type];
    const hotkey = verseIdx >= 0 ? VERSE_HOTKEYS[verseIdx] : TYPE_HOTKEYS[g.type];
    return m(12,
      m(1,
        uuidMsg(1, g.id),
        s(2, g.name),
        color(3, col),
        ...(hotkey ? [m(4, u(1, hotkey))] : []),
        uuidMsg(5, newUuid()),
        s(6, g.name),
      ),
      ...cueIds.map(id => uuidMsg(2, id)),
    );
  });
  return concat([
    // 만든 프로그램 정보 — 예시 파일(ProPresenter 17, Windows)과 같은 값
    m(1, u(1, 2), m(2, u(1, 10), u(3, 4294967295), s(4, '19045')), u(3, 1), m(4, u(1, 17), s(4, '285212710'))),
    uuidMsg(2, newUuid()),
    s(3, title),
    m(4, u(1, now)),
    m(5, u(1, now)),
    m(8, color(1, BLACK)),
    uuidMsg(10, arrangementId),
    // 곡 순서(반복 포함). ProPresenter 에서 이 배열을 고르면 송폼대로 넘어감
    m(11, uuidMsg(1, arrangementId), s(2, 'easyLyrics'), ...order.map(id => uuidMsg(3, id))),
    ...groupParts,
    ...cueParts,
    m(14),
    m(17, d(5, 300)),
  ]);
}

// ---------- .proBundle (ZIP) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Bytes): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 압축하지 않은(stored) ZIP. 파일 이름은 UTF-8 바이트로 쓰고, ProPresenter 가 만든 번들처럼
 * UTF-8 표시(bit 11)는 켜지 않음
 */
function zip(files: { name: string; data: Bytes }[]): Bytes {
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const local: Bytes[] = [];
  const central: Bytes[] = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const crc = crc32(file.data);
    const head = new Uint8Array(30 + name.length);
    const v = new DataView(head.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 0, true);
    v.setUint16(8, 0, true); // stored
    v.setUint16(10, time, true);
    v.setUint16(12, date, true);
    v.setUint32(14, crc, true);
    v.setUint32(18, file.data.length, true);
    v.setUint32(22, file.data.length, true);
    v.setUint16(26, name.length, true);
    head.set(name, 30);
    local.push(head, file.data);

    const cen = new Uint8Array(46 + name.length);
    const c = new DataView(cen.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, file.data.length, true);
    c.setUint32(24, file.data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(38, file.name.endsWith('/') ? 0x10 : 0, true); // 폴더 표시
    c.setUint32(42, offset, true);
    cen.set(name, 46);
    central.push(cen);
    offset += head.length + file.data.length;
  }
  const cenBytes = concat(central);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, cenBytes.length, true);
  e.setUint32(16, offset, true);
  return concat([...local, cenBytes, end]);
}

/** 파일 이름에 쓸 수 없는 글자를 뺀 곡 제목 */
export function safeFileName(title: string): string {
  const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return name || 'easyLyrics';
}

/** .proBundle 파일 내용 (ZIP: 곡.pro + 빈 PDF/ 폴더 — ProPresenter 가 내보낸 번들과 같은 모양) */
export function buildProBundle(result: SegmentResult, title: string, options?: Partial<ProPresenterOptions>): Bytes {
  const name = safeFileName(title);
  return zip([
    { name: `${name}.pro`, data: buildProFile(result, name, options) },
    { name: 'PDF/', data: new Uint8Array(0) },
  ]);
}
