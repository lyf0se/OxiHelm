import { useMemo, useRef, useState } from "react";
import { BarChart3, Code2, Download, FileSpreadsheet } from "lucide-react";

export interface ParsedChartSpec {
  type: "bar" | "line" | "pie";
  title?: string;
  unit?: string;
  items: Array<{ label: string; value: number }>;
}

const CHART_PALETTE = [
  "#0D9488",
  "#2563EB",
  "#D97706",
  "#7C3AED",
  "#E11D48",
  "#059669",
  "#0284C7",
  "#EA580C",
];

/** 解析 LLM 输出的 `chart-json` 结构（兼容 `{labels, values}` 与 `{data: [{label, value}]}` 两种形态）。 */
export function parseChartJsonSpec(raw: string): ParsedChartSpec | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    const rawType = String(parsed.type ?? "bar").toLowerCase();
    const type: "bar" | "line" | "pie" =
      rawType === "line" ? "line" : rawType === "pie" ? "pie" : "bar";
    const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined;
    const unit = typeof parsed.unit === "string" && parsed.unit.trim() ? parsed.unit.trim() : undefined;

    const items: Array<{ label: string; value: number }> = [];
    if (Array.isArray(parsed.labels) && Array.isArray(parsed.values)) {
      const len = Math.min(parsed.labels.length, parsed.values.length, 32);
      for (let i = 0; i < len; i++) {
        const val = Number(parsed.values[i]);
        if (Number.isFinite(val)) {
          items.push({ label: String(parsed.labels[i] ?? `#${i + 1}`), value: val });
        }
      }
    } else if (Array.isArray(parsed.data)) {
      for (const entry of parsed.data.slice(0, 32)) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const label = String(rec.label ?? rec.name ?? rec.x ?? "").trim();
        const val = Number(rec.value ?? rec.y ?? rec.count);
        if (label && Number.isFinite(val)) {
          items.push({ label, value: val });
        }
      }
    }

    if (items.length === 0) return null;
    return { type, title, unit, items };
  } catch {
    return null;
  }
}

