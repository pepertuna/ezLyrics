"""ProPresenter 7 .pro / .proBundle 디코더 (의존성 없음, Python 3.8+).

사용법:
    python decode_pro.py <파일 또는 폴더> [출력 폴더]

입력으로 .pro, .proBundle, 또는 그 둘이 들어 있는 폴더를 받는다.
곡마다 세 파일을 만든다:
    <이름>.txt      그룹 → 슬라이드 → 가사 (사람이 읽는 용도)
    <이름>.json     구조화 데이터 (그룹, 배열, 슬라이드, 서식, 미디어)
    <이름>.raw.txt  protobuf 필드를 번호 경로로 전부 덤프 (구조 분석용)

형식 설명은 docs/propresenter-pro-format.md 참고.
"""
import contextlib
import io
import json
import os
import re
import struct
import sys
import zipfile

BS = chr(92)  # 백슬래시. 일부 도구가 이스케이프를 망가뜨려서 문자 코드로 둔다.
RTF_MAGIC = b"{" + BS.encode() + b"rtf"


# ---------------------------------------------------------------- protobuf
def _varint(b, i):
    r = s = 0
    while True:
        c = b[i]
        i += 1
        r |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return r, i


def parse(b):
    """스키마 없이 protobuf 메시지를 [(필드번호, wire_type, 값)] 으로 푼다.
    올바른 메시지가 아니면 ValueError."""
    i, out = 0, []
    while i < len(b):
        k, i = _varint(b, i)
        f, t = k >> 3, k & 7
        if f == 0:
            raise ValueError("field 0")
        if t == 0:
            v, i = _varint(b, i)
        elif t == 1:
            v, i = b[i:i + 8], i + 8
        elif t == 5:
            v, i = b[i:i + 4], i + 4
        elif t == 2:
            n, i = _varint(b, i)
            v, i = b[i:i + n], i + n
        else:
            raise ValueError("wire type %d" % t)
        if i > len(b):
            raise ValueError("truncated")
        out.append((f, t, v))
    return out


def all_of(msg, n):
    return [v for f, t, v in parse(msg) if f == n] if msg else []


def get(msg, *path):
    """get(msg, 13, 3, 1) == 필드 13 → 3 → 1 의 첫 값. 없으면 None."""
    for n in path:
        r = all_of(msg, n)
        if not r:
            return None
        msg = r[0]
    return msg


def f64(v):
    return struct.unpack("<d", v)[0] if v is not None else None


def f32(v):
    return struct.unpack("<f", v)[0] if v is not None else None


def text(v):
    return v.decode("utf-8") if v is not None else None


def uuid(msg):
    """UUID 는 {1: "xxxxxxxx-...."} 형태의 하위 메시지다."""
    return text(get(msg, 1)) if msg else None


def color(msg):
    """Color 는 {1:r, 2:g, 3:b, 4:a} float32. 빠진 성분은 0."""
    if msg is None:
        return None
    return [round(f32(get(msg, i)) if get(msg, i) is not None else 0.0, 4) for i in (1, 2, 3, 4)]


def dump(b, depth=0, path=""):
    """raw.txt 용 재귀 덤프."""
    for f, t, v in parse(b):
        p = "%s.%d" % (path, f) if path else str(f)
        ind = "  " * depth
        if t == 2:
            if v.startswith(RTF_MAGIC):
                print('%s%s: "%s"' % (ind, p, v.decode("utf-8", "replace")))
                continue
            try:
                parse(v)
                print("%s%s {" % (ind, p))
                dump(v, depth + 1, p)
                print("%s}" % ind)
                continue
            except Exception:
                pass
            try:
                print('%s%s: "%s"' % (ind, p, v.decode("utf-8")))
            except UnicodeDecodeError:
                print("%s%s: bytes[%d] %s" % (ind, p, len(v), v[:32].hex()))
        elif t == 0:
            print("%s%s: %d" % (ind, p, v))
        elif t == 1:
            print("%s%s: f64 %r" % (ind, p, f64(v)))
        else:
            print("%s%s: f32 %r" % (ind, p, f32(v)))


# ---------------------------------------------------------------- RTF
_SKIP_DEST = {"fonttbl", "colortbl", "expandedcolortbl", "stylesheet", "info",
              "pict", "generator", "listtable", "listoverridetable"}


