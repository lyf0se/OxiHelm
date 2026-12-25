import { Check, Monitor, Moon, Sun } from "lucide-react";
import {
  ACCENT_PRESETS,
  getAccentDisplayName,
  type AccentSpec,
  type NavLayout,
  type ThemeAppearanceMode,
} from "../../lib/theme";

export interface AppearanceSectionProps {
  appearanceMode: ThemeAppearanceMode;
  accentSpec: AccentSpec;
  navLayout: NavLayout;
  onChangeAppearanceMode?: (mode: ThemeAppearanceMode) => void;
  onChangeAccent?: (spec: AccentSpec) => void;
  onChangeNavLayout?: (layout: NavLayout) => void;
}

/**
 * 设置 -> 外观主题区块：Graphite 主题模式缩略图 + 12 色强调色网格 + 导航布局切换。
 */
export function AppearanceSection({
  appearanceMode,
  accentSpec,
  navLayout,
  onChangeAppearanceMode,
  onChangeAccent,
  onChangeNavLayout,
}: AppearanceSectionProps) {
  return (
    <div className="space-y-6 rounded-2xl border border-slate-800 bg-surface p-6">
      {/* 主题模式原创几何建筑分栏缩略图 */}
      <div className="space-y-3">
        <div className="text-sm font-bold text-slate-100">主题</div>
        <div className="grid grid-cols-3 gap-4">
          {(
            [
              { id: "light", label: "亮色", icon: Sun },
              { id: "dark", label: "暗色", icon: Moon },
              { id: "system", label: "跟随系统", icon: Monitor },
            ] as const
          ).map((opt) => {
            const active = appearanceMode === opt.id;
            const ModeIcon = opt.icon;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeAppearanceMode?.(opt.id)}
                className={`relative flex cursor-pointer flex-col overflow-hidden rounded-xl border-2 text-left transition-colors duration-150 ${
                  active ? "border-accent shadow-xs" : "border-slate-800 hover:border-slate-700"
                }`}
              >
                <div className="relative h-24 w-full overflow-hidden border-b border-slate-800/80">
                  {opt.id === "light" && (
                    <div className="flex h-full bg-[#F3F4F6]">
                      <div className="flex w-7 shrink-0 flex-col items-center gap-1.5 border-r border-[#DFE2E8] bg-[#ECEEF2] py-2.5">
                        <div className="h-2.5 w-2.5 rounded-sm bg-[#0D9488]" />
                        <div className="h-1 w-3 rounded bg-[#0D9488]/65" />
                        <div className="h-1 w-3 rounded bg-[#8C93A3]/60" />
                        <div className="h-1 w-3 rounded bg-[#8C93A3]/40" />
                      </div>
                      <div className="flex flex-1 flex-col gap-2 p-2.5">
                        <div className="h-2 w-2/5 rounded bg-[#CDD1DB]" />
                        <div className="grid flex-1 grid-cols-3 gap-1.5">
                          <div className="rounded-md border border-[#E4E6EC] bg-white" />
                          <div className="col-span-2 rounded-md border border-[#E4E6EC] bg-white p-1.5">
                            <div className="h-1.5 w-1/2 rounded bg-[#0D9488]/75" />
                            <div className="mt-1.5 h-1 w-4/5 rounded bg-[#E4E6EC]" />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                  {opt.id === "dark" && (
                    <div className="flex h-full bg-[#0C0D10]">
                      <div className="flex w-7 shrink-0 flex-col items-center gap-1.5 border-r border-white/8 bg-[#101216] py-2.5">
                        <div className="h-2.5 w-2.5 rounded-sm bg-[#14B8A6]" />
                        <div className="h-1 w-3 rounded bg-[#14B8A6]/65" />
                        <div className="h-1 w-3 rounded bg-white/25" />
                        <div className="h-1 w-3 rounded bg-white/15" />
                      </div>
                      <div className="flex flex-1 flex-col gap-2 p-2.5">
                        <div className="h-2 w-2/5 rounded bg-[#323745]" />
                        <div className="grid flex-1 grid-cols-3 gap-1.5">
                          <div className="rounded-md border border-[#232732] bg-[#181B22]" />
                          <div className="col-span-2 rounded-md border border-[#232732] bg-[#181B22] p-1.5">
                            <div className="h-1.5 w-1/2 rounded bg-[#14B8A6]/80" />
                            <div className="mt-1.5 h-1 w-4/5 rounded bg-[#232732]" />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                  {opt.id === "system" && (
                    <div className="grid h-full w-full grid-cols-2">
                      <div className="flex h-full bg-[#F3F4F6]">
                        <div className="flex w-5 shrink-0 flex-col items-center gap-1.5 border-r border-[#DFE2E8] bg-[#ECEEF2] py-2.5">
                          <div className="h-2 w-2 rounded-sm bg-[#0D9488]" />
                          <div className="h-1 w-2.5 rounded bg-[#8C93A3]/55" />
                        </div>
                        <div className="flex flex-1 flex-col gap-1.5 p-2">
                          <div className="h-2 w-3/4 rounded bg-[#CDD1DB]" />
                          <div className="flex-1 rounded-md border border-[#E4E6EC] bg-white p-1">
                            <div className="h-1.5 w-2/3 rounded bg-[#0D9488]/70" />
                          </div>
                        </div>
                      </div>
                      <div className="flex h-full border-l border-slate-700/60 bg-[#0C0D10]">
                        <div className="flex flex-1 flex-col gap-1.5 p-2">
                          <div className="h-2 w-3/4 rounded bg-[#323745]" />
                          <div className="flex-1 rounded-md border border-[#232732] bg-[#181B22] p-1">
                            <div className="h-1.5 w-2/3 rounded bg-[#14B8A6]/80" />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between px-3 py-2.5 text-ui-sm font-medium text-slate-100">
                  <span className="inline-flex items-center gap-2">
                    <ModeIcon className="h-4 w-4 text-slate-400" />
                    <span>{opt.label}</span>
                  </span>
                  {active && (
                    <span className="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-accent text-accent-fg">
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 12 种强调色芯片网格（带中文色名） */}
      <div className="space-y-3 border-t border-slate-800/80 pt-5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-bold text-slate-100">配色主题</span>
          <span className="text-xs text-slate-500">{getAccentDisplayName(accentSpec)}</span>
        </div>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
          {ACCENT_PRESETS.map((preset) => {
            const selected = accentSpec.id === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-label={preset.name}
                title={preset.name}
                aria-pressed={selected}
                onClick={() => onChangeAccent?.({ id: preset.id })}
                className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-colors duration-150 ${
                  selected
                    ? "border-accent bg-accent-soft font-semibold text-accent"
                    : "border-slate-800 bg-panel text-slate-300 hover:border-slate-700 hover:text-slate-100"
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 rounded-full ring-1 ring-black/10"
                  style={{ backgroundColor: preset.hex }}
                />
                <span className="truncate">{preset.name}</span>
              </button>
            );
          })}
        </div>
        <div className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-panel px-3.5 py-2 text-xs text-slate-500">
          <span>用于按钮、导航高亮条与焦点边框的主强调色</span>
          <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-300 hover:text-slate-100">
            <span
              className="h-4 w-4 rounded-full border border-slate-600"
              style={{
                background:
                  "conic-gradient(#ef4444, #eab308, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)",
              }}
            />
            <span>自定义色值</span>
            <input
              type="color"
              aria-label="自定义配色"
              value={accentSpec.customHex ?? "#0D9488"}
              onChange={(e) => onChangeAccent?.({ id: "custom", customHex: e.target.value })}
              className="sr-only"
            />
          </label>
        </div>
      </div>

      {/* 界面布局：侧边导航 / 顶部导航 */}
      <div className="space-y-3 border-t border-slate-800/80 pt-5">
        <div className="text-sm font-bold text-slate-100">界面布局</div>
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <button
            type="button"
            aria-pressed={navLayout === "sidebar"}
            onClick={() => onChangeNavLayout?.("sidebar")}
            className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border-2 p-4 text-left transition-colors duration-150 ${
              navLayout === "sidebar"
                ? "border-accent bg-elevated/35"
                : "border-slate-800 bg-panel hover:border-slate-700"
            }`}
          >
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-16 shrink-0 overflow-hidden rounded-lg border border-slate-700 bg-elevated">
                <div className="flex w-4 flex-col items-center gap-1 border-r border-slate-700/80 bg-[#ECEEF2] py-1.5">
                  <span className="h-1.5 w-2 rounded-xs bg-[#0D9488]" />
                  <span className="h-1 w-2 rounded-xs bg-[#8C93A3]/55" />
                </div>
                <div className="flex flex-1 flex-col gap-1 p-1.5">
                  <div className="h-1.5 w-2/3 rounded bg-slate-500/35" />
                  <div className="flex-1 rounded-sm bg-panel" />
                </div>
              </div>
              <div>
                <div className="text-sm font-semibold text-slate-100">侧边导航</div>
                <div className="mt-0.5 text-xs text-slate-500">
                  自适应冷瓷精工导航坞（默认推荐）
                </div>
              </div>
            </div>
            {navLayout === "sidebar" && (
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg">
                <Check className="h-3 w-3" />
              </span>
            )}
          </button>

          <button
            type="button"
            aria-pressed={navLayout === "top"}
            onClick={() => onChangeNavLayout?.("top")}
            className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border-2 p-4 text-left transition-colors duration-150 ${
              navLayout === "top"
                ? "border-accent bg-elevated/35"
                : "border-slate-800 bg-panel hover:border-slate-700"
            }`}
          >
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-16 shrink-0 flex-col overflow-hidden rounded-lg border border-slate-700 bg-elevated">
                <div className="flex h-3.5 items-center justify-center bg-panel px-1">
                  <div className="h-1.5 w-8 rounded-full bg-accent/60" />
                </div>
                <div className="flex-1 p-1.5">
                  <div className="h-full rounded-sm bg-panel" />
                </div>
              </div>
              <div>
                <div className="text-sm font-semibold text-slate-100">顶部导航</div>
                <div className="mt-0.5 text-xs text-slate-500">
                  单行分段顶栏，释放横向工作宽度
                </div>
              </div>
            </div>
            {navLayout === "top" && (
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg">
                <Check className="h-3 w-3" />
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
