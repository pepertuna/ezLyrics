# ProPresenter 7 `.pro` / `.proBundle` 파일 형식

> 이 문서만 읽어도 `.pro` 파일을 디코딩하거나 직접 만들 수 있도록 쓴 자기완결형 설명서다.
> 다른 AI 에게 붙여 넣거나 첨부해서 써도 된다.
> 실제 파일 3개(ProPresenter 17.x, Windows, 한국어 찬양곡)를 바이트 단위로 풀어서 확인했다.
> 각 항목의 **확신도** 표기: ✅ 실제 값과 RTF 로 교차 확인 · 🟡 값은 보았으나 의미는 추정 · ⚪ 공개 스키마 기준이며 샘플에는 없음

참고 구현: [`scripts/propresenter/decode_pro.py`](../scripts/propresenter/decode_pro.py) (Python 3.8+, 외부 라이브러리 없음)

```powershell
python scripts/propresenter/decode_pro.py example_file decoded
```

---

## 1. 한눈에 보기

```
곡.proBundle  (ZIP)
├── 곡.pro                      ← 프레젠테이션 본체 (protobuf 바이너리)
├── Media/<배경영상>.mp4        ← 슬라이드가 참조하는 미디어 사본
└── PDF/                         ← 비어 있음
```

`.pro` 안의 데이터 흐름:

```
Presentation
├── name                          곡 제목
├── cue_groups[]                  그룹 = "구절 1", "코러스" … 와 그 그룹의 슬라이드 ID 목록
├── arrangements[]                그룹 재생 순서 (샘플에서는 비어 있음)
└── cues[]                        슬라이드 1장 = cue 1개
    └── actions[]
        ├── type 11 슬라이드 → elements[] → 텍스트 요소 → RTF 문자열(가사) + 서식
        │                    └── notes (슬라이드 노트, RTF)
        └── type 2  미디어   → 배경 영상 경로
```

가사를 얻는 최단 경로: **`cue_groups` 순서대로 → 각 그룹의 cue UUID → 해당 cue 의 텍스트 요소 RTF → 일반 텍스트**.

---

## 2. `.proBundle` (ZIP 컨테이너) ✅

- 일반 ZIP(deflate). 표준 라이브러리로 바로 연다.
- **함정: 파일명 UTF-8 플래그(general purpose bit 11, `0x800`)가 꺼진 채로 UTF-8 바이트가 들어 있다.**
  그대로 풀면 한글 파일명이 깨진다. 플래그가 꺼져 있으면 `name.encode('cp437').decode('utf-8')` 로 되돌린다.
- `.pro` 는 번들 최상위에 1개. 미디어는 `Media/<파일명>` 에 들어 있다.
  `.pro` 안의 상대 경로는 `Media/Assets/<파일명>` 이므로, 번들에서 찾을 때는 **파일명(basename)으로 매칭**한다.

---

## 3. protobuf 기초 (스키마 없이 읽기)

`.pro` 는 `.proto` 파일 없이도 wire format 만으로 읽을 수 있다.

| wire type | 의미 | 이 형식에서의 용도 |
|---|---|---|
| 0 | varint | enum, bool, 정수, Unix 시각 |
| 1 | 64비트 little-endian | **double** (좌표, 크기, 폰트 크기, 각도) |
| 2 | 길이 + 바이트 | 문자열(UTF-8), 하위 메시지, RTF |
| 5 | 32비트 little-endian | **float** (색상 성분) |

자주 나오는 공통 타입:

| 타입 | 구조 | 비고 |
|---|---|---|
| UUID | `{1: "a0529b12-ea7f-…"}` | 문자열 하나를 감싼 하위 메시지 |
| Color | `{1: r, 2: g, 3: b, 4: a}` float32, 0.0~1.0 | **값이 0인 성분은 필드 자체가 생략된다.** 검정 불투명 = `{4: 1.0}` |
| Point / Size | `{1: x, 2: y}` / `{1: w, 2: h}` double | 0 이면 생략 |
| Rect | `{1: Point origin, 2: Size size}` | |
| Timestamp | `{1: Unix 초}` | |