def rtf_to_text(rtf):
    """ProPresenter 가 쓰는 RTF 를 일반 텍스트로. 한글은 \\uN? 이스케이프로 들어 있다."""
    m = re.search(BS * 2 + r"ansicpg(\d+)", rtf)
    cp = "cp" + m.group(1) if m else "cp1252"
    out, i, n = [], 0, len(rtf)
    stack, skip, uc, pending = [], False, 1, 0
    while i < n:
        c = rtf[i]
        if c == "{":
            stack.append((skip, uc))
            i += 1
        elif c == "}":
            skip, uc = stack.pop() if stack else (False, 1)
            i += 1
        elif c == BS:
            i += 1
            if i >= n:
                break
            c = rtf[i]
            if c in BS + "{}":
                if not skip:
                    out.append(c)
                i += 1
            elif c == "'":
                h = rtf[i + 1:i + 3]
                i += 3
                if pending:
                    pending -= 1
                elif not skip:
                    out.append(bytes([int(h, 16)]).decode(cp, "replace"))
            elif c == "*":
                skip = True
                i += 1
            elif c in "\r\n":
                if not skip:
                    out.append("\n")
                i += 1
            else:
                m = re.match(r"([a-zA-Z]+)(-?\d+)? ?", rtf[i:])
                if not m:
                    i += 1
                    continue
                word, arg = m.group(1), m.group(2)
                i += m.end()
                if word in _SKIP_DEST:
                    skip = True
                elif word == "uc":
                    uc = int(arg)
                elif word == "u":
                    v = int(arg)
                    if v < 0:
                        v += 65536  # RTF 는 16비트 부호 있는 정수로 쓴다
                    if not skip:
                        out.append(chr(v))
                    pending = uc  # 뒤따르는 대체 문자(보통 '?')를 건너뛴다
                elif word in ("par", "line"):
                    if not skip:
                        out.append("\n")
                elif word == "tab":
                    if not skip:
                        out.append("\t")
        elif c in "\r\n":
            i += 1
        elif pending:
            pending -= 1
            i += 1
        else:
            if not skip:
                out.append(c)
            i += 1
    s = "".join(out).encode("utf-16", "surrogatepass").decode("utf-16")  # 서로게이트 쌍 합치기
    return s.strip("\n")


# ---------------------------------------------------------------- 스키마 해석
def text_style(text_msg):
    """Graphics.Text 메시지(요소의 필드 13, 또는 노트)에서 서식을 꺼낸다."""
    attrs = get(text_msg, 3) if text_msg else None
    if attrs is None:
        return None
    font = get(attrs, 1)
    para = get(attrs, 6)
    shadow = get(text_msg, 4)
    style = {
        "font": {
            "name": text(get(font, 1)),
            "size": f64(get(font, 2)),
            "family": text(get(font, 9)),
            "face": text(get(font, 10)),
        } if font else None,
        "color": color(get(attrs, 3)),
        "stroke_width": f64(get(attrs, 11)),
        "stroke_color": color(get(attrs, 12)),
        "paragraph": {
            "alignment": get(para, 1) or 0,          # 0 왼쪽, 1 오른쪽, 2 가운데, 3 양쪽
            "line_height_multiple": f64(get(para, 5)),
            "line_spacing": f64(get(para, 8)),
        } if para else None,
        "shadow": {
            "angle": f64(get(shadow, 2)),
            "offset": f64(get(shadow, 3)),
            "radius": f64(get(shadow, 4)),
            "color": color(get(shadow, 5)),
            "opacity": f64(get(shadow, 6)),
            "enabled": bool(get(shadow, 7)),
        } if shadow else None,
        "vertical_alignment": get(text_msg, 6) or 0,  # 0 위, 1 가운데, 2 아래 (추정)
    }
    return style


def element_info(el):
    """Slide.Element.element (Graphics.Element)."""
    bounds = get(el, 3)
    t = get(el, 13)
    rtf = get(t, 5) if t else None
    return {
        "uuid": uuid(get(el, 1)),
        "name": text(get(el, 2)),
        "bounds": {
            "x": f64(get(bounds, 1, 1)) or 0.0, "y": f64(get(bounds, 1, 2)) or 0.0,
            "w": f64(get(bounds, 2, 1)) or 0.0, "h": f64(get(bounds, 2, 2)) or 0.0,
        } if bounds else None,
        "opacity": f64(get(el, 5)),
        "text": rtf_to_text(rtf.decode("utf-8")) if rtf else None,
        "style": text_style(t),
        "rtf": rtf.decode("utf-8") if rtf else None,
    }


def media_info(media_action):
    """Action.media (필드 20) → 파일 경로."""
    el = get(media_action, 5) or get(media_action, 1)
    url = get(el, 2) if el else None
    return {
        "name": None,
        "absolute_path": text(get(url, 1)),
        "relative_path": text(get(url, 4, 2)),
    } if url else None


