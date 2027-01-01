import type { DbColumnMeta } from "./oxihelm";

/** 字段血缘置信度（由高到低：确定外键 > 视图 AST > 历史推测 > 同名推测）。 */
export type DbLineageConfidence = "foreignKey" | "viewAst" | "historyHint" | "sameName";

/** 字段血缘证据来源。 */
export type DbLineageEvidenceSource =
  | "foreignKeys"
  | "ddl"
  | "viewAst"
  | "historyHint"
  | "sameName";

/** 字段血缘分析输入（与 Rust `DbFieldLineageInput` 对应）。 */
export interface DbFieldLineageInput {
  connectionId: string;
  database?: string | null;
  historySql?: string[];
}

/** 字段血缘图节点：表或视图及其字段清单。 */
export interface DbFieldLineageNode {
  table: string;
  database: string;
  kind: "table" | "view" | string;
  columns: DbColumnMeta[];
}

/** 字段级血缘关系：source（引用方 / 视图列 / 谓词左列） → target（被引用方列）。 */
export interface DbFieldLineageRelation {
  id: string;
  sourceTable: string;
  sourceColumn: string;
  sourceDataType: string;
  targetTable: string;
  targetColumn: string;
  targetDataType: string;
  confidence: DbLineageConfidence;
  evidenceSource: DbLineageEvidenceSource;
  constraintName?: string | null;
  onDelete?: string | null;
  onUpdate?: string | null;
  evidence: string;
}

/** 字段血缘分析结果（与 Rust `DbFieldLineageResult` 对应）。 */
export interface DbFieldLineageResult {
  nodes: DbFieldLineageNode[];
  relations: DbFieldLineageRelation[];
  viewCount: number;
  viewAstParsed: number;
  historyQueriesParsed: number;
  warnings: string[];
}