> 기본값(0, false, 빈 문자열)은 protobuf 규칙상 **저장되지 않는다.** 필드가 없으면 0 으로 간주한다.

아래 표의 경로 표기 `13.10.23.2.1.1.1.13.5` 는 "필드 13 → 그 안의 필드 10 → … → 필드 5" 를 뜻한다.

---

## 4. Presentation (파일 최상위)

| 필드 | 이름 | 타입 | 확신도 | 샘플 값 / 설명 |
|---|---|---|---|---|
| 1 | application_info | msg | 🟡 | `1: 2` 플랫폼(2=Windows), `2: {1: 10, 4: "19045"}` OS 버전, `3: 1` 앱(ProPresenter), `4: {1: 17, 4: "285212710"}` 앱 버전 17 |
| 2 | uuid | UUID | ✅ | |
| 3 | name | string | ✅ | 곡 제목. 샘플에서는 `.pro` 파일명(확장자 제외)과 같다 |
| 4 | last_date_used | Timestamp | ✅ | Unix 초 |
| 5 | last_modified_date | Timestamp | ✅ | Unix 초 |
| 8 | background | msg | 🟡 | 샘플: `{1: {4: 1.0}}` (검정) |
| 10 | selected_arrangement | UUID | ✅ | `arrangements` 가 비어 있어도 값이 있다 |
| 11 | arrangements | repeated msg | ⚪ | §5.2 |
| 12 | cue_groups | repeated msg | ✅ | §5.1 |
| 13 | cues | repeated msg | ✅ | §6 |
| 14 | ccli | msg | 🟡 | 샘플에서는 빈 메시지 |
| 17 | ? | msg | 🟡 | 샘플: `{5: 300.0}` (의미 미확인) |

## 5. 그룹과 배열

### 5.1 CueGroup (필드 12) ✅

| 경로 | 이름 | 타입 | 설명 |
|---|---|---|---|
| `12.1` | group | msg | |
| `12.1.1` | uuid | UUID | 그룹 ID (arrangement 가 참조) |
| `12.1.2` | name | string | `구절 1`, `코러스`, `브릿지`, `구절` … (사용자가 붙인 이름 그대로) |
| `12.1.3` | color | Color | 그룹 색. 예: `[0, 0.467, 0.8, 1]` |
| `12.1.4` | hot_key | msg | `{1: 키코드}` 🟡 |
| `12.1.5` / `12.1.6` | application_group uuid / name | | 템플릿 그룹 연결. 샘플에서 name 은 `12.1.2` 와 같음 |
| `12.2` | cue_identifiers | repeated UUID | **이 그룹에 속한 슬라이드(cue) UUID, 표시 순서대로** |

`cue_groups` 의 나열 순서가 ProPresenter 화면의 그룹 순서다.
**같은 가사가 반복돼도 cue 는 한 번만 저장되고**, 반복 재생은 arrangement 로 표현한다.

### 5.2 Arrangement (필드 11) ⚪

| 경로 | 이름 | 타입 |
|---|---|---|
| `11.1` | uuid | UUID |
| `11.2` | name | string |
| `11.3` | group_identifiers | repeated UUID (그룹 UUID, 같은 그룹이 여러 번 나올 수 있음) |

샘플 3개 모두 비어 있었다. 비어 있으면 `cue_groups` 순서를 그대로 쓴다.

---

## 6. Cue (필드 13) = 슬라이드 1장

| 경로 | 이름 | 타입 | 확신도 | 설명 |
|---|---|---|---|---|
| `13.1` | uuid | UUID | ✅ | `12.2` 가 참조하는 ID |
| `13.4` / `13.6` | completion target / action uuid | UUID | 🟡 | 샘플은 전부 0 UUID |
| `13.5` | completion_action_type | enum | 🟡 | 샘플 `1` |
| `13.10` | actions | repeated msg | ✅ | 샘플은 cue 마다 액션 2개: 슬라이드 + 미디어 |

### 6.1 Action 공통

