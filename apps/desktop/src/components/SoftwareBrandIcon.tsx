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
import { useId } from "react";
import {
  Database,
  HardDrive,
  Server,
  Sparkles,
  Terminal,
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
  clickhouse: { fg: "#D97706", bg: "rgba(217, 119, 6, 0.11)" },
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

/** 解析 #RGB / #RRGGBB 为 RGB 三元组，非法格式返回 null。 */
function parseHexRgb(hex: string | null | undefined): [number, number, number] | null {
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
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

/** 将 #RGB / #RRGGBB 色值转为指定透明度的 rgba 字符串，非法格式返回 null。 */
function hexToRgba(hex: string | null | undefined, alpha: number): string | null {
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/** 将两组 RGB 按比例混合并输出 #RRGGBB（用于生成柔和立体的图标渐变顶/底色）。 */
function mixRgbToHex(
  base: [number, number, number],
  target: [number, number, number],
  ratio: number,
): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const hex = (n: number) => clamp(n).toString(16).padStart(2, "0");
  const r = base[0] + (target[0] - base[0]) * ratio;
  const g = base[1] + (target[1] - base[1]) * ratio;
  const b = base[2] + (target[2] - base[2]) * ratio;
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

type ProtocolKind = "ssh" | "ssh_tunnel" | "rdp" | "telnet" | "serial" | "http_env";

/**
 * 精工定制的服务器 / 远程协议 / HTTP 环境矢量徽章图标：
 * 采用质感渐变圆角方底 + 顶部玻璃微高光 + 纯白高对比几何主体，彻底告别单薄线框图标。
 */
function ProtocolBrandTile({
  kind,
  size,
  accentColor,
}: {
  kind: ProtocolKind;
  size: BrandIconSize;
  accentColor?: string | null;
}) {
  const uid = useId();
  const bgGradId = `oxi-proto-bg-${uid}`;
  const sheenGradId = `oxi-proto-sheen-${uid}`;
  const sz = SIZE_CLASSES[size];

  const customRgb = parseHexRgb(accentColor);
  const defaultStops: Record<ProtocolKind, { top: string; bottom: string; ink: string }> = {
    // 默认 SSH 服务器采用与 OxiHelm 主标一脉相承的深曜石靛蓝机柜质感
    ssh: { top: "#2B364B", bottom: "#111827", ink: "#111827" },
    ssh_tunnel: { top: "#14B8A6", bottom: "#0F766E", ink: "#0F766E" },
    rdp: { top: "#3B82F6", bottom: "#1D4ED8", ink: "#1E3A8A" },
    telnet: { top: "#F59E0B", bottom: "#B45309", ink: "#92400E" },
    serial: { top: "#6366F1", bottom: "#4338CA", ink: "#312E81" },
    http_env: { top: "#0EA5E9", bottom: "#0369A1", ink: "#0C4A6E" },
  };

  const palette = customRgb
    ? {
        top: mixRgbToHex(customRgb, [255, 255, 255], 0.12),
        bottom: mixRgbToHex(customRgb, [12, 18, 32], 0.34),
        ink: mixRgbToHex(customRgb, [12, 18, 32], 0.48),
      }
    : defaultStops[kind];

  const defaultAccentHex: Record<ProtocolKind, string> = {
    ssh: "#2B364B",
    ssh_tunnel: "#0D9488",
    rdp: "#2563EB",
    telnet: "#D97706",
    serial: "#6366F1",
    http_env: "#0284C7",
  };
  const activeHex = customRgb && accentColor ? accentColor.trim() : defaultAccentHex[kind];

  return (
    <span
      aria-hidden="true"
      style={{ color: activeHex }}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden shadow-2xs ${sz.box}`}
    >
      <svg viewBox="0 0 40 40" className="h-full w-full select-none">
        <defs>
          <linearGradient id={bgGradId} x1="0" y1="0" x2="0.2" y2="1">
            <stop offset="0%" stopColor={palette.top} />
            <stop offset="100%" stopColor={palette.bottom} />
          </linearGradient>
          <linearGradient id={sheenGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.22" />
            <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* 精工渐变圆角底座与微高光内描边 */}
        <rect x="0" y="0" width="40" height="40" rx="10" fill={`url(#${bgGradId})`} />
        <rect x="0" y="0" width="40" height="40" rx="10" fill={`url(#${sheenGradId})`} />
        <rect
          x="0.75"
          y="0.75"
          width="38.5"
          height="38.5"
          rx="9.25"
          fill="none"
          stroke="#FFFFFF"
          strokeOpacity="0.2"
          strokeWidth="1.2"
        />

        {kind === "ssh" && (
          /* 2U 双层云服务器机箱刀片 + 硬件槽口 + 翡翠绿运行状态指示灯 */
          <g>
            {/* 上层 2U 服务器刀片 */}
            <rect x="8" y="9.5" width="24" height="8.5" rx="2.6" fill="#FFFFFF" />
            <rect
              x="11"
              y="12.7"
              width="9.2"
              height="2.1"
              rx="1.05"
              fill={palette.ink}
              fillOpacity="0.82"
            />
            <circle cx="23.7" cy="13.75" r="1.15" fill={palette.ink} fillOpacity="0.38" />
            <circle cx="28" cy="13.75" r="1.8" fill="#10B981" />

            {/* 下层 2U 服务器刀片 */}
            <rect
              x="8"
              y="21"
              width="24"
              height="8.5"
              rx="2.6"
              fill="#FFFFFF"
              fillOpacity="0.9"
            />
            <rect
              x="11"
              y="24.2"
              width="9.2"
              height="2.1"
              rx="1.05"
              fill={palette.ink}
              fillOpacity="0.78"
            />
            <circle cx="23.7" cy="25.25" r="1.15" fill={palette.ink} fillOpacity="0.35" />
            <circle cx="28" cy="25.25" r="1.8" fill="#34D399" />

            {/* 底部机架托脚细节 */}
            <rect
              x="14.5"
              y="32"
              width="11"
              height="1.9"
              rx="0.95"
              fill="#FFFFFF"
              fillOpacity="0.38"
            />
          </g>
        )}

        {kind === "ssh_tunnel" && (
          /* SSH 加密隧道桥拱与双端节点 */
          <g>
            <path
              d="M11 25.5V19a9 9 0 0 1 18 0v6.5"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="3.2"
              strokeLinecap="round"
            />
            <path
              d="M15.2 25.5V19.5a4.8 4.8 0 0 1 9.6 0v6"
              fill="none"
              stroke="#FFFFFF"
              strokeOpacity="0.45"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <circle cx="11" cy="27.2" r="3.4" fill="#FFFFFF" />
            <circle cx="11" cy="27.2" r="1.35" fill={palette.ink} />
            <circle cx="29" cy="27.2" r="3.4" fill="#FFFFFF" />
            <circle cx="29" cy="27.2" r="1.35" fill={palette.ink} />
            <circle cx="20" cy="19.5" r="2.1" fill="#FFFFFF" />
          </g>
        )}

        {kind === "rdp" && (
          /* RDP 远程桌面显示器与远端窗口卡片 */
          <g>
            <rect x="8" y="9.5" width="24" height="16.5" rx="3" fill="#FFFFFF" />
            <rect
              x="10.4"
              y="11.9"
              width="19.2"
              height="11.7"
              rx="1.4"
              fill={palette.ink}
              fillOpacity="0.86"
            />
            <rect
              x="12.4"
              y="13.8"
              width="9.5"
              height="5.6"
              rx="1"
              fill="#FFFFFF"
              fillOpacity="0.92"
            />
            <rect
              x="18.2"
              y="16.4"
              width="9.4"
              height="5.4"
              rx="1"
              fill="#FFFFFF"
              fillOpacity="0.55"
            />
            <rect x="18.2" y="26" width="3.6" height="3.2" fill="#FFFFFF" fillOpacity="0.9" />
            <rect x="14" y="29" width="12" height="2.4" rx="1.2" fill="#FFFFFF" />
          </g>
        )}

        {kind === "telnet" && (
          /* Telnet 经典命令行终端窗 */
          <g>
            <rect
              x="8"
              y="9.5"
              width="24"
              height="21"
              rx="3.4"
              fill="#FFFFFF"
              fillOpacity="0.16"
              stroke="#FFFFFF"
              strokeWidth="2.2"
            />
            <path
              d="M13.5 16.2L18 20.2L13.5 24.2"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <rect x="20.5" y="22.8" width="6.2" height="2.4" rx="1.2" fill="#FFFFFF" />
          </g>
        )}

        {kind === "serial" && (
          /* 串口芯片与对称金属引脚 */
          <g>
            <path
              d="M16.5 7.5V11M23.5 7.5V11M16.5 29V32.5M23.5 29V32.5M7.5 16.5H11M7.5 23.5H11M29 16.5H32.5M29 23.5H32.5"
              stroke="#FFFFFF"
              strokeOpacity="0.85"
              strokeWidth="2.3"
              strokeLinecap="round"
            />
            <rect x="11.5" y="11.5" width="17" height="17" rx="3.4" fill="#FFFFFF" />
            <rect
              x="15.8"
              y="15.8"
              width="8.4"
              height="8.4"
              rx="1.8"
              fill={palette.ink}
              fillOpacity="0.85"
            />
            <circle cx="20" cy="20" r="1.6" fill="#FFFFFF" />
          </g>
        )}

        {kind === "http_env" && (
          /* HTTP 接口环境地球经纬网图标 */
          <g>
            <circle
              cx="20"
              cy="20"
              r="10.5"
              fill="#FFFFFF"
              fillOpacity="0.14"
              stroke="#FFFFFF"
              strokeWidth="2.2"
            />
            <ellipse
              cx="20"
              cy="20"
              rx="4.8"
              ry="10.5"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="1.9"
            />
            <line x1="9.8" y1="20" x2="30.2" y2="20" stroke="#FFFFFF" strokeWidth="1.9" />
            <path
              d="M11.8 14.5C14.5 15.8 17.2 16.4 20 16.4C22.8 16.4 25.5 15.8 28.2 14.5"
              fill="none"
              stroke="#FFFFFF"
              strokeOpacity="0.8"
              strokeWidth="1.5"
            />
            <path
              d="M11.8 25.5C14.5 24.2 17.2 23.6 20 23.6C22.8 23.6 25.5 24.2 28.2 25.5"
              fill="none"
              stroke="#FFFFFF"
              strokeOpacity="0.8"
              strokeWidth="1.5"
            />
          </g>
        )}
      </svg>
    </span>
  );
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
  if (kind === "clickhouse") {
    return (
      <SoftwareBrandIcon
        id="clickhouse"
        category="数据库服务器"
        size={size}
        tileColor={accentColor}
      />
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

  const protocolKind: ProtocolKind =
    kind === "ssh" ||
    kind === "ssh_tunnel" ||
    kind === "rdp" ||
    kind === "telnet" ||
    kind === "serial" ||
    kind === "http_env"
      ? kind
      : "ssh";

  return <ProtocolBrandTile kind={protocolKind} size={size} accentColor={accentColor} />;
}
