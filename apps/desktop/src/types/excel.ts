export interface DbExportExcelInput {
  connectionId: string;
  database?: string | null;
  sql?: string | null;
  table?: string | null;
  filePath: string;
  maxRows?: number | null;
}

export interface DbExportExcelResult {
  filePath: string;
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
  message: string;
}
