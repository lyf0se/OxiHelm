/** SQL 收藏片段（本地持久化，支持按标题/标签/内容检索）。 */
export interface SqlSnippet {
  id: string;
  title: string;
  sql: string;
  tags: string[];
  updatedAt: number;
}

const STORAGE_KEY = "oxihelm.sqlSnippets.v1";
const MAX_SNIPPETS = 200;

function readAll(): SqlSnippet[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SqlSnippet[]) : [];
  } catch {
    return [];
  }
}

function writeAll(items: SqlSnippet[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_SNIPPETS)));
  } catch {
    // 忽略受限存储环境
  }
}

/** 读取全部 SQL 收藏片段（按最近更新时间倒序）。 */
export function loadSqlSnippets(): SqlSnippet[] {
  return readAll().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 新增或更新一条 SQL 收藏片段。 */
export function saveSqlSnippet(input: {
  id?: string;
  title: string;
  sql: string;
  tags?: string[];
}): SqlSnippet[] {
  const title = input.title.trim();
  const sql = input.sql.trim();
  if (!title || !sql) return loadSqlSnippets();

  const tags = (input.tags ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
  const now = Date.now();
  const list = readAll();

  if (input.id) {
    const next = list.map((item) =>
      item.id === input.id ? { ...item, title, sql, tags, updatedAt: now } : item,
    );
    writeAll(next);
    return next.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const created: SqlSnippet = {
    id: `snip-${now}-${Math.random().toString(36).slice(2, 7)}`,
    title,
    sql,
    tags,
    updatedAt: now,
  };
  const next = [created, ...list].slice(0, MAX_SNIPPETS);
  writeAll(next);
  return next;
}

/** 删除指定 SQL 收藏片段。 */
export function deleteSqlSnippet(id: string): SqlSnippet[] {
  const next = readAll().filter((item) => item.id !== id);
  writeAll(next);
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}
