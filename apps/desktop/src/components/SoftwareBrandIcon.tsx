/**
 * OxiHelm 统一官方品牌图标组件（全本地静态离线打包，零外部 CDN 运行时请求）。
 *
 * 图标开源许可与来源说明：
 * - Devicon (MIT)：apache / nginx / tomcat / mysql / mariadb / postgresql / mongodb / neo4j /
 *   sqlite / redis / rabbitmq / nodejs / java / go / python / php / bun / deno / dotnet /
 *   gradle / erlang / flutter / perl / ruby / rust / git / zig
 * - Gilbarbara Logos (CC0)：qdrant / memcached
 * - Simple Icons (CC0)：caddy / minio / copilot-cli (githubcopilot)
 * - LobeHub Icons Static SVG (MIT)：antigravity-cli / claude-code / codex / kimi / opencode
 * - 上游官方仓库：frankenphp (php/frankenphp)、rustfs (rustfs.com)
 */
import {
  Cpu,
  Database,
  GitFork,
  Globe,
  HardDrive,
  Monitor,
  Server,
  Sparkles,
  Terminal,
  TerminalSquare,
} from "lucide-react";
import type { ConnectionKind } from "../types/oxihelm";

/** 构建期将本地 brand-icons 目录全部静态图标内联/打包为离线 URL。 */
const RAW_BRAND_ICONS = import.meta.glob<string>("../assets/brand-icons/*.{svg,png}", {
  eager: true,
  query: "?url",
  import: "default",
});

const BRAND_ICON_MAP: Record<string, string> = {};
for (const [path, url] of Object.entries(RAW_BRAND_ICONS)) {
  const filename = path.split("/").pop() ?? "";
  const id = filename.replace(/\.(svg|png)$/i, "");
  if (id) {
    BRAND_ICON_MAP[id] = url;
  }
}

/** 39 款软件与数据库连接的柔和浅底品牌配色表。 */
export const SOFTWARE_BRAND_COLORS: Record<string, { fg: string; bg: string }> = {
  // Web 服务器
  apache: { fg: "#D22128", bg: "rgba(210, 33, 40, 0.09)" },
  caddy: { fg: "#1F88C0", bg: "rgba(31, 136, 192, 0.1)" },
  frankenphp: { fg: "#7C3AED", bg: "rgba(124, 58, 237, 0.1)" },
  "http-serve": { fg: "#0284C7", bg: "rgba(2, 132, 199, 0.1)" },
  nginx: { fg: "#009639", bg: "rgba(0, 150, 57, 0.1)" },
  tomcat: { fg: "#C88A04", bg: "rgba(200, 138, 4, 0.11)" },
  // 数据库服务器
  mysql: { fg: "#00618A", bg: "rgba(0, 97, 138, 0.1)" },
  mariadb: { fg: "#003545", bg: "rgba(0, 53, 69, 0.09)" },
  postgresql: { fg: "#336791", bg: "rgba(51, 103, 145, 0.11)" },
  sqlite: { fg: "#0284C7", bg: "rgba(2, 132, 199, 0.11)" },
  mongodb: { fg: "#13AA52", bg: "rgba(19, 170, 82, 0.1)" },
  sqlserver: { fg: "#CC2927", bg: "rgba(204, 41, 39, 0.1)" },
  oracle: { fg: "#F80000", bg: "rgba(248, 0, 0, 0.09)" },
  neo4j: { fg: "#018BFF", bg: "rgba(1, 139, 255, 0.1)" },
  qdrant: { fg: "#DC244C", bg: "rgba(220, 36, 76, 0.1)" },
  // 缓存 & 消息队列
  redis: { fg: "#DC382D", bg: "rgba(220, 56, 45, 0.1)" },
  memcached: { fg: "#0D9488", bg: "rgba(13, 148, 136, 0.1)" },
  rabbitmq: { fg: "#FF6600", bg: "rgba(255, 102, 0, 0.1)" },
  // 语言 & 运行时
  nodejs: { fg: "#339933", bg: "rgba(51, 153, 51, 0.1)" },
  java: { fg: "#E76F00", bg: "rgba(231, 111, 0, 0.1)" },
  go: { fg: "#00ADD8", bg: "rgba(0, 173, 216, 0.1)" },
  python: { fg: "#3776AB", bg: "rgba(55, 118, 171, 0.1)" },
  php: { fg: "#5C6BC0", bg: "rgba(92, 107, 192, 0.1)" },
  bun: { fg: "#D9777F", bg: "rgba(217, 119, 127, 0.11)" },
  deno: { fg: "#1E293B", bg: "rgba(30, 41, 59, 0.08)" },
  dotnet: { fg: "#512BD4", bg: "rgba(81, 43, 212, 0.1)" },
  gradle: { fg: "#02303A", bg: "rgba(2, 48, 58, 0.09)" },
  erlang: { fg: "#A90533", bg: "rgba(169, 5, 51, 0.1)" },
  flutter: { fg: "#02569B", bg: "rgba(2, 86, 155, 0.1)" },
  perl: { fg: "#39457E", bg: "rgba(57, 69, 126, 0.1)" },
  ruby: { fg: "#CC342D", bg: "rgba(204, 52, 45, 0.1)" },
  rust: { fg: "#1E293B", bg: "rgba(30, 41, 59, 0.08)" },
  git: { fg: "#F05032", bg: "rgba(240, 80, 50, 0.1)" },
  zig: { fg: "#D97706", bg: "rgba(217, 119, 6, 0.11)" },
  // AI 编码
  "antigravity-cli": { fg: "#2563EB", bg: "rgba(37, 99, 235, 0.1)" },
  "claude-code": { fg: "#D97757", bg: "rgba(217, 119, 87, 0.11)" },
  codex: { fg: "#10A37F", bg: "rgba(16, 163, 127, 0.1)" },
  "copilot-cli": { fg: "#6E40C9", bg: "rgba(110, 64, 201, 0.1)" },
  kimi: { fg: "#0284C7", bg: "rgba(2, 132, 199, 0.1)" },
  opencode: { fg: "#1E293B", bg: "rgba(30, 41, 59, 0.08)" },
  // 对象存储
  minio: { fg: "#C72E49", bg: "rgba(199, 46, 73, 0.1)" },
  rustfs: { fg: "#EA580C", bg: "rgba(234, 88, 12, 0.1)" },
};

