/**
 * 数据文件导入相关类型（从 `oxihelm.ts` 抽取以控制主类型文件体量；对外仍由 `types/oxihelm` 重导出）。
 */

export type DbDataFileFormat = "csv" | "json" | "ndjson" | "xlsx" | "xls" | "ods";

export type DbDataImportConflictMode = "abort" | "skip" | "replace";
export interface DbDataPreviewInput {
  filePath: string;
  format?: DbDataFileFormat | null;
  delimiter?: string | null;
  hasHeader?: boolean | null;
  maxRows?: number | null;
  /** Excel 工作簿目标工作表名；为空时预览首个工作表（CSV/JSON 忽略）。 */
  sheet?: string | null;
}

export interface DbDataPreviewColumn {
  name: string;
  inferredType: "integer" | "float" | "boolean" | "json" | "text" | "null" | string;
  sampleValues: string[];
}

export interface DbDataPreviewResult {
  filePath: string;
  format: DbDataFileFormat;
  delimiter: string;
  hasHeader: boolean;
  fileSizeBytes: number;
  encoding: string;
  columns: DbDataPreviewColumn[];
  rows: unknown[][];
  estimatedTotalRows?: number | null;
  /** Excel 工作簿内全部工作表名称（非 Excel 格式为空数组）。 */
  sheets?: string[];
  /** 当前预览读取的工作表名称。 */
  selectedSheet?: string | null;
}

export interface DbColumnMapping {
  sourceColumn: string;
  targetColumn: string;
  emptyAsNull: boolean;
}

export interface DbImportDataInput {
  connectionId: string;
  database?: string | null;
  table: string;
  filePath: string;
  format?: DbDataFileFormat | null;
  delimiter?: string | null;
  hasHeader?: boolean | null;
  /** Excel 工作簿目标工作表名；为空时读取首个工作表。 */
  sheet?: string | null;
  mappings: DbColumnMapping[];
  batchSize?: number | null;
  conflictMode: DbDataImportConflictMode;
  continueOnError: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbImportDataResult {
  importedRows: number;
  skippedRows: number;
  failedRows: number;
  batchesExecuted: number;
  elapsedMs: number;
  errors: string[];
  message: string;
}
