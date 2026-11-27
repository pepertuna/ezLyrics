/**
 * Tauri 데스크톱 앱 전용 기능. 웹에서는 IN_TAURI 가 false 이고 아래 함수도 쓰지 않음.
 * (@tauri-apps/* 는 필요할 때만 불러와 웹 번들에는 따로 떨어진 작은 조각으로만 들어감)
 */

/** Tauri 데스크톱 앱 안에서 실행 중인지 (src-tauri/) */
export const IN_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * 벅스 검색 페이지를 앱 안의 별도 창으로 연다 (src-tauri/src/lib.rs 의 open_bugs_search).
 * 사용자가 그 창에서 곡을 누르면 onBugsTrackPicked 로 곡 id 가 들어오고 창은 닫힘
 */
export async function openBugsSearchWindow(query: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('open_bugs_search', { query });
}

/** 벅스 창에서 곡을 골랐을 때 호출됨. 반환값은 구독 해제 함수 */
export async function onBugsTrackPicked(handler: (trackId: string) => void): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event');
  return listen<string>('bugs-track-picked', e => handler(e.payload));
}
