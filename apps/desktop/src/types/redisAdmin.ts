import type { RedisKeyEntry } from "./oxihelm";

/** Redis 游标分页扫描结果（`nextCursor === "0"` 表示已遍历完毕；游标以十进制字符串传输避免 u64 精度丢失）。 */
export interface RedisScanPage {
  entries: RedisKeyEntry[];
  nextCursor: string;
}

/** Redis 批量删除键输入参数。 */
export interface RedisBatchDeleteInput {
  connectionId: string;
  db?: number | null;
  keys: string[];
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** Redis 直接修改键 TTL 输入参数（正数=EXPIRE 秒数；-1/null=PERSIST 永久）。 */
export interface RedisSetTtlInput {
  connectionId: string;
  db?: number | null;
  key: string;
  expireSecs?: number | null;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** Redis 跨库 / 跨实例键迁移输入。 */
export interface RedisTransferInput {
  sourceConnectionId: string;
  sourceDb?: number | null;
  pattern: string;
  targetConnectionId: string;
  targetDb?: number | null;
  replace: boolean;
  deleteSource: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** Redis 键备份到本地文件输入。 */
export interface RedisBackupInput {
  connectionId: string;
  db?: number | null;
  pattern: string;
  outputPath: string;
}

/** Redis 从本地备份文件还原输入。 */
export interface RedisRestoreInput {
  connectionId: string;
  db?: number | null;
  filePath: string;
  replace: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

/** Redis 备份 / 还原 / 跨库迁移统一结果摘要。 */
export interface RedisDataIoResult {
  processedKeys: number;
  skippedKeys: number;
  elapsedMs: number;
  outputPath?: string | null;
  message: string;
}

/** 慢日志条目（与后端 `parse_slowlog_entries` JSON 形状一致）。 */
export interface RedisSlowlogEntry {
  id: number;
  timestamp: number;
  durationMicros: number;
  command: string[];
  clientAddr: string;
  clientName: string;
}
