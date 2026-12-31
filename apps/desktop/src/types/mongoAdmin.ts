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