def cue_info(cue):
    info = {"uuid": uuid(get(cue, 1)), "slides": [], "media": []}
    for action in all_of(cue, 10):
        a_type = get(action, 9)
        if a_type == 11:  # 프레젠테이션 슬라이드
            pslide = get(action, 23, 2)
            base = get(pslide, 1)
            elements = [element_info(get(e, 1)) for e in all_of(base, 1)]
            size = get(base, 6)
            notes = get(pslide, 2)
            notes_rtf = get(notes, 1) if notes else None
            info["slides"].append({
                "label": text(get(action, 3, 2)),
                "size": {"w": f64(get(size, 1)), "h": f64(get(size, 2))} if size else None,
                "background_color": color(get(base, 5)),
                "elements": elements,
                "notes": rtf_to_text(notes_rtf.decode("utf-8")) if notes_rtf else "",
            })
        elif a_type == 2:  # 미디어
            m = media_info(get(action, 20))
            if m:
                m["name"] = text(get(action, 2))
                info["media"].append(m)
    return info


def decode_presentation(b, file_name=""):
    groups, cue_group = [], {}
    for cg in all_of(b, 12):
        g = get(cg, 1)
        gi = {
            "uuid": uuid(get(g, 1)),
            "name": text(get(g, 2)),
            "color": color(get(g, 3)),
            "cue_ids": [uuid(c) for c in all_of(cg, 2)],
        }
        groups.append(gi)
        for c in gi["cue_ids"]:
            cue_group[c] = gi["name"]
    cues = {}
    for c in all_of(b, 13):
        ci = cue_info(c)
        ci["group"] = cue_group.get(ci["uuid"])
        cues[ci["uuid"]] = ci
    return {
        "file": file_name,
        "uuid": uuid(get(b, 2)),
        "name": text(get(b, 3)),
        "last_used_unix": get(b, 4, 1),
        "last_modified_unix": get(b, 5, 1),
        "selected_arrangement": uuid(get(b, 10)),
        "arrangements": [{
            "uuid": uuid(get(a, 1)),
            "name": text(get(a, 2)),
            "group_ids": [uuid(x) for x in all_of(a, 3)],
        } for a in all_of(b, 11)],
        "groups": groups,
        "cues": cues,
    }


def slide_texts(cue):
    return [e["text"] for s in cue["slides"] for e in s["elements"] if e["text"] and e["text"].strip()]


def render_text(p):
    lines = ["# %s  (%s)" % (p["name"], p["file"]), ""]
    gname = {g["uuid"]: g["name"] for g in p["groups"]}
    for a in p["arrangements"]:
        mark = " (선택됨)" if a["uuid"] == p["selected_arrangement"] else ""
        lines.append("배열 '%s'%s: %s" % (a["name"], mark, " → ".join(gname.get(x, x) for x in a["group_ids"])))
    if p["arrangements"]:
        lines.append("")
    for g in p["groups"]:
        lines.append("[%s]" % g["name"])
        for k, cid in enumerate(g["cue_ids"], 1):
            lines.append("  -- 슬라이드 %d" % k)
            for t in slide_texts(p["cues"].get(cid, {"slides": []})):
                lines.extend("  " + ln for ln in t.split("\n"))
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------- 입출력
def read_pro_files(path):
    """(이름, bytes) 를 낸다. .proBundle 은 ZIP 이고 파일명 UTF-8 플래그가 빠져 있다."""
    if os.path.isdir(path):
        for f in sorted(os.listdir(path)):
            if f.lower().endswith((".pro", ".probundle")):
                yield from read_pro_files(os.path.join(path, f))
    elif path.lower().endswith(".probundle"):
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                name = info.filename
                if not info.flag_bits & 0x800:
                    try:
                        name = name.encode("cp437").decode("utf-8")
                    except UnicodeError:
                        pass
                if name.lower().endswith(".pro"):
                    yield os.path.basename(name), z.read(info)
    elif path.lower().endswith(".pro"):
        with open(path, "rb") as fh:
            yield os.path.basename(path), fh.read()


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else "decoded"
    os.makedirs(out, exist_ok=True)
    for name, data in read_pro_files(src):
        p = decode_presentation(data, name)
        base = os.path.join(out, name[:-4])
        with open(base + ".txt", "w", encoding="utf-8") as fh:
            fh.write(render_text(p))
        with open(base + ".json", "w", encoding="utf-8") as fh:
            json.dump(p, fh, ensure_ascii=False, indent=2)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            dump(data)
        with open(base + ".raw.txt", "w", encoding="utf-8") as fh:
            fh.write(buf.getvalue())
        sys.stdout.buffer.write(("ok  %s\n" % base).encode("utf-8"))


if __name__ == "__main__":
    main()
