fn main() {
  // 앱 커맨드도 권한으로 관리: capabilities/default.json 에서 main 창에만 allow-open-bugs-search 를 줌
  tauri_build::try_build(
    tauri_build::Attributes::new()
      .app_manifest(tauri_build::AppManifest::new().commands(&["open_bugs_search"])),
  )
  .expect("failed to run tauri-build");
}
