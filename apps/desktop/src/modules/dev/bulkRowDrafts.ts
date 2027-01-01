import { columnHasAutoDefault, isBinarySqlType, isBooleanSqlType } from "../devSqlMutation";
import type { PendingInsertRowSpec } from "../devSqlMutation";
import type { ConnectionKind, DbColumnMeta } from "../../types/oxihelm";

/** 生成批量新增草稿行所需的上下文（纯数据，无 React 依赖）。 */
export interface DraftRowsContext {
  kind: ConnectionKind;
  /** 网格列名顺序（`tab.result.columns` 或表结构字段顺序）。 */
  columns: string[];
  colMetaMap: Map<string, DbColumnMeta>;
  /** 每生成一条草稿行调用一次，返回唯一 tempId。 */
  nextTempId: () => string;
}

function emptyFieldForColumn(
  kind: ConnectionKind,
  meta: DbColumnMeta | undefined,
): PendingInsertRowSpec["fields"][string] {
  const hasDefault = columnHasAutoDefault(kind, meta);
  const isNull = !hasDefault && meta?.nullable === true;
  const initBoolVal = !hasDefault && !isNull && isBooleanSqlType(meta?.dataType) ? "false" : "";
  return { value: initBoolVal, isNull, useDefault: hasDefault };
}

function cellToText(cell: unknown): string {
  if (typeof cell === "object" && cell !== null) {
    try {
      return JSON.stringify(cell);
    } catch {
      return String(cell);
    }
  }
  return String(cell);
}

/**
 * TSV 粘贴矩阵 → 待提交新增草稿行。
 * 每行从 `startColIndex` 起横向对齐到 `columns`；越界列忽略；二进制列保留空草稿（不可文本录入）。
 */
export function buildDraftRowsFromMatrix(
  ctx: DraftRowsContext,
  matrix: string[][],
  startColIndex: number,
): PendingInsertRowSpec[] {
  const drafts: PendingInsertRowSpec[] = [];
  for (const cells of matrix) {
    if (cells.every((cell) => cell === "")) continue;
    const fields: PendingInsertRowSpec["fields"] = {};
    ctx.columns.forEach((col, colIdx) => {
      const meta = ctx.colMetaMap.get(col);
      fields[col] = emptyFieldForColumn(ctx.kind, meta);
      const cellIdx = colIdx - startColIndex;
      if (cellIdx < 0 || cellIdx >= cells.length) return;
      if (isBinarySqlType(meta?.dataType)) return;
      fields[col] = { value: cells[cellIdx], isNull: false, useDefault: false };
    });
    drafts.push({ tempId: ctx.nextTempId(), fields });
  }
  return drafts;
}

/**
 * 克隆既有行 → 待提交新增草稿行（`startColIndex` 固定为 0）。
 * NULL 单元格在可空列上保留为 NULL；其它单元格按文本回填；二进制列保留空草稿。
 */
export function buildDraftRowsFromClone(
  ctx: DraftRowsContext,
  rows: unknown[][],
  startColIndex = 0,
): PendingInsertRowSpec[] {
  const drafts: PendingInsertRowSpec[] = [];
  for (const row of rows) {
    const fields: PendingInsertRowSpec["fields"] = {};
    ctx.columns.forEach((col, colIdx) => {
      const meta = ctx.colMetaMap.get(col);
      fields[col] = emptyFieldForColumn(ctx.kind, meta);
      const srcIdx = startColIndex + colIdx;
      if (srcIdx < 0 || srcIdx >= row.length) return;
      if (isBinarySqlType(meta?.dataType)) return;
      const cell = row[srcIdx];
      if (cell === null || cell === undefined) {
        if (meta?.nullable !== false) {
          fields[col] = { value: "", isNull: true, useDefault: false };
        }
        return;
      }
      fields[col] = { value: cellToText(cell), isNull: false, useDefault: false };
    });
    drafts.push({ tempId: ctx.nextTempId(), fields });
  }
  return drafts;
}
