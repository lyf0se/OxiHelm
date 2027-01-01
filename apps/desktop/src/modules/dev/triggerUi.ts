import type { ConnectionKind } from "../../types/oxihelm";
import { quoteColumnIdent, quoteTableIdent } from "../devSqlMutation";

/** 当前连接类型是否支持在表设计器触发器页签直接删除触发器。 */
export function supportsTriggerDrop(kind: ConnectionKind): boolean {
  return (
    kind === "postgres" ||
    kind === "mysql" ||
    kind === "mariadb" ||
    kind === "sqlite" ||
    kind === "sqlserver" ||
    kind === "oracle"
  );
}

/** 构造方言安全的 DROP TRIGGER 语句；不支持的引擎返回 null。 */
export function buildDropTriggerSql(
  kind: ConnectionKind,
  database: string,
  table: string,
  triggerName: string,
): string | null {
  if (!supportsTriggerDrop(kind)) return null;
  const name = triggerName.trim();
  if (!name) return null;
  const qName = quoteColumnIdent(kind, name);
  if (kind === "postgres") {
    return `DROP TRIGGER ${qName} ON ${quoteTableIdent(kind, database, table.trim())};`;
  }
  return `DROP TRIGGER ${qName};`;
}

/** 当前方言是否支持在新建表时配置分区（与后端 ddlBuilderPartition 支持矩阵一致）。 */
export function partitionStrategiesFor(kind: ConnectionKind): Array<"hash" | "key" | "range" | "list"> {
  if (kind === "mysql" || kind === "mariadb") return ["hash", "key", "range", "list"];
  if (kind === "postgres") return ["hash", "range", "list"];
  if (kind === "oracle") return ["hash", "range", "list"];
  return [];
}
