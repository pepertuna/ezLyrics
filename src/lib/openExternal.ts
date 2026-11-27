import { IN_TAURI } from './tauri';

/**
 * 주소를 브라우저로 연다.
 *  - 웹: 새 탭
 *  - Tauri 앱: 기본 브라우저 (앱 창 안에서는 다른 사이트를 열지 않음).
 *    열 수 있는 주소는 src-tauri/capabilities/default.json 에서 제한 (지금은 벅스만)
 */
export async function openExternal(url: string): Promise<void> {
  if (IN_TAURI) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
