/**
 * MongoDB 集合管理 / 批量 CRUD / BSON 恢复的前端风控伪 SQL 与输入校验纯函数。
 *
 * 风控伪 SQL 与后端 `oxihelm-core::mongo_crud` / `mongodb_driver::build_mongo_risk_command`
 * 保持同一口径，确保前端预评估与服务端强制复核定级一致。
 */

export type MongoCollectionRiskOp = "create" | "drop" | "rename";

/** 构造集合管理风控伪 SQL（create → CREATE TABLE；drop/rename 带 dropTarget → L2）。 */
export function buildMongoCollectionRiskSql(
  op: MongoCollectionRiskOp,
  database: string,
  collection: string,
  options?: { newName?: string; dropTarget?: boolean },
): string {
  const db = database.trim();
  const coll = collection.trim();
  if (op === "create") {
    return `CREATE TABLE ${db}.${coll} (doc TEXT)`;
  }
  if (op === "drop") {
    return `DROP TABLE ${db}.${coll}`;
  }
  const next = (options?.newName ?? "").trim();
  if (options?.dropTarget) {
    return `DROP TABLE ${db}.${next}\nALTER TABLE ${db}.${coll} RENAME TO ${db}.${next}`;
  }
  return `ALTER TABLE ${db}.${coll} RENAME TO ${db}.${next}`;
}

/** 判断文本是否为非空 JSON 对象。 */
export function hasNonEmptyJsonObject(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0);
  } catch {
    return false;
  }
}

/** 构造批量文档操作风控伪 SQL（与后端 `build_mongo_risk_command` 同口径）。 */
export function buildMongoBulkRiskSql(
  op: "insert" | "update" | "delete",
  database: string,
  collection: string,
  filterJson?: string,
): string {
  const target = `${database.trim()}.${collection.trim()}`;
  if (op === "insert") {
    return `INSERT INTO ${target} (doc) VALUES ('mongo_document')`;
  }
  const hasFilter = filterJson ? hasNonEmptyJsonObject(filterJson) : false;
  if (op === "update") {
    return hasFilter
      ? `UPDATE ${target} SET doc = 'mongo_doc' WHERE _id = 'filter'`
      : `UPDATE ${target} SET doc = 'mongo_doc'`;
  }
  return hasFilter
    ? `DELETE FROM ${target} WHERE _id = 'filter'`
    : `DELETE FROM ${target}`;
}

/** 构造 BSON 恢复风控伪 SQL（dropBefore 时以 DROP TABLE 升格 L2）。 */
export function buildMongoRestoreRiskSql(
  database: string,
  collection: string,
  dropBefore: boolean,
): string {
  const target = `${database.trim()}.${collection.trim()}`;
  const insertSql = `INSERT INTO ${target} (doc) VALUES ('mongo_document')`;
  return dropBefore ? `DROP TABLE ${target}\n${insertSql}` : insertSql;
}

export interface JsonValidation {
  ok: boolean;
  error: string | null;
}

/** 校验批量插入文档 JSON 数组（非空数组，每项为对象）。 */
export function validateBulkDocumentsJson(raw: string): JsonValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "批量文档 JSON 不能为空（需 JSON 数组）" };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "批量文档必须是 JSON 数组（例如 [{\"name\":\"a\"}]）" };
    }
    if (parsed.length === 0) {
      return { ok: false, error: "批量文档数组不能为空" };
    }
    if (parsed.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
      return { ok: false, error: "批量文档数组每一项都必须是 JSON 对象" };
    }
    if (parsed.length > 5000) {
      return { ok: false, error: "单次批量插入最多 5000 条文档，请分批提交" };
    }
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: "批量文档 JSON 格式无效" };
  }
}

/** 校验非空 JSON 对象（批量更新/删除筛选条件、更新文档）。 */
export function validateNonEmptyObjectJson(raw: string, label: string): JsonValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label}不能为空` };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${label}必须是 JSON 对象` };
    }
    if (Object.keys(parsed).length === 0) {
      return { ok: false, error: `${label}不能为空对象（{} 会命中全集合）` };
    }
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: `${label} JSON 格式无效` };
  }
}

/** 校验批量更新文档必须包含 `$` 开头的更新操作符（如 `$set`）。 */
export function validateUpdateOperatorJson(raw: string): JsonValidation {
  const base = validateNonEmptyObjectJson(raw, "更新文档");
  if (!base.ok) return base;
  try {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    if (!Object.keys(parsed).some((key) => key.startsWith("$"))) {
      return {
        ok: false,
        error: "批量更新必须使用更新操作符（如 {\"$set\": {...}}）；不支持批量整文档替换",
      };
    }
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: "更新文档 JSON 格式无效" };
  }
}
