export interface DbResultSetItem {
  columns: string[];
  rows: unknown[][];
  affectedRows: number;
}

export interface DbMultiQueryInput {
  connectionId: string;
  database?: string | null;
  sql: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbMultiQueryResult {
  results: DbResultSetItem[];
  elapsedMs: number;
  message: string;
}

export interface DbTxSessionInfo {
  txId: string;
  connectionId: string;
  database?: string | null;
}

export interface DbTxExecuteInput {
  txId: string;
  /** 事务会话所属连接 ID（必须透传当前连接，服务端校验绑定关系）。 */
  connectionId: string;
  sql: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbTxActionResult {
  txId: string;
  action: string;
  message: string;
}
