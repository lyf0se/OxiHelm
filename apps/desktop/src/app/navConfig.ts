import {
  Boxes,
  Database,
  FlaskConical,
  Home,
  Settings,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ConnectionKind, NavModuleId } from "../types/oxihelm";

export type NavGroupId = "workspace" | "ecosystem" | "system";

export interface NavItemConfig {
  id: NavModuleId;
  group: NavGroupId;
  label: string;
  shortDesc: string;
  icon: typeof Home;
}

export const NAV_GROUP_LABELS: Record<NavGroupId, string> = {
  workspace: "核心工作区",
  ecosystem: "本地生态",
  system: "偏好与安全",
};

/** 7 大一级工作台导航配置（按工作空间结构分组）。 */
export const NAV_ITEMS: NavItemConfig[] = [
  { id: "home", group: "workspace", label: "首页", shortDesc: "指挥台与智能助手", icon: Home },
  { id: "dev", group: "workspace", label: "开发", shortDesc: "数据库与 Redis 工作台", icon: Database },
  { id: "ops", group: "workspace", label: "运维", shortDesc: "SSH / SFTP / Docker / 监控", icon: Terminal },
  { id: "test", group: "workspace", label: "测试", shortDesc: "API、抓包、压测与用例", icon: FlaskConical },
  { id: "services", group: "ecosystem", label: "软件服务", shortDesc: "39 款本地软件与进程托管", icon: Boxes },
  { id: "toolbox", group: "ecosystem", label: "工具箱", shortDesc: "端口、2FA、编码与网络工具", icon: Wrench },
  { id: "settings", group: "system", label: "设置", shortDesc: "外观、AI 模型、备份与审计", icon: Settings },
];

/** 连接类型简短标签与品牌色定义（全应用共用）。 */
export const CONNECTION_KIND_META: Record<
  ConnectionKind,
  { badge: string; bar: string; text: string; group: "db" | "server" | "http" }
> = {
  mysql: { badge: "MySQL", bar: "#00618A", text: "#00618A", group: "db" },
  mariadb: { badge: "MariaDB", bar: "#003545", text: "#003545", group: "db" },
  postgres: { badge: "PG", bar: "#336791", text: "#336791", group: "db" },
  sqlite: { badge: "SQLite", bar: "#0284C7", text: "#0284C7", group: "db" },
  redis: { badge: "Redis", bar: "#DC382D", text: "#DC382D", group: "db" },
  mongodb: { badge: "MongoDB", bar: "#13AA52", text: "#13AA52", group: "db" },
  clickhouse: { badge: "ClickHouse", bar: "#D97706", text: "#D97706", group: "db" },
  sqlserver: { badge: "SQL Server", bar: "#CC2927", text: "#CC2927", group: "db" },
  oracle: { badge: "Oracle", bar: "#F80000", text: "#F80000", group: "db" },
  ssh: { badge: "SSH", bar: "#7C3AED", text: "#7C3AED", group: "server" },
  ssh_tunnel: { badge: "SSH 隧道", bar: "#0D9488", text: "#0D9488", group: "server" },
  rdp: { badge: "RDP", bar: "#2563EB", text: "#2563EB", group: "server" },
  telnet: { badge: "Telnet", bar: "#D97706", text: "#D97706", group: "server" },
  serial: { badge: "串口", bar: "#6366F1", text: "#6366F1", group: "server" },
  http_env: { badge: "HTTP", bar: "#0284C7", text: "#0284C7", group: "http" },
};

export const SERVER_CONNECTION_KINDS: ConnectionKind[] = [
  "ssh",
  "ssh_tunnel",
  "rdp",
  "telnet",
  "serial",
];
