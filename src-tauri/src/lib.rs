use std::path::PathBuf;

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 벅스 검색 창의 label. 이 창에는 capabilities 권한이 없음 (벅스 페이지는 앱 기능을 호출할 수 없음)
const BUGS_WINDOW: &str = "bugs";
/// 벅스 창에서 곡을 고르면 main 창으로 보내는 이벤트 (값: 곡 id 문자열)
const TRACK_PICKED_EVENT: &str = "bugs-track-picked";

/// 웹뷰 데이터(캐시 등) 폴더. None 이면 기본 위치(AppData). 포터블 빌드에서는 exe 옆 폴더
struct WebviewDataDir(Option<PathBuf>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    // 벅스 곡 페이지를 Rust 쪽에서 가져옴. 접근 가능한 주소는 capabilities/default.json 에서 제한
    .plugin(tauri_plugin_http::init())
    // 벅스 주소를 기본 브라우저로 열기. 열 수 있는 주소도 capabilities/default.json 에서 제한
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![open_bugs_search])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }

      #[cfg(feature = "portable")]
      let data_dir = portable_data_dir();
      #[cfg(not(feature = "portable"))]
      let data_dir: Option<PathBuf> = None;
      app.manage(WebviewDataDir(data_dir.clone()));

      // 창은 tauri.conf.json 의 설정("create": false)을 읽어 여기서 직접 만듦 (웹뷰 데이터 위치를 정하려고)
      let config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("tauri.conf.json 에 창 설정이 없음")?;
      let mut builder = WebviewWindowBuilder::from_config(app.handle(), &config)?;
      if let Some(dir) = data_dir {
        builder = builder.data_directory(dir);
      }
      builder.build()?;
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}

/// 벅스 검색 페이지를 앱 안의 별도 창으로 연다 (이미 열려 있으면 그 창에서 새로 검색).
/// 사용자가 그 창에서 곡을 누르면 곡 id 를 main 창에 보내고 창을 닫음.
/// 창 생성은 Windows 에서 동기 커맨드로 하면 멈출 수 있어 async 로 둠
#[tauri::command]
async fn open_bugs_search(app: AppHandle, window: WebviewWindow, query: String) -> Result<(), String> {
  if window.label() != "main" {
    return Err("main 창에서만 열 수 있음".into());
  }
  let query: String = query.trim().chars().take(100).collect();
  let url = Url::parse_with_params("https://music.bugs.co.kr/search/integrated", &[("q", &query)])
    .map_err(|e| e.to_string())?;

  if let Some(bugs) = app.get_webview_window(BUGS_WINDOW) {
    bugs.navigate(url).map_err(|e| e.to_string())?;
    let _ = bugs.unminimize();
    let _ = bugs.set_focus();
    return Ok(());
  }

  let nav_app = app.clone();
  let popup_app = app.clone();
  let mut builder = WebviewWindowBuilder::new(&app, BUGS_WINDOW, WebviewUrl::External(url))
    .title("벅스에서 곡 고르기 — easyLyrics")
    .inner_size(1040.0, 780.0)
    .min_inner_size(600.0, 480.0)
    .center()
    .focused(true)
    // main 창 위에 떠 있게 (main 을 최소화하면 같이 숨음)
    .parent(&window)
    .map_err(|e| e.to_string())?
    // 페이지 이동: 곡 페이지로 가려 하면 이동은 막고 곡 id 를 앱으로 보냄. 벅스 밖으로는 이동하지 않음
    .on_navigation(move |url| {
      if let Some(id) = bugs_track_id(url) {
        pick_track(&nav_app, id);
        return false;
      }
      is_bugs_url(url)
    })
    // 새 창(target=_blank, 팝업 플레이어 등)은 열지 않음. 곡 링크면 고른 것으로 처리, 벅스 페이지면 이 창에서 엶
    .on_new_window(move |url, _features| {
      if let Some(id) = bugs_track_id(&url) {
        pick_track(&popup_app, id);
      } else if is_bugs_url(&url) {
        let app = popup_app.clone();
        tauri::async_runtime::spawn(async move {
          if let Some(bugs) = app.get_webview_window(BUGS_WINDOW) {
            let _ = bugs.navigate(url);
          }
        });
      }
      NewWindowResponse::Deny
    });
  // 포터블이면 main 창과 같은 데이터 폴더를 써서 AppData 에 흔적을 남기지 않음
  if let Some(dir) = app.state::<WebviewDataDir>().0.clone() {
    builder = builder.data_directory(dir);
  }
  builder.build().map_err(|e| e.to_string())?;
  Ok(())
}

/// 고른 곡을 main 창에 알리고 벅스 창을 닫음 (웹뷰 이벤트 처리 중이라 바로 닫지 않고 따로 실행)
fn pick_track(app: &AppHandle, track_id: String) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let _ = app.emit_to("main", TRACK_PICKED_EVENT, track_id);
    if let Some(bugs) = app.get_webview_window(BUGS_WINDOW) {
      let _ = bugs.close();
    }
    if let Some(main) = app.get_webview_window("main") {
      let _ = main.set_focus();
    }
  });
}

fn is_bugs_url(url: &Url) -> bool {
  matches!(url.scheme(), "https" | "http")
    && url
      .host_str()
      .is_some_and(|h| h == "bugs.co.kr" || h.ends_with(".bugs.co.kr"))
}

/// https://music.bugs.co.kr/track/6176806?... → Some("6176806")
fn bugs_track_id(url: &Url) -> Option<String> {
  if !is_bugs_url(url) {
    return None;
  }
  let mut segments = url.path_segments()?;
  match (segments.next(), segments.next()) {
    (Some("track"), Some(id))
      if (1..=12).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) =>
    {
      Some(id.to_string())
    }
    _ => None,
  }
}

/// 포터블 실행 시 웹뷰 데이터(캐시 등)를 둘 폴더: exe 옆의 easyLyrics_data.
/// 그 위치에 쓸 수 없으면(읽기 전용 USB 등) 임시 폴더를 쓰고, 그것도 안 되면 None → 기본 위치(AppData)
#[cfg(feature = "portable")]
fn portable_data_dir() -> Option<PathBuf> {
  let beside_exe = std::env::current_exe()
    .ok()
    .and_then(|exe| exe.parent().map(|dir| dir.join("easyLyrics_data")));
  let temp = std::env::temp_dir().join("easyLyrics_data");
  beside_exe
    .into_iter()
    .chain(std::iter::once(temp))
    .find(|dir| {
      std::fs::create_dir_all(dir).is_ok() && {
        // 폴더가 이미 있어도 실제로 쓸 수 있는지 확인
        let probe = dir.join(".write-test");
        let ok = std::fs::write(&probe, b"").is_ok();
        let _ = std::fs::remove_file(&probe);
        ok
      }
    })
}
