/** SQL 错误在编辑器文本中的定位结果（`line`/`column` 为 1 起始，`from`/`to` 为文档 0 起始偏移）。 */
export interface SqlErrorLocation {
  from: number;
  to: number;
  line: number;
  column: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 将文档偏移换算为 1 起始的行列。 */
export function offsetToLineColumn(sql: string, offset: number): { line: number; column: number } {
  const safe = clamp(offset, 0, sql.length);
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < safe; i += 1) {
    if (sql[i] === "\n") {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: safe - lineStart + 1 };
}

/** 将 1 起始的行列换算为文档偏移（越界时夹紧到合法范围）。 */
function lineColumnToOffset(sql: string, line: number, column: number): number {
  const lines = sql.split("\n");
  const safeLine = clamp(line, 1, lines.length);
  let lineStart = 0;
  for (let i = 0; i < safeLine - 1; i += 1) {
    lineStart += lines[i].length + 1;
  }
  const lineLength = lines[safeLine - 1]?.length ?? 0;
  return clamp(lineStart + clamp(column, 1, lineLength + 1) - 1, 0, Math.max(0, sql.length));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 在 SQL 文本中按标识符边界查找记号（`near "x"` 类错误定位用），避免命中另一标识符的子串。 */
function findTokenOffset(sql: string, token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const pattern = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(trimmed)}(?![A-Za-z0-9_$])`);
  const match = pattern.exec(sql);
  return match ? match.index : null;
}

/**
 * 从常见数据库驱动的错误文本中解析出错位置，用于编辑器高亮。
 *
 * 支持：
 * - sqlparser 风格 `Line: N, Column: N`；
 * - PostgreSQL `at character N` / 本地化 `位置: N`；
 * - MySQL `at line N`（可带 `, column N`）；
 * - ClickHouse `failed at position N`；
 * - SQLite / SQL Server / 旧版 PostgreSQL `near "token"` / `near 'token'`。
 *
 * 所有驱动位置按 1 起始解释后转换为文档偏移；无法解析时返回 `null`，由调用方决定是否高亮。
 */
export function locateSqlErrorOffset(sql: string, message: string | null | undefined): SqlErrorLocation | null {
  if (!sql || !message) return null;
  const maxOffset = Math.max(0, sql.length - 1);

  const finish = (from: number, length: number): SqlErrorLocation => {
    const safeFrom = clamp(from, 0, maxOffset);
    const safeTo = clamp(safeFrom + Math.max(1, length), safeFrom + 1, sql.length);
    const pos = offsetToLineColumn(sql, safeFrom);
    return { from: safeFrom, to: safeTo, line: pos.line, column: pos.column };
  };

  const lineColumn = /\bLine:\s*(\d+),\s*Column:\s*(\d+)/i.exec(message);
  if (lineColumn) {
    const from = lineColumnToOffset(sql, Number(lineColumn[1]), Number(lineColumn[2]));
    return finish(from, 1);
  }

  const clickhousePosition = /failed at position\s+(\d+)/i.exec(message);
  if (clickhousePosition) {
    return finish(Number(clickhousePosition[1]) - 1, 1);
  }

  const pgCharacter = /\bat character\s+(\d+)/i.exec(message);
  if (pgCharacter) {
    return finish(Number(pgCharacter[1]) - 1, 1);
  }

  const localizedPosition = /(?:位置|Position)\s*[:：]\s*(\d+)/i.exec(message);
  if (localizedPosition) {
    return finish(Number(localizedPosition[1]) - 1, 1);
  }

  const mysqlLine = /\bat line\s+(\d+)(?:\s*,\s*column\s+(\d+))?/i.exec(message);
  if (mysqlLine) {
    const line = Number(mysqlLine[1]);
    const column = mysqlLine[2] ? Number(mysqlLine[2]) : 1;
    const from = lineColumnToOffset(sql, line, column);
    return finish(from, 1);
  }

  const nearToken = /\bnear\s+["'`]([^"'`]+)["'`]/i.exec(message);
  if (nearToken) {
    const offset = findTokenOffset(sql, nearToken[1]);
    if (offset === null) return null;
    return finish(offset, nearToken[1].trim().length);
  }

  return null;
}
