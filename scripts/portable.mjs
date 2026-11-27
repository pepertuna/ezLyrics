/**
 * 설치 없이 실행되는 단일 exe(포터블) 만들기 — npm run app:portable
 * tauri build --no-bundle 로 만든 exe 를 release/easyLyrics_<버전>_portable.exe 로 복사함.
 * (웹 화면 파일은 exe 안에 들어 있어 이 파일 하나만 있으면 실행됨. 윈도우 10·11 기본 WebView2 사용)
 * 실행하면 exe 옆에 easyLyrics_data 폴더(웹뷰 캐시)가 생김. AppData 에는 아무것도 남기지 않음.
 * 주의: 포터블 빌드 뒤 src-tauri/target/release/easylyrics.exe 도 포터블 버전이 되므로,
 *       설치 파일은 npm run app:build 로 다시 만들 것
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));

// --features portable: 웹뷰 데이터를 AppData 대신 exe 옆 easyLyrics_data 폴더에 저장 (src-tauri/src/lib.rs)
execSync('npx tauri build --no-bundle --features portable', { cwd: root, stdio: 'inherit' });

const src = path.join(root, 'src-tauri', 'target', 'release', 'easylyrics.exe');
const outDir = path.join(root, 'release');
const out = path.join(outDir, `${conf.productName}_${conf.version}_portable.exe`);
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(src, out);
console.log(`\n포터블 exe: ${out} (${(fs.statSync(out).size / 1024 / 1024).toFixed(1)}MB)`);
