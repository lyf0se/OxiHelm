import type { DbObjectNode, DbTableStructure } from "./oxihelm";

/** 数据库文档结构化数据输入（与 Rust `DbDatabaseDocsInput` 对应）。 */
export interface DbDatabaseDocsInput {
  connectionId: string;
  database?: string | null;
  /** 默认 true；false 时仅返回表/视图结构。 */
  includeObjects?: boolean;
}

/** 单个对象结构读取失败明细。 */
export interface DbDocsLoadFailure {
  name: string;
  error: string;
}

/** 数据库文档结构化数据结果（表/视图结构 + 对象元数据 + 失败项）。 */
export interface DbDatabaseDocsResult {
  database: string;
  tables: DbTableStructure[];
  objects: DbObjectNode[];
  /** 视图名称清单（来自对象树 table_type 判定，即使视图缺少 DDL 也能准确区分）。 */
  views?: string[];
  failed: DbDocsLoadFailure[];
}
