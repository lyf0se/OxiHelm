import type { DbColumnMeta, DbForeignKeyMeta, DbTableStructure } from "../../types/oxihelm";

/**
 * 字段血缘与表依赖影响分析。
 *
 * 关系分四类置信度（由高到低）：
 * - `foreignKey`：确定关系，来自外键约束元数据（或 DDL 中的 FOREIGN KEY 子句）；
 * - `viewAst`：视图定义经 Rust `sqlparser` AST 解析得到的列映射；
 * - `historyHint`：本地 SQL 查询历史中 `a.col = b.col` 等值谓词推测；
 * - `sameName`：可能关系，不同表中同名且类型兼容的列，仅作为潜在关联提示。
 *
 * 本文件的前端纯函数可作为外键 / 同名推测的离线兜底；完整四档证据由后端
 * `db_field_lineage`（`oxihelm-db::lineage_ast`）统一产出，桌面端优先消费后端结果。
 * 所有表名/列名比较均大小写不敏感，返回值保留元数据中的原始名称。
 */

export type LineageConfidence = "foreignKey" | "viewAst" | "historyHint" | "sameName";
export type LineageEvidenceSource = "foreignKeys" | "ddl" | "viewAst" | "historyHint" | "sameName";

export const LINEAGE_CONFIDENCE_ORDER: readonly LineageConfidence[] = [
  "foreignKey",
  "viewAst",
  "historyHint",
  "sameName",
] as const;

/** 血缘图节点：一张表或视图及其字段清单。 */
export interface FieldLineageNode {
  table: string;
  database: string;
  /** 节点类型（后端返回 `table` | `view`；前端兜底推导时缺省）。 */
  kind?: "table" | "view" | string;
  columns: DbColumnMeta[];
}

/** 字段级血缘关系：source（子表/引用方列） → target（父表/被引用列）。 */
export interface FieldLineageRelation {
  id: string;
  sourceTable: string;
  sourceColumn: string;
  sourceDataType: string;
  targetTable: string;
  targetColumn: string;
  targetDataType: string;
  confidence: LineageConfidence;
  /** 证据来源：元数据外键 / DDL 外键 / 同名列推测。 */
  evidenceSource: LineageEvidenceSource;
  /** 外键约束名（仅 confidence === "foreignKey" 时存在）。 */
  constraintName?: string | null;
  onDelete?: string | null;
  onUpdate?: string | null;
  /** 面向用户的证据说明。 */
  evidence: string;
}

export interface FieldLineageGraph {
  nodes: FieldLineageNode[];
  relations: FieldLineageRelation[];
}

/** 表依赖影响条目：上游依赖或下游影响中的一张关联表。 */
export interface TableImpactEntry {
  table: string;
  /** 距离：1 表示直接依赖/影响，>1 表示递归传递。 */
  depth: number;
  /** 影响传播路径（保留原始表名）。 */
  path: string[];
  /** 与路径上一跳表之间的字段关系。 */
  relations: FieldLineageRelation[];
  confidence: LineageConfidence;
  transitive: boolean;
}

export interface TableImpactResult {
  table: string;
  /** 上游依赖：本表作为引用方，直接依赖了哪些表。 */
  upstream: TableImpactEntry[];
  /** 下游影响：哪些表直接或传递引用了本表（防环）。 */
  downstream: TableImpactEntry[];
  /** 影响传播中是否检测到环。 */
  hasCycle: boolean;
}

const TYPE_FAMILIES: Record<string, string> = {
  tinyint: "integer",
  smallint: "integer",
  mediumint: "integer",
  int: "integer",
  integer: "integer",
  bigint: "integer",
  serial: "integer",
  int1: "integer",
  int2: "integer",
  int3: "integer",
  int4: "integer",
  int8: "integer",
  bool: "integer",
  boolean: "integer",
  decimal: "decimal",
  dec: "decimal",
  numeric: "decimal",
  fixed: "decimal",
  float: "decimal",
  double: "decimal",
  real: "decimal",
  money: "decimal",
  smallmoney: "decimal",
  char: "text",
  nchar: "text",
  varchar: "text",
  nvarchar: "text",
  varchar2: "text",
  nvarchar2: "text",
  bpchar: "text",
  citext: "text",
  text: "text",
  tinytext: "text",
  mediumtext: "text",
  longtext: "text",
  ntext: "text",
  clob: "text",
  string: "text",
  enum: "text",
  set: "text",
  uuid: "text",
  uniqueidentifier: "text",
  binary: "binary",
  varbinary: "binary",
  blob: "binary",
  tinyblob: "binary",
  mediumblob: "binary",
  longblob: "binary",
  bytea: "binary",
  bit: "binary",
  image: "binary",
  raw: "binary",
  date: "datetime",
  datetime: "datetime",
  timestamp: "datetime",
  timestamptz: "datetime",
  time: "datetime",
  timetz: "datetime",
  year: "datetime",
  interval: "datetime",
  json: "json",
  jsonb: "json",
  xml: "json",
};

