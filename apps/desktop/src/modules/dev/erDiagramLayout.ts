import type { DbColumnMeta, DbTableStructure } from "../../types/oxihelm";

/** ER 图单张表卡片尺寸常量。 */
export const ER_CARD_WIDTH = 256;
export const ER_CARD_HEADER_H = 36;
export const ER_CARD_ROW_H = 24;
export const ER_CARD_FOOTER_H = 22;
export const ER_MAX_VISIBLE_COLS = 14;
const ER_GAP_X = 96;
const ER_GAP_Y = 48;
const ER_PADDING = 48;

/** ER 关系图中的表卡片布局节点。 */
export interface ErTableNode {
  table: string;
  database: string;
  x: number;
  y: number;
  width: number;
  height: number;
  columns: DbColumnMeta[];
  visibleColumns: DbColumnMeta[];
  hiddenColumnCount: number;
  pkColumns: string[];
  fkColumns: string[];
  indexCount: number;
  degree: number;
}

/** ER 关系图中的外键连线对象。 */
export interface ErRelationEdge {
  id: string;
  name: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  onDelete?: string | null;
  onUpdate?: string | null;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pathD: string;
  labelX: number;
  labelY: number;
}

/** 完整 ER 关系图布局结果。 */
export interface ErDiagramLayout {
  nodes: ErTableNode[];
  edges: ErRelationEdge[];
  width: number;
  height: number;
}

