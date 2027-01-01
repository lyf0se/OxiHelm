/** MongoDB 聚合结果表格模型与创建索引伪 SQL 生成（纯函数）。 */

export interface MongoAggregateCell {
  text: string;
  isNull: boolean;
}

export interface MongoAggregateTableModel {
  columns: string[];
  rows: MongoAggregateCell[][];
}

/** 判断是否为普通对象（非数组、非 null）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 聚合单元格展示文本：null/undefined → NULL；对象/数组 → JSON；其余 String。 */
export function formatMongoAggregateValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * 将聚合返回的文档数组转为表格模型：
 * - 列取所有对象文档顶层键的并集（`_id` 优先排第一；保持首次出现顺序）；
 * - 纯标量结果或无对象字段时退化为单列 `value`；对象与标量混排时追加 `(标量值)` 列；
 * - 缺失键与 null 值标记为 NULL；嵌套对象/数组序列化为 JSON 文本。
 */
export function buildMongoAggregateTable(docs: unknown[]): MongoAggregateTableModel {
  const columns: string[] = [];
  const seen = new Set<string>();
  let hasScalar = false;
  for (const doc of docs) {
    if (isPlainRecord(doc)) {
      for (const key of Object.keys(doc)) {
        if (!seen.has(key)) {
          seen.add(key);
          columns.push(key);
        }
      }
    } else {
      hasScalar = true;
    }
  }
  const mixedScalarColumn = "(标量值)";
  const scalarColumn = columns.length === 0 ? "value" : mixedScalarColumn;
  if (columns.length === 0 || hasScalar) {
    columns.push(scalarColumn);
  }
  if (seen.has("_id")) {
    const idx = columns.indexOf("_id");
    if (idx > 0) {
      columns.splice(idx, 1);
      columns.unshift("_id");
    }
  }

  const rows: MongoAggregateCell[][] = docs.map((doc) => {
    if (isPlainRecord(doc)) {
      return columns.map((col) => {
        if (col === mixedScalarColumn) return { text: "NULL", isNull: true };
        const value = doc[col];
        if (value === null || value === undefined) return { text: "NULL", isNull: true };
        return { text: formatMongoAggregateValue(value), isNull: false };
      });
    }
    return columns.map((col) => {
      if (col === scalarColumn) {
        if (doc === null || doc === undefined) return { text: "NULL", isNull: true };
        return { text: formatMongoAggregateValue(doc), isNull: false };
      }
      return { text: "NULL", isNull: true };
    });
  });

  return { columns, rows };
}

const VALID_STRING_INDEX_DIRECTIONS = new Set(["text", "2d", "2dsphere", "hashed"]);

export type MongoIndexRiskSqlResult =
  | { ok: true; sql: string; fieldCount: number }
  | { ok: false; error: string };

/**
 * 生成与后端 `build_mongo_create_index_risk_sql` 一致的风控伪 SQL：
 * `CREATE [UNIQUE ]INDEX <name> ON <target> (<field> <ASC|DESC|text|2d|2dsphere|hashed>, ...)`。
 * 校验口径与 `validate_index_keys` 对齐（非空对象；值仅允许 ±1 或特殊索引类型字符串）。
 */
export function buildMongoCreateIndexRiskSql(
  keysJson: string,
  unique: boolean,
  indexName: string,
  target: string,
): MongoIndexRiskSqlResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(keysJson.trim());
  } catch {
    return { ok: false, error: "索引键不是合法 JSON" };
  }
  if (!isPlainRecord(parsed) || Object.keys(parsed).length === 0) {
    return { ok: false, error: '索引键必须是非空 JSON 对象（如 {"email": 1}）' };
  }
  const columns: string[] = [];
  for (const [field, rawDirection] of Object.entries(parsed)) {
    if (!field.trim() || field.startsWith("$")) {
      return { ok: false, error: `非法索引字段名 \`${field}\`` };
    }
    let direction: string;
    if (rawDirection === 1) {
      direction = "ASC";
    } else if (rawDirection === -1) {
      direction = "DESC";
    } else if (typeof rawDirection === "string") {
      const trimmed = rawDirection.trim();
      if (!VALID_STRING_INDEX_DIRECTIONS.has(trimmed)) {
        return {
          ok: false,
          error: `字段 \`${field}\` 的索引类型无效：仅支持 1 / -1 / text / 2d / 2dsphere / hashed`,
        };
      }
      direction = trimmed;
    } else {
      return {
        ok: false,
        error: `字段 \`${field}\` 的索引类型无效：仅支持 1 / -1 / text / 2d / 2dsphere / hashed`,
      };
    }
    columns.push(`${field} ${direction}`);
  }
  const name = indexName.trim() || "mongo_idx";
  const sql = `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name} ON ${target} (${columns.join(", ")})`;
  return { ok: true, sql, fieldCount: columns.length };
}