function keyOf(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeIdentifier(raw: string): string {
  const withoutQuotes = raw.trim().replace(/[`"[\]]/g, "");
  const segments = withoutQuotes.split(".");
  return (segments[segments.length - 1] ?? "").trim();
}

function splitIdentifiers(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => normalizeIdentifier(item))
    .filter((item) => item.length > 0);
}

function pairKey(
  sourceTable: string,
  sourceColumn: string,
  targetTable: string,
  targetColumn: string,
): string {
  return [
    keyOf(sourceTable),
    keyOf(sourceColumn),
    keyOf(targetTable),
    keyOf(targetColumn),
  ].join("|");
}

function normalizeDataType(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[`"[\]]/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\b(unsigned|zerofill)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function dataTypeFamily(raw: string): string | null {
  const normalized = normalizeDataType(raw);
  if (!normalized) return null;
  const base = normalized.split(" ")[0] ?? "";
  return TYPE_FAMILIES[base] ?? null;
}

/** 判断两个列类型是否属于同一兼容族（如 int 与 bigint、varchar(32) 与 text）。 */
export function areColumnTypesCompatible(left: string, right: string): boolean {
  const famLeft = dataTypeFamily(left);
  const famRight = dataTypeFamily(right);
  if (famLeft && famRight) return famLeft === famRight;
  if (!famLeft && !famRight) {
    const normLeft = normalizeDataType(left);
    const normRight = normalizeDataType(right);
    return normLeft.length > 0 && normLeft === normRight;
  }
  return false;
}

interface NormalizedForeignKey {
  name?: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete?: string | null;
  onUpdate?: string | null;
  fromDdl: boolean;
}

const FK_DDL_REGEX =
  /(?:CONSTRAINT\s+([^\s(,)]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([^\s(,)]+)\s*(?:\(([^)]+)\))?([^;\n]*)/gi;
const ON_DELETE_REGEX = /ON\s+DELETE\s+(cascade|restrict|set\s+null|no\s+action|set\s+default)/i;
const ON_UPDATE_REGEX = /ON\s+UPDATE\s+(cascade|restrict|set\s+null|no\s+action|set\s+default)/i;

/** 从 DDL 中补充提取 FOREIGN KEY 子句（元数据缺失或不完整时的兜底证据）。 */
function parseForeignKeysFromDdl(ddl: string): NormalizedForeignKey[] {
  const result: NormalizedForeignKey[] = [];
  for (const match of ddl.matchAll(FK_DDL_REGEX)) {
    const columns = splitIdentifiers(match[2] ?? "");
    const referencedTable = normalizeIdentifier(match[3] ?? "");
    if (columns.length === 0 || !referencedTable) continue;
    const tail = (match[5] ?? "").split(
      /,\s*(?=(?:CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|KEY|INDEX|CHECK)\b)/i,
    )[0] ?? "";
    const onDelete = tail.match(ON_DELETE_REGEX)?.[1];
    const onUpdate = tail.match(ON_UPDATE_REGEX)?.[1];
    result.push({
      name: match[1] ? normalizeIdentifier(match[1]) : undefined,
      columns,
      referencedTable,
      referencedColumns: splitIdentifiers(match[4] ?? ""),
      onDelete: onDelete ? onDelete.replace(/\s+/g, " ").toUpperCase() : null,
      onUpdate: onUpdate ? onUpdate.replace(/\s+/g, " ").toUpperCase() : null,
      fromDdl: true,
    });
  }
  return result;
}

function normalizeForeignKey(fk: DbForeignKeyMeta): NormalizedForeignKey {
  return {
    name: fk.name,
    columns: fk.columns.map((col) => normalizeIdentifier(col)).filter(Boolean),
    referencedTable: normalizeIdentifier(fk.referencedTable),
    referencedColumns: fk.referencedColumns.map((col) => normalizeIdentifier(col)).filter(Boolean),
    onDelete: fk.onDelete,
    onUpdate: fk.onUpdate,
    fromDdl: false,
  };
}

function formatEvidence(fk: NormalizedForeignKey): string {
  const label = fk.name
    ? `${fk.fromDdl ? "DDL 外键" : "外键约束"} ${fk.name}`
    : fk.fromDdl
      ? "DDL FOREIGN KEY 子句"
      : "外键约束（未命名）";
  const actions = [
    fk.onDelete ? `ON DELETE ${fk.onDelete}` : "",
    fk.onUpdate ? `ON UPDATE ${fk.onUpdate}` : "",
  ].filter(Boolean);
  return actions.length > 0 ? `${label} · ${actions.join(" · ")}` : label;
}

function pickConfidence(relations: FieldLineageRelation[]): LineageConfidence {
  for (const confidence of LINEAGE_CONFIDENCE_ORDER) {
    if (relations.some((r) => r.confidence === confidence)) return confidence;
  }
  return "sameName";
}

function compareEntries(a: TableImpactEntry, b: TableImpactEntry): number {
  return a.depth - b.depth || a.table.localeCompare(b.table);
}

/**
 * 构建字段血缘图：
 * 1. 从 `foreignKeys`（及 DDL 兜底）精确提取确定关系；
 * 2. 在不同表同名且类型兼容的列之间补充可能关系，并与外键关系去重。
 */
export function buildFieldLineage(tables: DbTableStructure[]): FieldLineageGraph {
  const nodeMap = new Map<string, FieldLineageNode>();
  const columnMap = new Map<string, Map<string, DbColumnMeta>>();

  for (const table of tables) {
    const tableKey = keyOf(table.table);
    if (!tableKey) continue;
    let node = nodeMap.get(tableKey);
    if (!node) {
      node = { table: table.table, database: table.database, columns: [] };
      nodeMap.set(tableKey, node);
      columnMap.set(tableKey, new Map());
    }
    const cols = columnMap.get(tableKey);
    if (!cols) continue;
    for (const col of table.columns ?? []) {
      const colKey = keyOf(col.name);
      if (!colKey || cols.has(colKey)) continue;
      cols.set(colKey, col);
      node.columns.push(col);
    }
  }

  const relations: FieldLineageRelation[] = [];
  const seenPairs = new Set<string>();
  const fkPairs = new Set<string>();

  const pushRelation = (relation: FieldLineageRelation, isFk: boolean) => {
    const forward = pairKey(
      relation.sourceTable,
      relation.sourceColumn,
      relation.targetTable,
      relation.targetColumn,
    );
    const reverse = pairKey(
      relation.targetTable,
      relation.targetColumn,
      relation.sourceTable,
      relation.sourceColumn,
    );
    if (seenPairs.has(forward)) return;
    if (!isFk && (fkPairs.has(forward) || fkPairs.has(reverse))) return;
    seenPairs.add(forward);
    if (isFk) fkPairs.add(forward);
    relations.push(relation);
  };

  for (const table of tables) {
    const tableKey = keyOf(table.table);
    const sourceCols = columnMap.get(tableKey);
    if (!tableKey || !sourceCols) continue;

    const fks: NormalizedForeignKey[] = [
      ...(table.foreignKeys ?? []).map(normalizeForeignKey),
      ...(table.ddl ? parseForeignKeysFromDdl(table.ddl) : []),
    ];

    for (const fk of fks) {
      const targetKey = keyOf(fk.referencedTable);
      if (!targetKey) continue;
      const targetCols = columnMap.get(targetKey);
      const targetNode = nodeMap.get(targetKey);

      for (let i = 0; i < fk.columns.length; i += 1) {
        const sourceColName = fk.columns[i];
        if (!sourceColName) continue;
        const sourceCol = sourceCols.get(keyOf(sourceColName));
        if (!sourceCol) continue;

        let targetColName = fk.referencedColumns[i];
        let targetCol = targetColName ? targetCols?.get(keyOf(targetColName)) : undefined;
        if (!targetColName && targetCols) {
          // 驱动未返回 referencedColumns 时，优先按同名列回退，其次使用单列主键。
          const sameName = targetCols.get(keyOf(sourceColName));
          if (sameName) {
            targetColName = sameName.name;
            targetCol = sameName;
          } else {
            const pkCols = (targetNode?.columns ?? []).filter((c) => c.isPrimaryKey);
            if (pkCols.length === 1) {
              targetColName = pkCols[0].name;
              targetCol = pkCols[0];
            }
          }
        }
        if (!targetColName) continue;

        pushRelation(
          {
            id: `fk:${pairKey(table.table, sourceCol.name, targetNode?.table ?? fk.referencedTable, targetColName)}`,
            sourceTable: table.table,
            sourceColumn: sourceCol.name,
            sourceDataType: sourceCol.dataType,
            targetTable: targetNode?.table ?? fk.referencedTable,
            targetColumn: targetCol?.name ?? targetColName,
            targetDataType: targetCol?.dataType ?? "",
            confidence: "foreignKey",
            evidenceSource: fk.fromDdl ? "ddl" : "foreignKeys",
            constraintName: fk.name,
            onDelete: fk.onDelete ?? null,
            onUpdate: fk.onUpdate ?? null,
            evidence: formatEvidence(fk),
          },
          true,
        );
      }
    }
  }

  // 同名且类型兼容列推测（双向提示，并去除已被外键覆盖的列对）
  const columnGroups = new Map<string, Array<{ tableKey: string; column: DbColumnMeta }>>();
  for (const [tableKey, cols] of columnMap) {
    for (const col of cols.values()) {
      const colKey = keyOf(col.name);
      const group = columnGroups.get(colKey) ?? [];
      group.push({ tableKey, column: col });
      columnGroups.set(colKey, group);
    }
  }

  for (const group of columnGroups.values()) {
    if (group.length < 2) continue;
    for (const from of group) {
      const fromTable = nodeMap.get(from.tableKey)?.table ?? from.tableKey;
      for (const to of group) {
        if (from.tableKey === to.tableKey) continue;
        if (!areColumnTypesCompatible(from.column.dataType, to.column.dataType)) continue;
        const toTable = nodeMap.get(to.tableKey)?.table ?? to.tableKey;
        const forward = pairKey(fromTable, from.column.name, toTable, to.column.name);
        const reverse = pairKey(toTable, to.column.name, fromTable, from.column.name);
        if (fkPairs.has(forward) || fkPairs.has(reverse)) continue;
        pushRelation(
          {
            id: `same:${forward}`,
            sourceTable: fromTable,
            sourceColumn: from.column.name,
            sourceDataType: from.column.dataType,
            targetTable: toTable,
            targetColumn: to.column.name,
            targetDataType: to.column.dataType,
            confidence: "sameName",
            evidenceSource: "sameName",
            evidence: `不同表同名列 ${from.column.name} 且类型兼容（${from.column.dataType} ≈ ${to.column.dataType}），潜在关联`,
          },
          false,
        );
      }
    }
  }

  return { nodes: [...nodeMap.values()], relations };
}

function resolveCanonicalTable(tableName: string, relations: FieldLineageRelation[]): string {
  const key = keyOf(tableName);
  for (const r of relations) {
    if (r.sourceTable === tableName || r.targetTable === tableName) return tableName;
  }
  for (const r of relations) {
    if (keyOf(r.sourceTable) === key) return r.sourceTable;
    if (keyOf(r.targetTable) === key) return r.targetTable;
  }
  return tableName;
}

/**
 * 评估某张表的上游依赖（直接引用了谁）与下游影响（谁直接或传递引用了本表）。
 * 下游采用宽度优先遍历并按表名去重，存在自引用或双向环时不会无限递归。
 */
export function buildTableImpact(
  tableName: string,
  relations: FieldLineageRelation[],
): TableImpactResult {
  const targetKey = keyOf(tableName);
  const canonical = resolveCanonicalTable(tableName, relations);

  const upstreamGroups = new Map<string, FieldLineageRelation[]>();
  for (const relation of relations) {
    if (keyOf(relation.sourceTable) !== targetKey) continue;
    const depKey = keyOf(relation.targetTable);
    if (!depKey || depKey === targetKey) continue;
    const group = upstreamGroups.get(depKey) ?? [];
    group.push(relation);
    upstreamGroups.set(depKey, group);
  }

  const upstream: TableImpactEntry[] = [...upstreamGroups.values()].map((rels) => ({
    table: rels[0].targetTable,
    depth: 1,
    path: [canonical, rels[0].targetTable],
    relations: rels,
    confidence: pickConfidence(rels),
    transitive: false,
  }));

  const visited = new Set<string>([targetKey]);
  const downstream: TableImpactEntry[] = [];
  let hasCycle = false;
  let frontier: Array<{ table: string; path: string[]; depth: number }> = [
    { table: canonical, path: [canonical], depth: 0 },
  ];

  while (frontier.length > 0) {
    const nextFrontier: Array<{ table: string; path: string[]; depth: number }> = [];
    for (const current of frontier) {
      const currentKey = keyOf(current.table);
      const incomingGroups = new Map<string, FieldLineageRelation[]>();
      for (const relation of relations) {
        if (keyOf(relation.targetTable) !== currentKey) continue;
        const srcKey = keyOf(relation.sourceTable);
        if (!srcKey) continue;
        const group = incomingGroups.get(srcKey) ?? [];
        group.push(relation);
        incomingGroups.set(srcKey, group);
      }

      for (const [srcKey, rels] of incomingGroups) {
        if (visited.has(srcKey)) {
          hasCycle = true;
          continue;
        }
        visited.add(srcKey);
        const nextTable = rels[0].sourceTable;
        const nextPath = [...current.path, nextTable];
        const nextDepth = current.depth + 1;
        downstream.push({
          table: nextTable,
          depth: nextDepth,
          path: nextPath,
          relations: rels,
          confidence: pickConfidence(rels),
          transitive: nextDepth > 1,
        });
        nextFrontier.push({ table: nextTable, path: nextPath, depth: nextDepth });
      }
    }
    frontier = nextFrontier;
  }

  upstream.sort(compareEntries);
  downstream.sort(compareEntries);

  return {
    table: canonical,
    upstream,
    downstream,
    hasCycle,
  };
}
