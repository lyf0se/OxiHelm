/** 桥接层公共工具：运行时判定、Base64 编解码与桌面端专属提示文案。 */

/** UTF-8 文本编码为 Base64（用于 SSH 终端输入传输）。 */
export function encodeTextBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Base64 解码为字节数组（用于 xterm.js 渲染远端 SSH 字节流）。 */
export function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 判断当前是否运行于原生 Tauri 2 桌面容器内。 */
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const DESKTOP_ONLY_MSG =
  "此功能依赖 Rust 原生引擎，请在本地终端运行 pnpm tauri:dev 打开桌面端使用。";
