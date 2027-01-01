import type { ConnectionKind } from "../../types/oxihelm";

/**
 * 可视化表结构设计器公共类型与方言解析。
 *
 * `DDL_DIALECT_BY_KIND` 使用 `satisfies Record<ConnectionKind, DdlDialect | null>` 穷举约束全部连接类型：
 * 新增驱动若未显式声明表设计器支持情况，将在 TypeScript 编译期直接报错，杜绝静默落入 MySQL 分支。
 */
export interface DesignerColumnDraft {
  id: string;
  /** 编辑既有表时的原始列名；新建列为空。 */
  originalName?: string;
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  autoIncrement: boolean;
  defaultValue: string;
  comment: string;
  /** 编辑模式下标记待删除（仍可撤销）。 */
  deleted?: boolean;
}

export interface DesignerIndexDraft {
  id: string;
  originalName?: string;
  name: string;
  columns: string[];
  isUnique: boolean;
  /** 覆盖索引包含列（PostgreSQL / SQL Server INCLUDE；其余引擎配置会被阻断）。 */
  includeColumns?: string[];
  /** 部分/过滤索引 WHERE 谓词（PostgreSQL / SQLite / SQL Server；其余引擎配置会被阻断）。 */
  filter?: string;
  deleted?: boolean;
}

export type DesignerPartitionStrategy = "hash" | "key" | "range" | "list";

/** 新建表分区配置草稿（仅 CREATE TABLE 生效；已有表分区变更请使用 SQL 编辑器）。 */
export interface DesignerPartitionDraft {
  enabled: boolean;
  strategy: DesignerPartitionStrategy;
  column: string;
  /** HASH / KEY 分区数量（1–64）。 */
  count: number;
  /** RANGE / LIST 分区定义（每行一个 `p0 VALUES LESS THAN (100)` / `p0 VALUES IN (1,2)`）。 */
  definitions: string;
}

export interface DesignerForeignKeyDraft {
  id: string;
  /** 编辑既有表时的原始约束名；新建约束为空。 */
  originalName?: string;
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string;
  onUpdate: string;
  deleted?: boolean;
}

export interface DdlBuildOutput {
  statements: string[];
  warnings: string[];
}

/** 表设计器显式支持的 7 种 SQL 方言。 */
export const DDL_DIALECTS = [
  "mysql",
  "mariadb",
  "postgres",
  "sqlite",
  "clickhouse",
  "sqlserver",
  "oracle",
] as const;
export type DdlDialect = (typeof DDL_DIALECTS)[number];

/** 连接类型 → 表设计器方言（`null` 表示不支持，必须显式阻断而非回退 MySQL）。 */
export const DDL_DIALECT_BY_KIND = {
  mysql: "mysql",
  mariadb: "mariadb",
  postgres: "postgres",
  sqlite: "sqlite",
  clickhouse: "clickhouse",
  sqlserver: "sqlserver",
  oracle: "oracle",
  redis: null,
  mongodb: null,
  ssh: null,
  ssh_tunnel: null,
  rdp: null,
  telnet: null,
  serial: null,
  http_env: null,
} as const satisfies Record<ConnectionKind, DdlDialect | null>;

/** 解析连接类型对应的表设计器方言；不支持时返回 null。 */
export function resolveDdlDialect(kind: ConnectionKind): DdlDialect | null {
  return DDL_DIALECT_BY_KIND[kind] ?? null;
}

/** 阻断级警告前缀：出现该前缀时设计器禁止提交保存（而非静默跳过不支持项）。 */
export const BLOCKING_WARNING_PREFIX = "【阻断】";

/** 构造阻断级警告文案。 */
export function blockingWarning(message: string): string {
  return `${BLOCKING_WARNING_PREFIX}${message}`;
}
