import { quoteTableIdent } from "../devSqlMutation";
import type { ConnectionKind, DbObjectNode } from "../../types/oxihelm";

/** 对象树菜单生成的 SQL 模板（仅填入编辑器，不直接执行）。 */

export function buildUpdateTemplate(kind: ConnectionKind, database: string, tableName: string): string {
  return `UPDATE ${quoteTableIdent(kind, database, tableName)}\nSET col1 = 'val1'\nWHERE 1 = 0; -- 请替换为实际条件`;
}

export function buildDeleteTemplate(kind: ConnectionKind, database: string, tableName: string): string {
  return `DELETE FROM ${quoteTableIdent(kind, database, tableName)}\nWHERE 1 = 0; -- 请替换为实际条件`;
}

/** 从触发器定义文本提取 `ON [schema.]table` 的表引用（驱动未返回 parentTable 时的兜底）。 */
function extractTriggerParentFromDefinition(definition?: string | null): string | null {
  if (!definition) return null;
  const ident = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)';
  const re = new RegExp(`\\bON\\s+((?:${ident}\\s*\\.\\s*)*${ident})`, "i");
  const match = re.exec(definition);
  return match ? match[1].trim() : null;
}

/** 按对象类型与引擎生成调用/管理模板。 */
export function buildObjectTemplate(
  kind: ConnectionKind,
  database: string,
  obj: Pick<DbObjectNode, "name" | "objectType" | "parentTable" | "definition">,
): string {
  const name = obj.name;
  const qualified =
    kind === "mysql" || kind === "mariadb" || kind === "clickhouse" || kind === "sqlserver"
      ? quoteTableIdent(kind, database, name)
      : name;
  switch (obj.objectType.toUpperCase()) {
    case "FUNCTION":
      return `SELECT ${name}();`;
    case "PROCEDURE":
      return `CALL ${name}();`;
    case "SEQUENCE":
      if (kind === "oracle") return `SELECT ${name}.NEXTVAL FROM dual;`;
      if (kind === "sqlserver") return `SELECT NEXT VALUE FOR ${qualified};`;
      if (kind === "postgres") return `SELECT nextval('${name}');`;
      return `SELECT NEXTVAL(${name});`;
    case "TRIGGER": {
      if (kind === "postgres") {
        // PostgreSQL 的 DROP TRIGGER 必须带 ON 表：优先使用驱动返回的 schema.table，其次从定义解析
        const parent =
          (obj.parentTable ?? "").trim() || extractTriggerParentFromDefinition(obj.definition);
        const triggerRef = quoteTableIdent(kind, database, name);
        if (parent) {
          const tableRef = quoteTableIdent(kind, database, parent);
          return `DROP TRIGGER ${triggerRef} ON ${tableRef};`;
        }
        return `DROP TRIGGER ${triggerRef};`;
      }
      return `DROP TRIGGER ${qualified};`;
    }
    case "EVENT":
      return `ALTER EVENT ${qualified} DISABLE;`;
    default:
      return `SELECT ${name};`;
  }
}

export function buildQualifiedObjectName(database: string, name: string): string {
  return `${database}.${name}`;
}