function downloadBlob(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function formatNum(v: number, unit?: string): string {
  const numStr = Number.isInteger(v) ? String(v) : v.toFixed(2);
  return unit ? `${numStr} ${unit}` : numStr;
}

/**
 * 零依赖纯 React SVG 统计图表渲染器（供 AI 助手 `chart-json` 围栏块直接渲染柱状/折线/饼图，支持导出 SVG 与 CSV）。
 */
export function MarkdownChartBlock({
  spec,
  rawJson,
}: {
  spec: ParsedChartSpec;
  rawJson: string;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [showSource, setShowSource] = useState(false);

  const maxVal = useMemo(() => {
    const m = Math.max(...spec.items.map((i) => Math.max(0, i.value)), 1);
    return m;
  }, [spec.items]);

  const totalVal = useMemo(
    () => spec.items.reduce((acc, i) => acc + Math.max(0, i.value), 0) || 1,
    [spec.items],
  );

  const handleExportSvg = () => {
    if (!svgRef.current) return;
    const serialized = new XMLSerializer().serializeToString(svgRef.current);
    downloadBlob(`${spec.title || "oxihelm-chart"}.svg`, serialized, "image/svg+xml;charset=utf-8");
  };

  const handleExportCsv = () => {
    const header = `label,value${spec.unit ? ` (${spec.unit})` : ""}`;
    const rows = spec.items.map(
      (it) => `"${it.label.replace(/"/g, '""')}",${it.value}`,
    );
    downloadBlob(
      `${spec.title || "oxihelm-chart"}.csv`,
      `\uFEFF${[header, ...rows].join("\n")}`,
      "text/csv;charset=utf-8",
    );
  };

  const hoveredItem = hoveredIdx !== null ? spec.items[hoveredIdx] : null;

  return (
    <div
      data-testid="markdown-chart-block"
      className="my-2 overflow-hidden rounded-xl border border-slate-800 bg-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/65 px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-1.5 font-semibold text-slate-100">
          <BarChart3 className="h-3.5 w-3.5 text-accent" />
          <span>{spec.title || "AI 数据图表"}</span>
          <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[10px] font-normal uppercase text-slate-400">
            {spec.type}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {hoveredItem && (
            <span className="rounded-md bg-accent-soft px-2 py-0.5 font-mono text-[10px] font-medium text-accent">
              {hoveredItem.label}: {formatNum(hoveredItem.value, spec.unit)}
            </span>
          )}
          <button
            type="button"
            onClick={handleExportSvg}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 transition hover:bg-panel hover:text-slate-100"
          >
            <Download className="h-3 w-3" />
            SVG
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 transition hover:bg-panel hover:text-slate-100"
          >
            <FileSpreadsheet className="h-3 w-3" />
            CSV
          </button>
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition ${
              showSource ? "bg-accent-soft text-accent" : "text-slate-300 hover:bg-panel hover:text-slate-100"
            }`}
          >
            <Code2 className="h-3 w-3" />
            JSON
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="overflow-x-auto bg-code p-3 font-mono text-[11px] leading-relaxed text-slate-200">
          {rawJson}
        </pre>
      ) : spec.type === "pie" ? (
        <div className="flex flex-wrap items-center justify-center gap-5 p-4">
          <svg
            ref={svgRef}
            viewBox="0 0 180 180"
            className="h-44 w-44 shrink-0"
            role="img"
            aria-label={spec.title || "饼图"}
          >
            {(() => {
              let startAngle = -Math.PI / 2;
              return spec.items.map((item, idx) => {
                const ratio = Math.max(0, item.value) / totalVal;
                const sweep = ratio * Math.PI * 2;
                const endAngle = startAngle + sweep;
                const largeArc = sweep > Math.PI ? 1 : 0;
                const r = hoveredIdx === idx ? 76 : 70;
                const cx = 90;
                const cy = 90;
                const x1 = cx + r * Math.cos(startAngle);
                const y1 = cy + r * Math.sin(startAngle);
                const x2 = cx + r * Math.cos(endAngle);
                const y2 = cy + r * Math.sin(endAngle);
                const d =
                  spec.items.length === 1
                    ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
                    : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;
                startAngle = endAngle;
                return (
                  <path
                    key={`${item.label}-${idx}`}
                    d={d}
                    fill={CHART_PALETTE[idx % CHART_PALETTE.length]}
                    opacity={hoveredIdx === null || hoveredIdx === idx ? 0.92 : 0.45}
                    className="cursor-pointer transition-opacity"
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                  />
                );
              });
            })()}
          </svg>
          <div className="min-w-[140px] space-y-1.5 text-[11px]">
            {spec.items.map((item, idx) => {
              const pct = ((Math.max(0, item.value) / totalVal) * 100).toFixed(1);
              return (
                <div
                  key={`${item.label}-${idx}`}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  className="flex cursor-pointer items-center justify-between gap-3 rounded px-1.5 py-0.5 hover:bg-elevated"
                >
                  <span className="flex items-center gap-1.5 text-slate-200">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-xs"
                      style={{ backgroundColor: CHART_PALETTE[idx % CHART_PALETTE.length] }}
                    />
                    <span className="max-w-[110px] truncate">{item.label}</span>
                  </span>
                  <span className="font-mono text-slate-400">
                    {formatNum(item.value, spec.unit)} ({pct}%)
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto p-3">
          {(() => {
            const width = Math.max(360, spec.items.length * 56 + 64);
            const height = 210;
            const padL = 44;
            const padR = 18;
            const padT = 18;
            const padB = 34;
            const plotW = width - padL - padR;
            const plotH = height - padT - padB;
            const step = plotW / Math.max(1, spec.items.length);

            const points = spec.items.map((item, idx) => {
              const x = padL + step * idx + step / 2;
              const h = (Math.max(0, item.value) / maxVal) * plotH;
              const y = padT + (plotH - h);
              return { x, y, h, item };
            });

            return (
              <svg
                ref={svgRef}
                viewBox={`0 0 ${width} ${height}`}
                className="h-52 w-full min-w-[340px]"
                role="img"
                aria-label={spec.title || (spec.type === "line" ? "折线图" : "柱状图")}
              >
                {/* 水平参考网格线 */}
                {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                  const gy = padT + plotH * (1 - ratio);
                  const tickVal = Math.round(maxVal * ratio);
                  return (
                    <g key={ratio}>
                      <line
                        x1={padL}
                        x2={width - padR}
                        y1={gy}
                        y2={gy}
                        stroke="currentColor"
                        strokeOpacity={0.14}
                        strokeDasharray="3 3"
                      />
                      <text
                        x={padL - 6}
                        y={gy + 3}
                        textAnchor="end"
                        fill="currentColor"
                        fillOpacity={0.55}
                        fontSize={10}
                      >
                        {tickVal}
                      </text>
                    </g>
                  );
                })}

                {spec.type === "bar" ? (
                  points.map((pt, idx) => {
                    const barW = Math.min(34, Math.max(12, step * 0.56));
                    return (
                      <g
                        key={`${pt.item.label}-${idx}`}
                        className="cursor-pointer"
                        onMouseEnter={() => setHoveredIdx(idx)}
                        onMouseLeave={() => setHoveredIdx(null)}
                      >
                        <rect
                          x={pt.x - barW / 2}
                          y={pt.y}
                          width={barW}
                          height={Math.max(2, pt.h)}
                          rx={4}
                          fill={CHART_PALETTE[idx % CHART_PALETTE.length]}
                          opacity={hoveredIdx === null || hoveredIdx === idx ? 0.9 : 0.45}
                        />
                        <text
                          x={pt.x}
                          y={Math.max(12, pt.y - 5)}
                          textAnchor="middle"
                          fill="currentColor"
                          fillOpacity={0.78}
                          fontSize={10}
                        >
                          {pt.item.value}
                        </text>
                      </g>
                    );
                  })
                ) : (
                  <>
                    <polyline
                      fill="none"
                      stroke={CHART_PALETTE[0]}
                      strokeWidth={2.4}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      points={points.map((p) => `${p.x},${p.y}`).join(" ")}
                    />
                    {points.map((pt, idx) => (
                      <g
                        key={`${pt.item.label}-${idx}`}
                        className="cursor-pointer"
                        onMouseEnter={() => setHoveredIdx(idx)}
                        onMouseLeave={() => setHoveredIdx(null)}
                      >
                        <circle
                          cx={pt.x}
                          cy={pt.y}
                          r={hoveredIdx === idx ? 5.5 : 3.8}
                          fill={CHART_PALETTE[0]}
                        />
                        <text
                          x={pt.x}
                          y={Math.max(12, pt.y - 8)}
                          textAnchor="middle"
                          fill="currentColor"
                          fillOpacity={0.78}
                          fontSize={10}
                        >
                          {pt.item.value}
                        </text>
                      </g>
                    ))}
                  </>
                )}

                {/* X 轴标签 */}
                {points.map((pt, idx) => (
                  <text
                    key={`lbl-${idx}`}
                    x={pt.x}
                    y={height - 10}
                    textAnchor="middle"
                    fill="currentColor"
                    fillOpacity={0.7}
                    fontSize={10}
                  >
                    {pt.item.label.length > 8 ? `${pt.item.label.slice(0, 7)}…` : pt.item.label}
                  </text>
                ))}
              </svg>
            );
          })()}
        </div>
      )}
    </div>
  );
}
