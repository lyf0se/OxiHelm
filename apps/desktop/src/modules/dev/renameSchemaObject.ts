import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";
import type { ConnectionKind } from "../../types/oxihelm";

export interface RenameObjectSqlOptions {
  kind: ConnectionKind;
  database: string;
  tableName: string;
  newName: string;
  isView: boolean;
}

/** 按方言安全引用单个对象名（MySQL 反引号、PG/SQLite 双引号、SQL Server 方括号）。 */
export function quoteObjectName(kind: ConnectionKind, name: string): string {
  return quoteColumnIdent(kind, name);
}

/** 校验重命名目标名称；返回中文错误提示或 null。 */
export function validateRenameTarget(rawNewName: string, oldName: string): string | null {
  const next = rawNewName.trim();
  if (!next) return "请输入新名称";
  if (next === oldName) return "新名称不能与原名称相同";
  if (/[;\0.]/.test(next)) return "新名称不能包含点号、分号或空字符";
  return null;
}

/**
 * 生成表/视图重命名的多方言安全 DDL。
 * 仅构造 SQL，不直接执行；调用方必须经 oxihelm-core 风险评估与确认弹窗后执行。
 */
export function buildRenameObjectSql(options: RenameObjectSqlOptions): string {
  const { kind, database, tableName, newName, isView } = options;
  const oldName = tableName.trim();
  const nextName = newName.trim();
  const validationError = validateRenameTarget(nextName, oldName);
  if (validationError) throw new Error(validationError);

  const qNew = quoteObjectName(kind, nextName);

  if (kind === "mysql" || kind === "mariadb") {
    // MySQL / MariaDB 使用 RENAME TABLE 重命名表与视图（无 RENAME VIEW 语法）。
    return `RENAME TABLE ${quoteTableIdent(kind, database, oldName)} TO ${quoteTableIdent(kind, database, nextName)};`;
  }
  if (kind === "sqlserver") {
    const escapedOld = oldName.replace(/'/g, "''");
    const escapedNew = nextName.replace(/'/g, "''");
    return `EXEC sp_rename N'${escapedOld}', N'${escapedNew}', 'OBJECT';`;
  }
  if (kind === "postgres" || kind === "sqlite") {
    const qOld = quoteTableIdent(kind, "", oldName);
    if (isView) {
      if (kind === "sqlite") {
        throw new Error("SQLite 不支持直接重命名视图，请重建视图");
      }
      return `ALTER VIEW ${qOld} RENAME TO ${qNew};`;
    }
    return `ALTER TABLE ${qOld} RENAME TO ${qNew};`;
  }
  throw new Error(`当前数据库方言（${kind}）暂不支持重命名表/视图`);
}