| 필드 | 이름 | 설명 |
|---|---|---|
| 1 | uuid | |
| 2 | name | 미디어 액션의 이름 (예: 영상 파일명) |
| 3 | label | `{2: 텍스트, 3: Color}` — 슬라이드 라벨. 샘플에서는 배경 영상 이름이 들어 있었다 |
| 6 | is_enabled | `1` |
| 9 | **type** | **`11` = 프레젠테이션 슬라이드, `2` = 미디어** ✅ |
| 20 | media | type 2 일 때 §6.4 |
| 23 | slide | type 11 일 때 §6.2 |

### 6.2 슬라이드 액션 (`13.10.23`)

```
13.10.23            SlideType
└── .2              PresentationSlide
    ├── .1          Slide (base_slide)
    │   ├── .1      repeated Slide.Element      ← §6.3
    │   ├── .5      background_color  (Color)   샘플: 검정 {4: 1.0}
    │   ├── .6      size {1: 1920.0, 2: 1080.0}
    │   └── .7      uuid
    ├── .2          notes  (Graphics.Text 비슷한 구조, .1 에 RTF)   ← 슬라이드 노트
    └── .4          "" (빈 문자열)
```

> **함정:** cue 하나에서 RTF 문자열이 2개 나온다. 첫 번째는 화면에 뜨는 가사, 두 번째(`13.10.23.2.2.1`)는 **슬라이드 노트**다.
> 노트는 ArialMT 50pt, 왼쪽 정렬이고 샘플에서는 전부 비어 있었다. 가사만 원하면 `.1.1` 아래 요소만 본다.

### 6.3 텍스트 요소 (`13.10.23.2.1.1` = Slide.Element)

`Slide.Element.1` 이 Graphics.Element 다. 가사 RTF 의 전체 경로는 **`13.10.23.2.1.1.1.13.5`** 다.

**Graphics.Element** (`…​.1.1.1`, 아래에서는 `E` 로 줄임)

| 경로 | 이름 | 타입 | 확신도 | 샘플 값 |
|---|---|---|---|---|
| `E.1` | uuid | UUID | ✅ | |
| `E.2` | name | string | 🟡 | 없음 |
| `E.3` | bounds | Rect | ✅ | x=0, y=135, w=1920, h=810 (위아래 135px 여백) |
| `E.5` | opacity | double | ✅ | 1.0 |
| `E.8` | path | msg | 🟡 | 사각형 도형 정의 (꼭짓점 좌표) |
| `E.9` | fill | msg | 🟡 | `{1: Color(0.118, 0.565, 1, 1)}` — 사용 여부 플래그가 없어 **꺼져 있음** |
| `E.10` | stroke (박스 테두리) | msg | 🟡 | `{2: 3.0 두께, 3: 흰색}` — 꺼져 있음 |
| `E.11` | shadow (박스 그림자) | msg | 🟡 | 각도 315, 거리 5, 블러 5, 불투명도 0.75 — 꺼져 있음 |
| `E.12` | feather | msg | 🟡 | `{2: 0.05}` |
| `E.13` | **text** | Graphics.Text | ✅ | 아래 |

**Graphics.Text** (`E.13`, 아래에서는 `T`)

| 경로 | 이름 | 타입 | 확신도 | 설명 |
|---|---|---|---|---|
| `T.3` | attributes | msg | ✅ | **기본 서식 (폰트·색·정렬)** — 아래 표 |
| `T.4` | shadow (글자 그림자) | msg | ✅ | 아래 표 |
| `T.5` | **rtf_data** | bytes(UTF-8) | ✅ | **가사 본문 + 서식 RTF.** §7 |
| `T.6` | vertical_alignment | enum | 🟡 | `1` (가운데로 추정. 0=위, 2=아래) |
| `T.8` | margins | msg | 🟡 | 빈 메시지(여백 0) |
| `T.9` | ? | bool | 🟡 | `1` |
| `T.11` | transform_delimiter | string | 🟡 | `"  •  "` |
| `T.12` | chord_pro 설정 | msg | 🟡 | `{3: {4: 1.0}}` |

**Text.Attributes** (`T.3`) — 폰트 설정 ✅

