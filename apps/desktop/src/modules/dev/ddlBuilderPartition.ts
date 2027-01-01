import { blockingWarning } from "./ddlBuilderTypes";
import type { DdlDialect, DesignerPartitionDraft } from "./ddlBuilderTypes";
import { ddlColumnIdent, ddlTableIdent } from "./ddlBuilderDialects";

export interface PartitionClauseResult {
  /** 追加到 CREATE TABLE 语句尾部（分号之前）的分区子句；空串表示未启用。 */
  clause: string;
  /** 额外语句（PostgreSQL HASH 自动派生的子分区表）。 */
  extraStatements: string[];
}

const DIALECT_LABEL: Record<DdlDialect, string> = {
  mysql: "MySQL",
  mariadb: "MariaDB",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
  clickhouse: "ClickHouse",
  sqlserver: "SQL Server",
  oracle: "Oracle",
};

const SUPPORTED: Record<DdlDialect, DesignerPartitionStrategySet> = {
  mysql: { hash: true, key: true, range: true, list: true },
  mariadb: { hash: true, key: true, range: true, list: true },
  oracle: { hash: true, key: false, range: true, list: true },
  postgres: { hash: true, key: false, range: true, list: true },
  sqlite: { hash: false, key: false, range: false, list: false },
  clickhouse: { hash: false, key: false, range: false, list: false },
  sqlserver: { hash: false, key: false, range: false, list: false },
};

interface DesignerPartitionStrategySet {
  hash: boolean;
  key: boolean;
  range: boolean;
  list: boolean;
}

/** 构造 CREATE TABLE 分区子句（不支持的引擎/策略返回【阻断】级警告并拒绝生成）。 */
export function buildPartitionTableClause(
  dialect: DdlDialect,
  database: string,
  tableName: string,
  activeColumnNames: string[],
  partition: DesignerPartitionDraft | null,
  warnings: string[],
): PartitionClauseResult {
  if (!partition?.enabled) {
    return { clause: "", extraStatements: [] };
  }
  const label = DIALECT_LABEL[dialect];
  const supported = SUPPORTED[dialect];
  if (dialect === "clickhouse") {
    warnings.push(
      blockingWarning(
        `${label} 使用 ORDER BY 排序键与表引擎表达分区语义，不支持在表设计器中配置 PARTITION BY。`,
      ),
    );
    return { clause: "", extraStatements: [] };
  }
  if (!supported[partition.strategy]) {
    warnings.push(
      blockingWarning(
        `${label} 不支持 ${partition.strategy.toUpperCase()} 分区策略；可选：${
          Object.entries(supported)
            .filter(([, ok]) => ok)
            .map(([name]) => name.toUpperCase())
            .join(" / ") || "（无）"
        }。`,
      ),
    );
    return { clause: "", extraStatements: [] };
  }
  const column = partition.column.trim();
  if (!column || !activeColumnNames.includes(column)) {
    warnings.push(blockingWarning(`分区列「${column || "未选择"}」不在当前表的有效字段中。`));
    return { clause: "", extraStatements: [] };
  }
  const qCol = ddlColumnIdent(dialect, column);
  const qTable = ddlTableIdent(dialect, database, tableName);
  if (partition.strategy === "hash" || partition.strategy === "key") {
    const count = Math.floor(Number(partition.count));
    if (!Number.isFinite(count) || count < 1 || count > 64) {
      warnings.push(blockingWarning("HASH / KEY 分区数量必须为 1–64 的整数。"));
      return { clause: "", extraStatements: [] };
    }
    if (dialect === "postgres") {
      const extraStatements: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const childQTable = ddlTableIdent(dialect, database, `${tableName.trim()}_p${i}`);
        extraStatements.push(
          `CREATE TABLE ${childQTable} PARTITION OF ${qTable} FOR VALUES WITH (MODULUS ${count}, REMAINDER ${i});`,
        );
      }
      return { clause: ` PARTITION BY HASH (${qCol})`, extraStatements };
    }
    const keyword = partition.strategy === "key" ? "KEY" : "HASH";
    return { clause: ` PARTITION BY ${keyword} (${qCol}) PARTITIONS ${count}`, extraStatements: [] };
  }
  if (dialect === "postgres") {
    // PostgreSQL RANGE / LIST 分区父表不内联分区定义（子分区由独立 CREATE TABLE ... PARTITION OF 语句创建）
    const clause = ` PARTITION BY ${partition.strategy.toUpperCase()} (${qCol})`;
    warnings.push(
      `PostgreSQL ${partition.strategy.toUpperCase()} 分区已创建父表；请按需手动创建子分区（CREATE TABLE ... PARTITION OF ... FOR VALUES ...）。`,
    );
    return { clause, extraStatements: [] };
  }
  const defs = partition.definitions
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/,$/, ""))
    .filter(Boolean);
  if (defs.length === 0) {
    warnings.push(
      blockingWarning(
        `${partition.strategy.toUpperCase()} 分区需在「分区定义」中逐行填写分区子句（如 p0 VALUES LESS THAN (100)）。`,
      ),
    );
    return { clause: "", extraStatements: [] };
  }
  const clause =
    ` PARTITION BY ${partition.strategy.toUpperCase()} (${qCol}) (` +
    defs.map((line) => `PARTITION ${line}`).join(", ") +
    ")";
  return { clause, extraStatements: [] };
}