function normalizeTableRef(raw: string): string {
  const cleaned = raw.trim().replace(/[`"[\]]/g, "");
  const dot = cleaned.lastIndexOf(".");
  return dot >= 0 ? cleaned.slice(dot + 1) : cleaned;
}

function calcCardHeight(colCount: number): {
  height: number;
  visibleCount: number;
  hiddenCount: number;
} {
  const visibleCount = Math.min(colCount, ER_MAX_VISIBLE_COLS);
  const hiddenCount = Math.max(0, colCount - ER_MAX_VISIBLE_COLS);
  const bodyRows = Math.max(1, visibleCount);
  const footer = hiddenCount > 0 ? ER_CARD_FOOTER_H : 8;
  return {
    height: ER_CARD_HEADER_H + bodyRows * ER_CARD_ROW_H + footer,
    visibleCount,
    hiddenCount,
  };
}

/** 依据当前节点坐标实时计算所有外键连线的锚点与平滑三次贝塞尔曲线。 */
export function computeErEdgesForNodes(
  structures: DbTableStructure[],
  nodeMap: Map<string, ErTableNode>,
): ErRelationEdge[] {
  const edges: ErRelationEdge[] = [];
  const lowerLookup = new Map<string, ErTableNode>();
  for (const [k, n] of nodeMap.entries()) {
    lowerLookup.set(k.toLowerCase(), n);
    lowerLookup.set(normalizeTableRef(k).toLowerCase(), n);
  }

  const getColAnchorY = (node: ErTableNode, colName: string): number => {
    const idx = node.visibleColumns.findIndex(
      (c) => c.name.toLowerCase() === colName.toLowerCase(),
    );
    if (idx >= 0) {
      return node.y + ER_CARD_HEADER_H + idx * ER_CARD_ROW_H + ER_CARD_ROW_H / 2;
    }
    return node.y + ER_CARD_HEADER_H / 2;
  };

  let seq = 0;
  for (const st of structures) {
    const fromNode =
      nodeMap.get(st.table) ?? lowerLookup.get(normalizeTableRef(st.table).toLowerCase());
    if (!fromNode) continue;

    for (const fk of st.foreignKeys ?? []) {
      const targetKey = normalizeTableRef(fk.referencedTable).toLowerCase();
      const toNode = lowerLookup.get(targetKey);
      if (!toNode) continue;

      const fromCol = fk.columns[0] ?? "";
      const toCol = fk.referencedColumns[0] ?? "";
      const y1 = getColAnchorY(fromNode, fromCol);
      const y2 = getColAnchorY(toNode, toCol);

      let x1: number;
      let x2: number;
      let pathD: string;
      let labelX: number;
      let labelY: number;

      if (fromNode.table === toNode.table) {
        // 自关联外键：右侧优雅回环曲线
        x1 = fromNode.x + fromNode.width;
        x2 = fromNode.x + fromNode.width;
        const loopX = x1 + 54;
        const y2Adj = Math.abs(y1 - y2) < 8 ? y1 + 20 : y2;
        pathD = `M ${x1} ${y1} C ${loopX} ${y1}, ${loopX} ${y2Adj}, ${x2} ${y2Adj}`;
        labelX = loopX + 4;
        labelY = (y1 + y2Adj) / 2;
      } else {
        const fromCenter = fromNode.x + fromNode.width / 2;
        const toCenter = toNode.x + toNode.width / 2;
        if (toCenter >= fromCenter) {
          x1 = fromNode.x + fromNode.width;
          x2 = toNode.x;
        } else {
          x1 = fromNode.x;
          x2 = toNode.x + toNode.width;
        }
        const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
        const c1x = toCenter >= fromCenter ? x1 + dx : x1 - dx;
        const c2x = toCenter >= fromCenter ? x2 - dx : x2 + dx;
        pathD = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
        labelX = (x1 + x2) / 2;
        labelY = (y1 + y2) / 2 - 6;
      }

      seq += 1;
      edges.push({
        id: `fk-${seq}-${fromNode.table}-${toNode.table}-${fromCol}`,
        name: fk.name || `fk_${fromNode.table}_${fromCol}`,
        fromTable: fromNode.table,
        fromColumn: fromCol,
        toTable: toNode.table,
        toColumn: toCol,
        onDelete: fk.onDelete ?? null,
        onUpdate: fk.onUpdate ?? null,
        x1,
        y1,
        x2,
        y2,
        pathD,
        labelX,
        labelY,
      });
    }
  }

  return edges;
}

/**
 * 基于外键依赖拓扑自动排布 ER 图：
 * - 被引用的父表优先排在左侧层级，引用父表的子表排在右侧层级；
 * - 无任何外键关联的孤立表紧凑排列在下方网格中，保持整体画布整洁紧凑。
 */
export function computeErDiagramLayout(
  structures: DbTableStructure[],
  customPositions?: Record<string, { x: number; y: number }>,
): ErDiagramLayout {
  if (structures.length === 0) {
    return { nodes: [], edges: [], width: 800, height: 500 };
  }

  const lowerToActual = new Map<string, string>();
  for (const st of structures) {
    lowerToActual.set(st.table.toLowerCase(), st.table);
    lowerToActual.set(normalizeTableRef(st.table).toLowerCase(), st.table);
  }

  const degreeMap = new Map<string, number>();
  const parentRefs = new Map<string, Set<string>>(); // child -> parents
  const fkColsByTable = new Map<string, Set<string>>();

  for (const st of structures) {
    degreeMap.set(st.table, 0);
    parentRefs.set(st.table, new Set());
    fkColsByTable.set(st.table, new Set());
  }

  for (const st of structures) {
    for (const fk of st.foreignKeys ?? []) {
      for (const c of fk.columns) {
        fkColsByTable.get(st.table)?.add(c);
      }
      const targetActual = lowerToActual.get(normalizeTableRef(fk.referencedTable).toLowerCase());
      if (targetActual && targetActual !== st.table) {
        parentRefs.get(st.table)?.add(targetActual);
        degreeMap.set(st.table, (degreeMap.get(st.table) ?? 0) + 1);
        degreeMap.set(targetActual, (degreeMap.get(targetActual) ?? 0) + 1);
      } else if (targetActual === st.table) {
        degreeMap.set(st.table, (degreeMap.get(st.table) ?? 0) + 1);
      }
    }
  }

  // 分离有关系表与孤立表
  const connected = structures.filter((st) => (degreeMap.get(st.table) ?? 0) > 0);
  const isolated = structures.filter((st) => (degreeMap.get(st.table) ?? 0) === 0);

  // 为有关联的表计算拓扑列（父表在左，子表在右）
  const layerMap = new Map<string, number>();
  const computeLayer = (table: string, visiting: Set<string>): number => {
    const cached = layerMap.get(table);
    if (cached !== undefined) return cached;
    if (visiting.has(table)) return 0;
    visiting.add(table);
    let maxParent = -1;
    for (const parent of parentRefs.get(table) ?? []) {
      maxParent = Math.max(maxParent, computeLayer(parent, visiting));
    }
    visiting.delete(table);
    const layer = maxParent + 1;
    layerMap.set(table, layer);
    return layer;
  };

  for (const st of connected) {
    computeLayer(st.table, new Set());
  }

  const layers = new Map<number, DbTableStructure[]>();
  for (const st of connected) {
    const l = layerMap.get(st.table) ?? 0;
    const arr = layers.get(l) ?? [];
    arr.push(st);
    layers.set(l, arr);
  }

  const nodeMap = new Map<string, ErTableNode>();
  let connectedBottomY = ER_PADDING;

  const sortedLayerKeys = [...layers.keys()].sort((a, b) => a - b);
  for (const layerIdx of sortedLayerKeys) {
    const group = layers.get(layerIdx) ?? [];
    // 按连接度降序排列让核心主表靠上
    group.sort(
      (a, b) =>
        (degreeMap.get(b.table) ?? 0) - (degreeMap.get(a.table) ?? 0) ||
        a.table.localeCompare(b.table),
    );
    let curY = ER_PADDING;
    const colX = ER_PADDING + layerIdx * (ER_CARD_WIDTH + ER_GAP_X);

    for (const st of group) {
      const { height, visibleCount, hiddenCount } = calcCardHeight(st.columns.length);
      const custom = customPositions?.[st.table];
      const x = custom?.x ?? colX;
      const y = custom?.y ?? curY;
      nodeMap.set(st.table, {
        table: st.table,
        database: st.database,
        x,
        y,
        width: ER_CARD_WIDTH,
        height,
        columns: st.columns,
        visibleColumns: st.columns.slice(0, visibleCount),
        hiddenColumnCount: hiddenCount,
        pkColumns: st.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
        fkColumns: [...(fkColsByTable.get(st.table) ?? [])],
        indexCount: st.indexes?.length ?? 0,
        degree: degreeMap.get(st.table) ?? 0,
      });
      curY += height + ER_GAP_Y;
      connectedBottomY = Math.max(connectedBottomY, curY);
    }
  }

  // 孤立表按 4 列紧凑网格排在下方
  const isolatedCols = Math.min(4, Math.max(2, sortedLayerKeys.length || 3));
  const colHeights = new Array<number>(isolatedCols).fill(
    connected.length > 0 ? connectedBottomY + 24 : ER_PADDING,
  );
  const sortedIsolated = [...isolated].sort((a, b) => a.table.localeCompare(b.table));

  for (const st of sortedIsolated) {
    // 选当前最矮的一列放入，自动保持视觉均衡
    let bestCol = 0;
    for (let i = 1; i < isolatedCols; i += 1) {
      if (colHeights[i] < colHeights[bestCol]) bestCol = i;
    }
    const { height, visibleCount, hiddenCount } = calcCardHeight(st.columns.length);
    const custom = customPositions?.[st.table];
    const x = custom?.x ?? ER_PADDING + bestCol * (ER_CARD_WIDTH + ER_GAP_X * 0.6);
    const y = custom?.y ?? colHeights[bestCol];
    nodeMap.set(st.table, {
      table: st.table,
      database: st.database,
      x,
      y,
      width: ER_CARD_WIDTH,
      height,
      columns: st.columns,
      visibleColumns: st.columns.slice(0, visibleCount),
      hiddenColumnCount: hiddenCount,
      pkColumns: st.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
      fkColumns: [],
      indexCount: st.indexes?.length ?? 0,
      degree: 0,
    });
    colHeights[bestCol] += height + ER_GAP_Y * 0.75;
  }

  const nodes = [...nodeMap.values()];
  const edges = computeErEdgesForNodes(structures, nodeMap);

  let maxX = 800;
  let maxY = 500;
  for (const n of nodes) {
    maxX = Math.max(maxX, n.x + n.width + ER_PADDING * 2);
    maxY = Math.max(maxY, n.y + n.height + ER_PADDING * 2);
  }

  return { nodes, edges, width: maxX, height: maxY };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 导出独立可打开、带完整样式与箭头的纯矢量 `.svg` 文件内容。 */
export function buildExportableErSvg(layout: ErDiagramLayout, title: string): string {
  const w = Math.ceil(layout.width);
  const h = Math.ceil(layout.height);

  const edgeSvg = layout.edges
    .map(
      (e) =>
        `  <g>
    <path d="${e.pathD}" fill="none" stroke="#38bdf8" stroke-width="1.8" marker-end="url(#er-arrow)"/>
    <text x="${e.labelX.toFixed(1)}" y="${e.labelY.toFixed(1)}" font-family="ui-monospace, monospace" font-size="10" fill="#94a3b8" text-anchor="middle">${escapeXml(`${e.fromColumn} → ${e.toColumn}`)}</text>
  </g>`,
    )
    .join("\n");

  const nodeSvg = layout.nodes
    .map((n) => {
      const fkSet = new Set(n.fkColumns.map((c) => c.toLowerCase()));
      const rows = n.visibleColumns
        .map((c, idx) => {
          const ry = n.y + ER_CARD_HEADER_H + idx * ER_CARD_ROW_H + 16;
          const badge = c.isPrimaryKey ? "PK" : fkSet.has(c.name.toLowerCase()) ? "FK" : "";
          const badgeColor = c.isPrimaryKey ? "#f59e0b" : "#38bdf8";
          return `    <text x="${n.x + 12}" y="${ry}" font-family="ui-monospace, monospace" font-size="11" fill="#e2e8f0">${escapeXml(c.name)}</text>
    ${badge ? `<text x="${n.x + n.width - 96}" y="${ry}" font-family="ui-monospace, monospace" font-size="9" font-weight="700" fill="${badgeColor}">${badge}</text>` : ""}
    <text x="${n.x + n.width - 12}" y="${ry}" font-family="ui-monospace, monospace" font-size="10" fill="#94a3b8" text-anchor="end">${escapeXml(c.dataType.slice(0, 14))}</text>`;
        })
        .join("\n");

      const footer =
        n.hiddenColumnCount > 0
          ? `    <text x="${n.x + n.width / 2}" y="${n.y + n.height - 7}" font-family="system-ui, sans-serif" font-size="10" fill="#64748b" text-anchor="middle">+${n.hiddenColumnCount} 更多列</text>`
          : "";

      return `  <g>
    <rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="10" fill="#0f172a" stroke="#334155" stroke-width="1.2"/>
    <path d="M ${n.x + 10} ${n.y} H ${n.x + n.width - 10} Q ${n.x + n.width} ${n.y} ${n.x + n.width} ${n.y + 10} V ${n.y + ER_CARD_HEADER_H} H ${n.x} V ${n.y + 10} Q ${n.x} ${n.y} ${n.x + 10} ${n.y} Z" fill="#1e293b"/>
    <text x="${n.x + 12}" y="${n.y + 23}" font-family="ui-monospace, monospace" font-size="12" font-weight="700" fill="#f8fafc">${escapeXml(n.table)}</text>
${rows}
${footer}
  </g>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <title>${escapeXml(title)}</title>
  <defs>
    <marker id="er-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8"/>
    </marker>
  </defs>
  <rect width="100%" height="100%" fill="#020617"/>
  <text x="20" y="26" font-family="system-ui, sans-serif" font-size="13" font-weight="600" fill="#94a3b8">${escapeXml(title)} · ${layout.nodes.length} 表 / ${layout.edges.length} 关系</text>
${edgeSvg}
${nodeSvg}
</svg>
`;
}
