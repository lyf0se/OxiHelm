import type { SoftwareCatalogItem, SoftwareInstallTaskState } from "../../types/oxihelm";

/** 7 项纵向分类导航。 */
export const CATEGORIES = [
  "全部分类",
  "Web 服务器",
  "数据库服务器",
  "缓存 & 消息队列",
  "语言 & 运行时",
  "AI 编码",
  "对象存储",
] as const;

export type StatusFilter = "all" | "installed" | "running";

export function isTaskActive(task?: SoftwareInstallTaskState): boolean {
  return Boolean(
    task &&
      (task.phase === "downloading" ||
        task.phase === "extracting" ||
        task.phase === "installing"),
  );
}

export function formatBytesMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

export function formatTaskSummary(task: SoftwareInstallTaskState): string {
  if (task.phase === "downloading") {
    const speedPart = task.speedBps > 0 ? ` · ${formatBytesMb(task.speedBps)} MB/s` : "";
    if (task.totalBytes > 0) {
      return `正在下载 ${formatBytesMb(task.downloadedBytes)} / ${formatBytesMb(task.totalBytes)} MB${speedPart}`;
    }
    if (task.downloadedBytes > 0) {
      return `正在下载 ${formatBytesMb(task.downloadedBytes)} MB${speedPart}`;
    }
    return task.message || "正在连接官方源...";
  }
  return task.message || "正在后台处理...";
}

export function getInstallMode(item: SoftwareCatalogItem): "portable" | "package_manager" | "manual" {
  if (
    item.installMode === "package_manager" ||
    item.installMode === "manual" ||
    item.installMode === "portable"
  ) {
    return item.installMode;
  }
  return "portable";
}

export function getTaskPercent(task: SoftwareInstallTaskState): number | null {
  if (task.totalBytes > 0) {
    return Math.min(100, Math.round((task.downloadedBytes / task.totalBytes) * 100));
  }
  return null;
}

export function cleanVersionLabel(ver: string): string {
  return ver.trim().replace(/^[vV]/, "") || "latest";
}

export function joinWinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("/") && !base.includes("\\") ? "/" : "\\";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  return [trimmedBase, ...parts].join(sep);
}

export function getEnvValue(content: string, key: string): string {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m");
  const m = content.match(re);
  return m ? m[1].trim() : "";
}

export function setEnvValue(content: string, key: string, value: string): string {
  const re = new RegExp(`^(\\s*${key}\\s*=).*$`, "m");
  if (re.test(content)) {
    return content.replace(re, `$1${value}`);
  }
  const sep = content.endsWith("\n") || !content ? "" : "\n";
  return `${content}${sep}${key}=${value}\n`;
}
