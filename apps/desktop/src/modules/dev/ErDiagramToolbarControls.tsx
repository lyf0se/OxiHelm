import {
  Download,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Search,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

export interface ErDiagramToolbarControlsProps {
  search: string;
  onSearchChange: (value: string) => void;
  hideIsolated: boolean;
  onHideIsolatedChange: (value: boolean) => void;
  scale: number;
  onScaleChange: (updater: (scale: number) => number) => void;
  onFitView: () => void;
  onResetLayout: () => void;
  loading: boolean;
  onRefresh: () => void;
  canExport: boolean;
  onExportSvg: () => void;
}

/** ER 图顶部筛选 / 缩放 / 布局 / 导出控件（从 ErDiagramModal 拆分，保持弹窗文件精简）。 */
export function ErDiagramToolbarControls({
  search,
  onSearchChange,
  hideIsolated,
  onHideIsolatedChange,
  scale,
  onScaleChange,
  onFitView,
  onResetLayout,
  loading,
  onRefresh,
  canExport,
  onExportSvg,
}: ErDiagramToolbarControlsProps) {
  return (
    <>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                aria-label="筛选 ER 图表名或字段"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="筛选表名或字段..."
                className="w-40 rounded-lg border border-slate-700 bg-panel py-1 pl-6 pr-2 text-2xs text-slate-200 outline-none focus:border-accent"
              />
            </div>

            <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-700/80 bg-panel px-2 py-1 text-slate-300">
              <input
                type="checkbox"
                checked={hideIsolated}
                onChange={(e) => onHideIsolatedChange(e.target.checked)}
                className="accent-accent"
              />
              仅看关联表
            </label>

            <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel">
              <button
                type="button"
                aria-label="缩小画布"
                onClick={() => onScaleChange((s) => Math.max(0.25, Number((s - 0.15).toFixed(2))))}
                className="px-2 py-1 text-slate-300 hover:bg-elevated"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="border-x border-slate-700 px-2 py-1 font-mono text-slate-300">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                aria-label="放大画布"
                onClick={() => onScaleChange((s) => Math.min(2, Number((s + 0.15).toFixed(2))))}
                className="px-2 py-1 text-slate-300 hover:bg-elevated"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="自适应画布"
                onClick={onFitView}
                className="border-l border-slate-700 px-2 py-1 text-slate-300 hover:bg-elevated"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              title="恢复自动拓扑布局"
              onClick={onResetLayout}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
            >
              <RotateCcw className="h-3 w-3" />
              重置布局
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>

            <button
              type="button"
              disabled={!canExport}
              onClick={onExportSvg}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              导出 SVG
            </button>

    </>
  );
}
