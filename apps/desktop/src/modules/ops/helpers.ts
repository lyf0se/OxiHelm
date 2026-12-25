import type { ConnectionKind } from "../../types/oxihelm";

export type OpsMode = "ssh" | "docker" | "sites" | "ssl" | "monitor" | "tunnel";

export interface TerminalTab {
  sessionId: string;
  connectionId: string;
  label: string;
  closedReason?: string;
}

export function isSshCompatible(kind: ConnectionKind): boolean {
  return kind === "ssh" || kind === "ssh_tunnel";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 将 `uptime -p` 输出格式化为简洁中文连续运行时间（取最大两个非零单位）。 */
export function formatUptimeZh(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !/\b(?:year|week|day|hour|minute)s?\b/i.test(trimmed)) {
    return trimmed;
  }
  const pick = (unit: string) => {
    const m = trimmed.match(new RegExp(`(\\d+)\\s+${unit}s?`, "i"));
    return m ? Number(m[1]) : 0;
  };
  const years = pick("year");
  const weeks = pick("week");
  const days = pick("day");
  const hours = pick("hour");
  const minutes = pick("minute");
  const totalDays = weeks * 7 + days;
  const parts: string[] = [];
  if (years > 0) parts.push(`${years}年`);
  if (totalDays > 0) parts.push(`${totalDays}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (minutes > 0) parts.push(`${minutes}分钟`);
  if (parts.length === 0) return trimmed;
  return `已运行 ${parts.slice(0, 2).join(" ")}`;
}

export function parentPath(path: string): string {
  const clean = path.replace(/\/+$/, "");
  if (!clean || clean === "/") return "/";
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "/" : clean.slice(0, idx);
}
