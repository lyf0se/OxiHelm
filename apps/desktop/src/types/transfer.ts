/**
 * 跨库数据传输（Rust `transfer_runner`）相关类型，字段与后端 serde camelCase 一一对应。
 */

export type TransferWriteMode = "append" | "replace" | "upsert";

/** 数据传输请求（与 Rust `TransferInput` 对应）。 */
export interface TransferDataInput {
  sourceConnectionId: string;
  sourceDatabase?: string | null;
  sourceTables: string[];
  targetConnectionId: string;
  targetDatabase?: string | null;
  /** 与 `sourceTables` 等长映射；留空表示同名传输。 */
  targetTables?: string[];
  mode: TransferWriteMode;
  autoCreate: boolean;
  batchSize?: number | null;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface TransferTableResult {
  sourceTable: string;
  targetTable: string;
  rowsCopied: number;
  batches: number;
  created: boolean;
}

export interface TransferDataResult {
  tables: TransferTableResult[];
  totalRows: number;
  totalBatches: number;
  elapsedMs: number;
  message: string;
}

export interface TransferProgressEvent {
  taskId: string;
  phase: "planning" | "create_table" | "truncate" | "copy" | "table_done" | "done" | "cancelled" | string;
  table?: string | null;
  tableIndex: number;
  tableTotal: number;
  rowsCopied: number;
  percent: number;
  message: string;
}
