/** 주소를 브라우저 새 탭으로 연다 */
export async function openExternal(url: string): Promise<void> {
  window.open(url, '_blank', 'noopener,noreferrer');
}