| 경로 | 이름 | 타입 | 샘플 값 | 대응 RTF |
|---|---|---|---|---|
| `T.3.1` | font | msg | ↓ | `\fonttbl\f0\fnil Pretendard-Light;` |
| `T.3.1.1` | font.name (PostScript 이름) | string | `Pretendard-Light` | |
| `T.3.1.2` | font.size (pt) | double | `100.0` | `\fs200` (RTF 는 반 포인트) |
| `T.3.1.9` | font.family | string | `Pretendard-Light` (노트는 `Arial`) | |
| `T.3.1.10` | font.face | string | `Regular` | |
| `T.3.2` | capitalization | enum | `1` 🟡 | |
| `T.3.3` | text_solid_fill (글자색) | Color | 흰색 `[1,1,1,1]` | `\cf1` → 색표 1번 = 흰색 |
| `T.3.6` | paragraph_style | msg | ↓ | |
| `T.3.6.1` | alignment | enum | `2` = 가운데 (0 왼쪽, 1 오른쪽, 3 양쪽) | `\qc` |
| `T.3.6.5` | line_height_multiple | double | `1.0` | `\sl240\slmult1` |
| `T.3.6.8` | line_spacing (pt) | double | `2.0` | `\slleading40` (twip, 1pt = 20) |
| `T.3.11` | stroke_width (글자 외곽선) | double | `3.0` | `\strokewidth60` (1/20 단위) |
| `T.3.12` | stroke_color | Color | 검정 `{4: 1.0}` | `\strokec2` → 색표 2번 = 검정 |
| `T.3.13` | custom_attributes | repeated msg | 🟡 | 문자 범위별 서식 |

굵게·기울임·밑줄·취소선은 모두 꺼져 있다(필드 생략, RTF `\b0\i0\ul0\strike0`).

**글자 그림자** (`T.4`) ✅

| 경로 | 이름 | 샘플 값 |
|---|---|---|
| `T.4.2` | angle (도) | `317.0` |
| `T.4.3` | offset (거리) | `9.0` |
| `T.4.4` | radius (블러) | `10.0` |
| `T.4.5` | color | 검정 `{4: 1.0}` |
| `T.4.6` | opacity | `1.0` |
| `T.4.7` | enabled | `1` (켜짐) |

> 샘플 3곡은 모든 슬라이드의 서식이 위 값으로 동일했다(교회 템플릿 하나를 공유한 것으로 보임).

### 6.4 미디어 액션 (`13.10.20`) ✅

```
13.10.20.5          media element
├── .1              uuid
├── .2              URL
│   ├── .1          절대 경로   "C:\Users\<사용자>\Documents\ProPresenter\Media\Assets\<이름>.mp4"
│   ├── .3          플랫폼 enum (2 = Windows) 🟡
│   └── .4          { 1: 10 (루트 종류 🟡), 2: "Media/Assets/<이름>.mp4" }  ← 상대 경로
├── .3              { 5: "h264" } 코덱
└── .6              영상 크기 {…1.5: {1: 1920, 2: 1080}} 등 재생 설정
```

슬라이드마다 같은 배경 영상 액션이 반복 저장된다.

---

## 7. RTF 본문 해석 ✅

가사는 `T.5` 에 macOS Cocoa 스타일 RTF 로 들어 있다. 실제 구조(가사는 `…` 로 줄임):

```rtf
{\rtf0\ansi\ansicpg1252
{\fonttbl\f0\fnil Pretendard-Light;}
{\colortbl;\red255\green255\blue255;\red0\green0\blue0;\red255\green255\blue255;\red0\green0\blue0;}
{\*\expandedcolortbl;…}{\*\listtable}{\*\listoverridetable}
\uc1\paperw38399\margl0\margr0\margt0\margb0
\pard\li0\fi0\ri0\qc\sb0\sa0\sl240\slmult1\slleading40
\f0\b0\i0\ul0\strike0\fs200\expnd0\expndtw0\cf1\strokewidth60\strokec2\nosupersub\ulc0\highlight3\cb3
\u-20328 ? \u-17612 ?\u-14905 ? …\par
\pard … (둘째 줄, 같은 서식 반복) …
}
```

