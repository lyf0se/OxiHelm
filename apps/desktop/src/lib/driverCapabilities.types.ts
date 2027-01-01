import type { ConnectionKind } from "../types/oxihelm";

/** 单个连接类型的能力声明（字段与 Rust `DriverCapability` / JSON 清单一一对应）。 */
export interface DriverCapability {
  kind: ConnectionKind;
  label: string;
  category: string;
  /** 支持 SQL 执行通道（db_execute_query / oxh sql / oxihelm_db_query）。 */
  sql: boolean;
  /** 支持 Schema 对象树。 */
  schemaTree: boolean;
  /** 支持例程/触发器/序列/事件对象元数据。 */
  objects: boolean;
  /** 支持 EXPLAIN 执行计划分析。 */
  explain: boolean;
  /** 支持活跃会话列表。 */
  sessions: boolean;
  /** 支持终止会话 / 中止查询。 */
  killSession: boolean;
  /** 支持手动事务（begin / 多结果事务会话）。 */
  transactions: boolean;
  /** 支持原生多结果集。 */
  multiResult: boolean;
  /** 表设计器具备专属方言分支（建表与改列 DDL）。 */
  tableDesignerAlter: boolean;
  /** 支持 SQL 转储 / 导入（定时备份与整库恢复）。 */
  backup: boolean;
  /** 支持按表恢复 SQL 备份。 */
  tableRestore: boolean;
  /** 支持 CSV / JSON / Excel 文件导入。 */
  dataImport: boolean;
  /** 支持连接级 SSL/TLS 模式。 */
  sslMode: boolean;
  /** 读取自定义根 CA PEM。 */
  sslCaPem: boolean;
  /** 读取 mTLS 客户端证书与 PKCS#8 私钥。 */
  sslClientCertPem: boolean;
  /** 支持通过 SSH 跳板机隧道连接。 */
  sshTunnel: boolean;
}
