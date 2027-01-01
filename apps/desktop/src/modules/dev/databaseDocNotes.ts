/**
 * 数据库文档用户备注本地持久化（按连接 + 库维度存于 localStorage）。
 * 备注按对象名（表 / 视图 / 例程 / 触发器 / 序列 / 事件）索引，随文档导出参与 Markdown / HTML / DBML 输出。
 */

export type DatabaseDocNotes = Record<string, string>;

const STORAGE_PREFIX = "oxihelm.databaseDocNotes.v1::";

/** 生成连接 + 库维度的备注存储键。 */
export function databaseDocNotesKey(connectionId: string, database: string): string {
  return `${STORAGE_PREFIX}${connectionId}::${database}`;
}

/** 读取指定连接与库的备注（损坏或受限存储环境安全降级为空对象）。 */
export function loadDatabaseDocNotes(connectionId: string, database: string): DatabaseDocNotes {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(databaseDocNotesKey(connectionId, database));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: DatabaseDocNotes = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) {
        result[key] = value.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 保存单个对象备注（`noteKey` 为分类复合键，空字符串表示删除备注），返回更新后的完整备注表。 */
export function saveDatabaseDocNote(
  connectionId: string,
  database: string,
  objectName: string,
  note: string,
): DatabaseDocNotes {
  const notes = loadDatabaseDocNotes(connectionId, database);
  const trimmed = note.trim();
  if (trimmed) {
    notes[objectName] = trimmed;
  } else {
    delete notes[objectName];
  }
  try {
    if (typeof localStorage !== "undefined") {
      const key = databaseDocNotesKey(connectionId, database);
      if (Object.keys(notes).length === 0) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(notes));
      }
    }
  } catch {
    // 受限存储环境仅保留当前会话内存态
  }
  return notes;
}