/** 深色线条/深藏青官方图标集合，暗色模式下自动启用浅白底板提升辨识度。 */
const DARK_INK_IDS = new Set(["rust", "deno", "mariadb", "opencode", "gradle"]);

type BrandIconSize = "xs" | "sm" | "md";

const SIZE_CLASSES: Record<BrandIconSize, { box: string; img: string; fallback: string }> = {
  xs: { box: "h-7 w-7 rounded-lg", img: "h-5 w-5", fallback: "h-4 w-4" },
  sm: { box: "h-8 w-8 rounded-lg", img: "h-[22px] w-[22px]", fallback: "h-4 w-4" },
  md: { box: "h-11 w-11 rounded-xl", img: "h-7 w-7", fallback: "h-5 w-5" },
};

/** 将 #RGB / #RRGGBB 色值转为指定透明度的 rgba 字符串，非法格式返回 null。 */
function hexToRgba(hex: string | null | undefined, alpha: number): string | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, "");
  let full = clean;
  if (clean.length === 3 && /^[0-9a-fA-F]{3}$/.test(clean)) {
    full = clean
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

interface SoftwareBrandIconProps {
  id: string;
  category: string;
  size?: BrandIconSize;
  tileColor?: string | null;
}

/**
 * 软件服务中心品牌图标容器：柔和品牌浅底 + 细微内描边 + 高清本地官方矢量/透明图标。
 * 支持通过 tileColor 覆盖容器底色与内描边，联动用户自定义连接颜色标签。
 */
export function SoftwareBrandIcon({
  id,
  category,
  size = "md",
  tileColor,
}: SoftwareBrandIconProps) {
  const palette = SOFTWARE_BRAND_COLORS[id] ?? { fg: "#0D9488", bg: "rgba(13, 148, 136, 0.1)" };
  const iconUrl = BRAND_ICON_MAP[id];
  const customBg = hexToRgba(tileColor, 0.13);
  const customRing = hexToRgba(tileColor, 0.3);
  const darkInkClass = !customBg && DARK_INK_IDS.has(id) ? "oxi-brand-tile-dark-ink" : "";
  const sz = SIZE_CLASSES[size];

  return (
    <span
      aria-hidden="true"
      style={{
        color: customBg && tileColor ? tileColor : palette.fg,
        backgroundColor: customBg ?? palette.bg,
        boxShadow: customRing ? `inset 0 0 0 1px ${customRing}` : undefined,
      }}
      className={`flex shrink-0 items-center justify-center ${
        customRing ? "" : "ring-1 ring-inset ring-black/5 dark:ring-white/10"
      } ${darkInkClass} ${sz.box}`}
    >
      {iconUrl ? (
        <img
          src={iconUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className={`${sz.img} select-none object-contain`}
        />
      ) : category === "数据库服务器" ? (
        <Database className={sz.fallback} />
      ) : category === "AI 编码" ? (
        <Sparkles className={sz.fallback} />
      ) : category === "对象存储" ? (
        <HardDrive className={sz.fallback} />
      ) : category === "Web 服务器" ? (
        <Server className={sz.fallback} />
      ) : (
        <Terminal className={sz.fallback} />
      )}
    </span>
  );
}

interface ConnectionBrandIconProps {
  kind: ConnectionKind;
  size?: BrandIconSize;
  accentColor?: string | null;
}

/**
 * 统一连接类型官方品牌图标组件（用于新建连接弹窗、首页连接池与开发/运维工作台）。
 * 传入 accentColor 时，瓷砖底色/描边与单色协议图标前景色同步跟随用户所选颜色标签。
 */
export function ConnectionBrandIcon({
  kind,
  size = "md",
  accentColor,
}: ConnectionBrandIconProps) {
  if (kind === "mysql") {
    return (
      <SoftwareBrandIcon id="mysql" category="数据库服务器" size={size} tileColor={accentColor} />
    );
  }
  if (kind === "mariadb") {
    return (
      <SoftwareBrandIcon id="mariadb" category="数据库服务器" size={size} tileColor={accentColor} />
    );
  }
  if (kind === "postgres") {
    return (
      <SoftwareBrandIcon
        id="postgresql"
        category="数据库服务器"
        size={size}
        tileColor={accentColor}
      />
    );
  }
  if (kind === "sqlite") {
    return (
      <SoftwareBrandIcon id="sqlite" category="数据库服务器" size={size} tileColor={accentColor} />
    );
  }
  if (kind === "mongodb") {
    return (
      <SoftwareBrandIcon id="mongodb" category="数据库服务器" size={size} tileColor={accentColor} />
    );
  }
  if (kind === "sqlserver") {
    return (
      <SoftwareBrandIcon
        id="sqlserver"
        category="数据库服务器"
        size={size}
        tileColor={accentColor}
      />
    );
  }
  if (kind === "oracle") {
    return (
      <SoftwareBrandIcon id="oracle" category="数据库服务器" size={size} tileColor={accentColor} />
    );
  }
  if (kind === "redis") {
    return (
      <SoftwareBrandIcon
        id="redis"
        category="缓存 & 消息队列"
        size={size}
        tileColor={accentColor}
      />
    );
  }

  const sz = SIZE_CLASSES[size];
  const defaultColor =
    kind === "ssh"
      ? "#7C3AED"
      : kind === "ssh_tunnel"
        ? "#0D9488"
        : kind === "rdp"
          ? "#2563EB"
          : kind === "telnet"
            ? "#D97706"
            : kind === "serial"
              ? "#6366F1"
              : "#0284C7";
  const fg = hexToRgba(accentColor, 1) && accentColor ? accentColor.trim() : defaultColor;
  const bg = hexToRgba(fg, 0.13) ?? "rgba(124, 58, 237, 0.12)";
  const ring = hexToRgba(fg, 0.28);

  const IconComp =
    kind === "ssh"
      ? Terminal
      : kind === "ssh_tunnel"
        ? GitFork
        : kind === "rdp"
          ? Monitor
          : kind === "telnet"
            ? TerminalSquare
            : kind === "serial"
              ? Cpu
              : Globe;

  return (
    <span
      aria-hidden="true"
      style={{
        color: fg,
        backgroundColor: bg,
        boxShadow: ring ? `inset 0 0 0 1px ${ring}` : undefined,
      }}
      className={`flex shrink-0 items-center justify-center ${sz.box}`}
    >
      <IconComp className={sz.fallback} />
    </span>
  );
}