디코딩 규칙:

1. `{\fonttbl …}`, `{\colortbl …}`, `{\*…}` 그룹은 통째로 건너뛴다.
2. **한글은 `\uN` 으로 저장되고 N 은 16비트 부호 있는 정수**다. 음수면 65536 을 더한다.
   예: `\u-20328` → 45208 → `나`.
3. `\uc1` 이므로 `\uN` 뒤의 **대체 문자 1개(`?`)는 버린다.** 그 뒤의 공백은 실제 띄어쓰기다(`\u-20328 ? \u-17612` = "나 무…").
4. `\par`, `\line` → 줄바꿈. **슬라이드 안의 각 줄이 `\par` 로 끝나는 한 문단**이다.
5. `\'hh` 는 `\ansicpg` 코드페이지(cp1252) 바이트. 한국어 샘플에는 나오지 않았다.
6. BMP 밖 문자는 `\uN` 두 개(서로게이트 쌍)로 온다. UTF-16 으로 합친다.
7. 색 인덱스: `\cfN`, `\strokecN`, `\cbN` 은 `\colortbl` 의 N 번째 항목(0번은 "자동").
   샘플 색표: 1=흰색, 2=검정, 3=흰색(투명, `\cb3` 배경용), 4=검정.

참고 구현의 `rtf_to_text()` 가 위 규칙을 그대로 구현한다.

**`.pro` 를 직접 만들 때:** `T.5` 의 RTF 와 `T.3` 의 구조화 서식을 **둘 다 같은 값으로** 채워야 한다.
ProPresenter 는 RTF 를 실제 렌더링에 쓰고, `T.3` 은 편집 UI 기본값으로 쓰는 것으로 보인다 🟡.

---

## 8. 디코딩 의사코드

`get(msg, a, b, …)` = 필드 a → b → … 의 첫 값, `all_of(msg, n)` = 필드 n 의 모든 값.

```python
pres = open('곡.pro', 'rb').read()
cues = {uuid(get(c, 1)): c for c in all_of(pres, 13)}
for cg in all_of(pres, 12):                              # 그룹, 화면 순서대로
    name = get(cg, 1, 2).decode()                        # "구절 1"
    for cue_id in (uuid(x) for x in all_of(cg, 2)):      # 그룹 안 슬라이드 순서
        for action in all_of(cues[cue_id], 10):
            if get(action, 9) == 11:                     # 슬라이드 액션
                base = get(action, 23, 2, 1)             # PresentationSlide.base_slide
                for el in all_of(base, 1):               # Slide.Element
                    rtf = get(el, 1, 13, 5)              # Graphics.Element.text.rtf_data
                    if rtf:
                        print(name, rtf_to_text(rtf.decode()))
```

## 9. 주의할 점 모음

| 함정 | 대처 |
|---|---|
| ZIP 파일명이 cp437 로 보임 | UTF-8 플래그가 없으면 `cp437 → utf-8` 재해석 |
| cue 하나에 RTF 가 2개 | 두 번째는 슬라이드 노트(`.2.2.1`). 가사는 `.2.1.1.*.1.13.5` |
| 색상 필드가 빠져 있음 | 0 인 성분은 생략됨. 없으면 0.0 |
| 좌표가 `1919.999999…` | double 오차. 반올림해서 쓴다 |
| 반복 가사가 한 번만 있음 | 반복은 arrangement(필드 11)로 표현. 비어 있으면 그룹 순서 그대로 |
| Windows 콘솔에서 한글이 깨짐 | 데이터 문제가 아니다. `python -I` 는 `PYTHONIOENCODING` 을 무시하므로, 출력은 파일에 UTF-8 로 쓰거나 `sys.stdout.reconfigure(encoding='utf-8')` |
| 미디어 절대 경로에 원래 PC 사용자 이름이 들어 있음 | 다른 PC 에서는 상대 경로(`URL.4.2`)나 번들 안 `Media/` 를 쓴다 |
