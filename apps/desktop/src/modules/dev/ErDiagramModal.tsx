import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Loader2,
  Maximize2,
  Network,
  RefreshCw,
  RotateCcw,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { triggerDownload } from "./helpers";
import {
  ER_CARD_HEADER_H,
  ER_CARD_ROW_H,
  buildExportableErSvg,
  computeErDiagramLayout,
} from "./erDiagramLayout";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

const MAX_ER_TABLES = 80;
const CONCURRENCY = 6;

async function fetchDatabaseStructures(
  connId: string,
  database: string,
  onProgress: (done: number, total: number) => void,
): Promise<{ structures: DbTableStructure[]; truncated: boolean; totalTables: number }> {
  const nodes = await oxiBridge.dbListDatabaseTables(connId, database);
  const baseTables = nodes.filter((n) => n.tableType.toUpperCase() !== "VIEW");
  const truncated = baseTables.length > MAX_ER_TABLES;
  const targets = baseTables.slice(0, MAX_ER_TABLES);
  onProgress(0, targets.length);

  const results: DbTableStructure[] = [];
  let completed = 0;

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const chunk = targets.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map((t) => oxiBridge.dbTableStructure(connId, database || null, t.name)),
    );
    for (const item of settled) {
      completed += 1;
      if (item.status === "fulfilled") {
        results.push(item.value);
      }
    }
    onProgress(completed, targets.length);
  }

  return { structures: results, truncated, totalTables: baseTables.length };
}

export interface ErDiagramModalProps {
  connection: ConnectionSummary;
  database: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
  onLocateTable: (conn: ConnectionSummary, database: string, tableName: string) => void;
}

/**
 * 纯 SVG 交互式数据库 ER 关系图查看器：
 * - 自动拓扑排布、滚轮缩放、画布拖拽平移、单表拖拽微调（外键连线实时跟随）；
 * - 选中/悬浮高亮上下游关联表与外键连线；
 * - 支持一键定位打开表查看器、导出高清独立 `.svg` 矢量图。
 */
