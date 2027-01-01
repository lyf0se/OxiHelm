/** 桌面外壳常规、托盘与语句超时设置（与 Rust `DesktopSettings` 对齐）。 */
export interface DesktopSettings {
  trayEnabled: boolean;
  closeToTray: boolean;
  autoStart: boolean;
  /** 自定义更新源清单 URL（国内镜像，留空/为空则使用官方 GitHub Releases）。 */
  updateSourceUrl?: string | null;
  /** 是否在启动后静默检查更新（24 小时节流，默认关闭）。 */
  autoCheckUpdate?: boolean;
  /** 只读语句超时（毫秒；默认 60000，0 表示不设限；超时后向服务端发送取消请求）。 */
  readTimeoutMs?: number;
  /** 写语句超时（毫秒；默认 0 不设限；设限时超时仅停止等待、不取消服务端执行）。 */
  writeTimeoutMs?: number;
}
