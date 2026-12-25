/** 单条 SQL 查询执行历史记录。 */
export interface SqlHistoryEntry {
  id: string;
  connectionId: string;
  database: string;
  sql: string;
  elapsedMs: number;
  rowCount: number;
  affectedRows: number;
  ok: boolean;
  errorMsg?: string;
  executedAt: number;
}

const STORAGE_KEY = "oxihelm.sqlHistory.v1";
const MAX_PER_CONN = 100;
const MAX_TOTAL = 400;

function readAll(): SqlHistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SqlHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

function writeAll(entries: SqlHistoryEntry[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_TOTAL)));
  } catch {
    // 忽略受限存储环境
  }
}

/** 读取指定连接的 SQL 执行历史（按时间倒序）。 */
export function loadSqlHistory(connectionId: string): SqlHistoryEntry[] {
  return readAll().filter((item) => item.connectionId === connectionId);
}

/** 记录一条新执行的 SQL（自动去重连续相同语句并裁剪单连接上限 100 条）。 */
export function appendSqlHistory(
  input: Omit<SqlHistoryEntry, "id" | "executedAt"> & { executedAt?: number },
): SqlHistoryEntry[] {
  const cleanSql = input.sql.trim();
  if (!cleanSql) return loadSqlHistory(input.connectionId);

  const now = input.executedAt ?? Date.now();
  const entry: SqlHistoryEntry = {
    ...input,
    sql: cleanSql,
    id: `sh-${now}-${Math.random().toString(36).slice(2, 7)}`,
    executedAt: now,
  };

  const all = readAll();
  const others = all.filter((x) => x.connectionId !== input.connectionId);
  const forConn = all.filter((x) => x.connectionId === input.connectionId);

  // 合并连续执行的相同库 + 相同 SQL，更新最新耗时与结果
  const deduped =
    forConn.length > 0 &&
    forConn[0].sql === entry.sql &&
    forConn[0].database === entry.database
      ? [entry, ...forConn.slice(1)]
      : [entry, ...forConn];

  const trimmedConn = deduped.slice(0, MAX_PER_CONN);
  writeAll([...trimmedConn, ...others]);
  return trimmedConn;
}

/** 删除单条历史记录。 */
export function deleteSqlHistoryItem(connectionId: string, id: string): SqlHistoryEntry[] {
  const next = readAll().filter((x) => x.id !== id);
  writeAll(next);
  return next.filter((x) => x.connectionId === connectionId);
}

/** 清空指定连接的全部查询历史。 */
export function clearSqlHistory(connectionId: string): SqlHistoryEntry[] {
  const next = readAll().filter((x) => x.connectionId !== connectionId);
  writeAll(next);
  return [];
}