export function ErDiagramModal({
  connection,
  database,
  onClose,
  onNotify,
  onLocateTable,
}: ErDiagramModalProps) {
  const [structures, setStructures] = useState<DbTableStructure[]>([]);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [truncatedCount, setTruncatedCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [hideIsolated, setHideIsolated] = useState(false);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>(
    {},
  );

  // 画布缩放与平移状态
  const [scale, setScale] = useState(0.92);
  const [pan, setPan] = useState({ x: 24, y: 24 });
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<
    | { kind: "pan"; startX: number; startY: number; origX: number; origY: number }
    | { kind: "node"; table: string; startX: number; startY: number; origX: number; origY: number }
    | null
  >(null);

  const effectiveDb = database.trim() || connection.database || (connection.kind === "sqlite" ? "main" : "");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    setTruncatedCount(null);
    try {
      const { structures: list, truncated, totalTables } = await fetchDatabaseStructures(
        connection.id,
        effectiveDb,
        (done, total) => setProgress({ done, total }),
      );
      setStructures(list);
      if (truncated) setTruncatedCount(totalTables);
      setCustomPositions({});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection.id, effectiveDb]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const fullLayout = useMemo(
    () => computeErDiagramLayout(structures, customPositions),
    [structures, customPositions],
  );

  const filteredLayout = useMemo(() => {
    const kw = search.trim().toLowerCase();
    const visibleNodes = fullLayout.nodes.filter((n) => {
      if (hideIsolated && n.degree === 0) return false;
      if (!kw) return true;
      return (
        n.table.toLowerCase().includes(kw) ||
        n.columns.some((c) => c.name.toLowerCase().includes(kw))
      );
    });
    const visibleSet = new Set(visibleNodes.map((n) => n.table));
    const visibleEdges = fullLayout.edges.filter(
      (e) => visibleSet.has(e.fromTable) && visibleSet.has(e.toTable),
    );
    return {
      ...fullLayout,
      nodes: visibleNodes,
      edges: visibleEdges,
    };
  }, [fullLayout, search, hideIsolated]);

  // 高亮集合：选中表/悬浮连线时的直接关联节点与连线
  const highlight = useMemo(() => {
    const hoveredEdge = hoveredEdgeId
      ? filteredLayout.edges.find((e) => e.id === hoveredEdgeId) ?? null
      : null;

    if (!selectedTable && !hoveredEdge) {
      return { active: false, tables: new Set<string>(), edges: new Set<string>(), focusedEdge: null };
    }

    const tables = new Set<string>();
    const edges = new Set<string>();
    if (hoveredEdge) {
      edges.add(hoveredEdge.id);
      tables.add(hoveredEdge.fromTable);
      tables.add(hoveredEdge.toTable);
    }
    if (selectedTable) {
      tables.add(selectedTable);
      for (const e of filteredLayout.edges) {
        if (e.fromTable === selectedTable || e.toTable === selectedTable) {
          edges.add(e.id);
          tables.add(e.fromTable);
          tables.add(e.toTable);
        }
      }
    }
    return { active: true, tables, edges, focusedEdge: hoveredEdge };
  }, [filteredLayout.edges, selectedTable, hoveredEdgeId]);

  const handleFitView = useCallback(() => {
    const box = canvasRef.current;
    if (!box || filteredLayout.nodes.length === 0) {
      setScale(1);
      setPan({ x: 24, y: 24 });
      return;
    }
    const bw = Math.max(320, box.clientWidth - 40);
    const bh = Math.max(240, box.clientHeight - 40);
    const nextScale = Math.min(1.15, Math.max(0.3, Math.min(bw / filteredLayout.width, bh / filteredLayout.height)));
    setScale(Number(nextScale.toFixed(2)));
    setPan({ x: 20, y: 20 });
  }, [filteredLayout]);

  const handleExportSvg = () => {
    const title = `${connection.name} · ${effectiveDb || "default"} ER 关系图`;
    const svgText = buildExportableErSvg(filteredLayout, title);
    const safeDb = (effectiveDb || connection.name).replace(/[^a-zA-Z0-9_-]/g, "_");
    triggerDownload(`oxihelm_er_${safeDb}_${Date.now()}.svg`, svgText, "image/svg+xml;charset=utf-8");
    onNotify("已导出高清 ER 关系图 SVG 文件");
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === "pan") {
        setPan({ x: d.origX + (e.clientX - d.startX), y: d.origY + (e.clientY - d.startY) });
      } else {
        const dx = (e.clientX - d.startX) / scale;
        const dy = (e.clientY - d.startY) / scale;
        setCustomPositions((prev) => ({
          ...prev,
          [d.table]: { x: Math.max(16, Math.round(d.origX + dx)), y: Math.max(16, Math.round(d.origY + dy)) },
        }));
      }
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [scale]);

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
    >
      <div
        role="dialog"
        aria-label="ER 关系图"
        className="flex h-[90vh] w-[94vw] max-w-[1440px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-panel shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/55 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Network className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold text-slate-100">ER 关系图</h2>
            <span className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-300">
              {connection.name} · {effectiveDb || "default"}
            </span>
            <span className="rounded-md bg-accent-soft px-2 py-0.5 font-mono text-2xs text-accent">
              {filteredLayout.nodes.length} 表 · {filteredLayout.edges.length} 外键关系
            </span>
            {truncatedCount && (
              <span className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-2xs text-amber-300">
                共 {truncatedCount} 表，已加载前 {MAX_ER_TABLES} 张基础表
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-2xs">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                aria-label="筛选 ER 图表名或字段"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="筛选表名或字段..."
                className="w-40 rounded-lg border border-slate-700 bg-panel py-1 pl-6 pr-2 text-2xs text-slate-200 outline-none focus:border-accent"
              />
            </div>

            <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-700/80 bg-panel px-2 py-1 text-slate-300">
              <input
                type="checkbox"
                checked={hideIsolated}
                onChange={(e) => setHideIsolated(e.target.checked)}
                className="accent-accent"
              />
              仅看关联表
            </label>

            <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel">
              <button
                type="button"
                aria-label="缩小画布"
                onClick={() => setScale((s) => Math.max(0.25, Number((s - 0.15).toFixed(2))))}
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
                onClick={() => setScale((s) => Math.min(2, Number((s + 0.15).toFixed(2))))}
                className="px-2 py-1 text-slate-300 hover:bg-elevated"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="自适应画布"
                onClick={handleFitView}
                className="border-l border-slate-700 px-2 py-1 text-slate-300 hover:bg-elevated"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              title="恢复自动拓扑布局"
              onClick={() => {
                setCustomPositions({});
                setPan({ x: 24, y: 24 });
                setScale(0.92);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
            >
              <RotateCcw className="h-3 w-3" />
              重置布局
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>

            <button
              type="button"
              disabled={filteredLayout.nodes.length === 0}
              onClick={handleExportSvg}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              导出 SVG
            </button>

            <button
              type="button"
              aria-label="关闭 ER 关系图"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 主画布区 */}
        <div
          ref={canvasRef}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
              e.preventDefault();
              const delta = e.deltaY > 0 ? -0.08 : 0.08;
              setScale((s) => Math.min(2, Math.max(0.25, Number((s + delta).toFixed(2)))));
            }
          }}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            setSelectedTable(null);
            dragRef.current = {
              kind: "pan",
              startX: e.clientX,
              startY: e.clientY,
              origX: pan.x,
              origY: pan.y,
            };
          }}
          className="relative flex-1 cursor-grab overflow-hidden bg-code active:cursor-grabbing"
          style={{
            backgroundImage:
              "radial-gradient(circle, rgba(148,163,184,0.16) 1px, transparent 1px)",
            backgroundSize: "20px 20px",
          }}
        >
          {loading ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-accent" />
              <span>
                正在扫描全库表结构与外键关系（{progress.done} / {progress.total || "..."}）...
              </span>
            </div>
          ) : error ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="inline-flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300">
                <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            </div>
          ) : filteredLayout.nodes.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-slate-500">
              <Network className="h-8 w-8 text-slate-600" />
              <span>当前筛选条件下暂无可展示的数据表</span>
            </div>
          ) : (
            <svg
              aria-label="ER 关系图画布"
              width="100%"
              height="100%"
              className="select-none"
            >
              <defs>
                <marker
                  id="oxi-er-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
                </marker>
                <marker
                  id="oxi-er-arrow-hi"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
                </marker>
              </defs>

              <g transform={`translate(${pan.x}, ${pan.y}) scale(${scale})`}>
                {/* 外键连线层 */}
                {filteredLayout.edges.map((edge) => {
                  const isHi = !highlight.active || highlight.edges.has(edge.id);
                  const isFocused = highlight.active && highlight.edges.has(edge.id);
                  return (
                    <g
                      key={edge.id}
                      onMouseEnter={() => setHoveredEdgeId(edge.id)}
                      onMouseLeave={() => setHoveredEdgeId((cur) => (cur === edge.id ? null : cur))}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedTable(edge.fromTable);
                      }}
                      className="cursor-pointer"
                      style={{ opacity: isHi ? 1 : 0.2 }}
                    >
                      {/* 宽隐形命中线方便鼠标悬停 */}
                      <path d={edge.pathD} fill="none" stroke="transparent" strokeWidth={12} />
                      <path
                        d={edge.pathD}
                        fill="none"
                        stroke={isFocused ? "#38bdf8" : "#64748b"}
                        strokeWidth={isFocused ? 2.4 : 1.5}
                        markerEnd={isFocused ? "url(#oxi-er-arrow-hi)" : "url(#oxi-er-arrow)"}
                      />
                      <circle cx={edge.x1} cy={edge.y1} r={3} fill={isFocused ? "#38bdf8" : "#94a3b8"} />
                      {isFocused && (
                        <g transform={`translate(${edge.labelX}, ${edge.labelY})`}>
                          <rect
                            x={-68}
                            y={-11}
                            width={136}
                            height={18}
                            rx={5}
                            fill="#0f172a"
                            stroke="#38bdf8"
                            strokeWidth={0.8}
                          />
                          <text
                            textAnchor="middle"
                            y={2}
                            fontSize={10}
                            fontFamily="ui-monospace, monospace"
                            fill="#e0f2fe"
                          >
                            {edge.fromColumn} → {edge.toColumn}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}

                {/* 表卡片节点层 */}
                {filteredLayout.nodes.map((node) => {
                  const isHi = !highlight.active || highlight.tables.has(node.table);
                  const isSelected = selectedTable === node.table;
                  const fkSet = new Set(node.fkColumns.map((c) => c.toLowerCase()));

                  return (
                    <g
                      key={node.table}
                      transform={`translate(${node.x}, ${node.y})`}
                      style={{ opacity: isHi ? 1 : 0.3 }}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return;
                        e.stopPropagation();
                        setSelectedTable(node.table);
                        dragRef.current = {
                          kind: "node",
                          table: node.table,
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: node.x,
                          origY: node.y,
                        };
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onLocateTable(connection, node.database || effectiveDb, node.table);
                        onClose();
                      }}
                      className="cursor-move"
                    >
                      <rect
                        width={node.width}
                        height={node.height}
                        rx={10}
                        fill="#0f172a"
                        stroke={isSelected ? "#38bdf8" : "#334155"}
                        strokeWidth={isSelected ? 2 : 1.1}
                      />
                      {/* 表头 */}
                      <path
                        d={`M 10 0 H ${node.width - 10} Q ${node.width} 0 ${node.width} 10 V ${ER_CARD_HEADER_H} H 0 V 10 Q 0 0 10 0 Z`}
                        fill={isSelected ? "#0c4a6e" : "#1e293b"}
                      />
                      <text
                        x={12}
                        y={22}
                        fontSize={12}
                        fontWeight={700}
                        fontFamily="ui-monospace, monospace"
                        fill="#f8fafc"
                      >
                        {node.table.length > 22 ? `${node.table.slice(0, 21)}…` : node.table}
                      </text>
                      {/* 右上角一键打开表 */}
                      <g
                        transform={`translate(${node.width - 28}, 8)`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onLocateTable(connection, node.database || effectiveDb, node.table);
                          onClose();
                        }}
                        className="cursor-pointer"
                      >
                        <title>打开表查看器</title>
                        <rect width={20} height={20} rx={5} fill="rgba(15,23,42,0.55)" />
                        <ExternalLink x={4} y={4} width={12} height={12} color="#38bdf8" />
                      </g>

                      {/* 字段行 */}
                      {node.visibleColumns.map((col, idx) => {
                        const rowY = ER_CARD_HEADER_H + idx * ER_CARD_ROW_H;
                        const isPk = col.isPrimaryKey;
                        const isFk = fkSet.has(col.name.toLowerCase());
                        return (
                          <g key={col.name} transform={`translate(0, ${rowY})`}>
                            {idx > 0 && (
                              <line
                                x1={8}
                                y1={0}
                                x2={node.width - 8}
                                y2={0}
                                stroke="#1e293b"
                                strokeWidth={0.8}
                              />
                            )}
                            <text
                              x={12}
                              y={16}
                              fontSize={11}
                              fontFamily="ui-monospace, monospace"
                              fill={isPk ? "#fde68a" : isFk ? "#7dd3fc" : "#e2e8f0"}
                            >
                              {col.name.length > 16 ? `${col.name.slice(0, 15)}…` : col.name}
                            </text>
                            {(isPk || isFk) && (
                              <text
                                x={node.width - 96}
                                y={15}
                                fontSize={9}
                                fontWeight={700}
                                fontFamily="ui-monospace, monospace"
                                fill={isPk ? "#f59e0b" : "#38bdf8"}
                              >
                                {isPk ? "PK" : "FK"}
                              </text>
                            )}
                            <text
                              x={node.width - 12}
                              y={16}
                              textAnchor="end"
                              fontSize={10}
                              fontFamily="ui-monospace, monospace"
                              fill="#94a3b8"
                            >
                              {col.dataType.length > 13
                                ? `${col.dataType.slice(0, 12)}…`
                                : col.dataType}
                            </text>
                          </g>
                        );
                      })}

                      {node.hiddenColumnCount > 0 && (
                        <text
                          x={node.width / 2}
                          y={node.height - 6}
                          textAnchor="middle"
                          fontSize={10}
                          fill="#64748b"
                        >
                          +{node.hiddenColumnCount} 更多列（双击打开完整结构）
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>

        {/* 底栏交互提示与当前关系详情 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-elevated/45 px-4 py-2 text-2xs text-slate-400">
          <span>
            {highlight.focusedEdge ? (
              <span className="font-mono text-sky-300">
                外键 {highlight.focusedEdge.name}：{highlight.focusedEdge.fromTable}.
                {highlight.focusedEdge.fromColumn} → {highlight.focusedEdge.toTable}.
                {highlight.focusedEdge.toColumn}
                {highlight.focusedEdge.onDelete ? ` · ON DELETE ${highlight.focusedEdge.onDelete}` : ""}
                {highlight.focusedEdge.onUpdate ? ` · ON UPDATE ${highlight.focusedEdge.onUpdate}` : ""}
              </span>
            ) : selectedTable ? (
              <span className="font-mono text-slate-200">
                已选中表 <strong className="text-accent">{selectedTable}</strong>（关联连线已高亮，双击卡片可直接打开表查看器）
              </span>
            ) : (
              "提示：滚轮缩放 · 拖动空白处平移 · 拖动表卡片微调位置 · 单击表高亮外键关系 · 双击表直接定位打开"
            )}
          </span>
          {selectedTable && (
            <button
              type="button"
              onClick={() => {
                onLocateTable(connection, effectiveDb, selectedTable);
                onClose();
              }}
              className="inline-flex items-center gap-1 rounded-md border border-accent/45 bg-accent-soft px-2 py-0.5 font-semibold text-accent hover:bg-accent hover:text-accent-fg"
            >
              <ExternalLink className="h-3 w-3" />
              定位打开 {selectedTable}
            </button>
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}
