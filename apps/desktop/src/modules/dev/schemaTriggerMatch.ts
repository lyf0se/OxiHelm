import { splitQualifiedIdentifier } from "./sqlIdentifierAt";
import type { DbObjectNode } from "../../types/oxihelm";

/**
 * 对象树/表结构中的触发器归属匹配：
 * - 严格优先使用驱动返回的 `parentTable`（可能为 `table` 或 `schema.table` / `db.schema.table`）；
 * - 表名在树中以限定名展示时（如 `sales.orders`）要求 schema 完全一致；
 * - 表名以裸表名展示时（PostgreSQL `public` schema 与 SQL Server `dbo` schema 在树中折叠显示；MySQL 可能带库名），
 *   允许 `public`、`dbo` 或与当前数据库名相同的限定前缀，拒绝其它 schema 的同名表（如 `sales.orders`）；
 * - 仅在驱动缺失 `parentTable` 时回退到对定义文本 `ON [schema.]table` 的词边界解析。
 */

const TRIGGER_IDENT_PATTERN =
  '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_\\u0080-\\uFFFF][\\w$\\u0080-\\uFFFF]*)';
const TRIGGER_ON_TABLE_RE = new RegExp(
  `\\bON\\s+((?:${TRIGGER_IDENT_PATTERN}\\s*\\.\\s*)*${TRIGGER_IDENT_PATTERN})`,
  "i",
);

/** 折叠显示为裸表名的引擎默认 schema（PG `public` / SQL Server `dbo`）。 */
const COLLAPSED_DEFAULT_SCHEMAS = new Set(["public", "dbo"]);

function normalizeIdent(value: string): string {
  return value.trim().toLowerCase();
}

/** 判断 `parentTable`（或定义中的 `ON schema.table`）是否指向当前数据库下的目标表。 */
export function matchesTriggerParent(
  database: string,
  tableName: string,
  parentTable?: string | null,
  definition?: string | null,
): boolean {
  const tableParts = splitQualifiedIdentifier(tableName);
  if (tableParts.length === 0) return false;
  const tableShort = normalizeIdent(tableParts[tableParts.length - 1]);
  const tableSchema =
    tableParts.length >= 2 ? normalizeIdent(tableParts[tableParts.length - 2]) : null;

  const parentRaw = (parentTable ?? "").trim();
  let parentParts: string[] = [];
  if (parentRaw.length > 0) {
    parentParts = splitQualifiedIdentifier(parentRaw);
  } else if (definition) {
    const match = TRIGGER_ON_TABLE_RE.exec(definition);
    if (!match) return false;
    parentParts = splitQualifiedIdentifier(match[1]);
  } else {
    return false;
  }
  if (parentParts.length === 0) return false;
  if (normalizeIdent(parentParts[parentParts.length - 1]) !== tableShort) return false;
  if (parentParts.length === 1) {
    // 查询表为限定名（sales.orders）时，未限定的 parentTable 不足以证明归属，拒绝误配
    return tableSchema === null;
  }

  const parentSchema = normalizeIdent(parentParts[parentParts.length - 2]);
  if (tableSchema) {
    return parentSchema === tableSchema;
  }
  if (COLLAPSED_DEFAULT_SCHEMAS.has(parentSchema)) return true;
  const dbNorm = normalizeIdent(database);
  return dbNorm.length > 0 && parentSchema === dbNorm;
}

/** 按归属过滤当前数据库某张表的触发器对象。 */
export function filterTableTriggers(
  database: string,
  tableName: string,
  objects: DbObjectNode[],
): DbObjectNode[] {
  return objects.filter(
    (obj) =>
      obj.objectType.toUpperCase() === "TRIGGER" &&
      matchesTriggerParent(database, tableName, obj.parentTable, obj.definition),
  );
}
