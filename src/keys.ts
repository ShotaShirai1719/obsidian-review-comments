/**
 * コメントの入力欄で、押されたキーが保存にあたるか。
 * Cmd/Ctrl + Enter はどちらの設定でも保存する。enterToSubmit を入れたときだけ、
 * Enter だけでも保存し、Shift + Enter を改行にする。日本語や中国語の入力の
 * 変換中の Enter は候補の確定なので、保存しない
 */
export function isSubmitKey(e: KeyboardEvent, enterToSubmit: boolean): boolean {
  if (e.key !== "Enter") return false;
  if (e.isComposing || e.keyCode === 229) return false;
  if (e.metaKey || e.ctrlKey) return true;
  if (!enterToSubmit) return false;
  return !e.shiftKey && !e.altKey;
}
