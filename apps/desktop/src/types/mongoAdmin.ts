/** MongoDB 只读聚合管道输入。 */
export interface MongoAggregateInput {
  connectionId: string;
  database: string;
  collection: string;
  pipelineJson: string;
  limit?: number | null;
}

/** MongoDB 创建索引输入（经 L1/L2 风控）。 */
export interface MongoCreateIndexInput {
  connectionId: string;
  database: string;
  collection: string;
  keysJson: string;
  unique: boolean;
  indexName?: string | null;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** MongoDB 删除索引输入（经 L2 风控）。 */
export interface MongoDropIndexInput {
  connectionId: string;
  database: string;
  collection: string;
  indexName: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** MongoDB 集合管理 / 批量 CRUD / BSON 恢复统一结果摘要。 */
export interface MongoBulkMutationResult {
  insertedCount: number;
  matchedCount: number;
  modifiedCount: number;
  deletedCount: number;
  elapsedMs: number;
  message: string;
}

export interface MongoCreateCollectionInput {
  connectionId: string;
  database: string;
  collection: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoDropCollectionInput {
  connectionId: string;
  database: string;
  collection: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoRenameCollectionInput {
  connectionId: string;
  database: string;
  collection: string;
  newName: string;
  dropTarget: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoBulkInsertInput {
  connectionId: string;
  database: string;
  collection: string;
  documentsJson: string;
  ordered: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoBulkUpdateInput {
  connectionId: string;
  database: string;
  collection: string;
  filterJson: string;
  updateJson: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoBulkDeleteInput {
  connectionId: string;
  database: string;
  collection: string;
  filterJson: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoRestoreBsonInput {
  connectionId: string;
  database: string;
  collection: string;
  filePath: string;
  dropBefore: boolean;
  batchSize?: number | null;
  confirmed: boolean;
  confirmPhrase?: string | null;
}
