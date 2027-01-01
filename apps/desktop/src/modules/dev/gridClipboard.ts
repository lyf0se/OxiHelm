/**
 * 数据网格剪贴板纯函数：TSV 矩阵解析、批量粘贴判定与选中行映射。
 */

/**
 * 解析 TSV/CSV 风格的剪贴板文本为二维矩阵：
 * - 支持 `\r\n` / `\n` / `\r` 换行；
 * - 支持双引号包裹字段，内部 `""` 还原为 `"`，引号内可包含制表符与换行；
 * - 末尾单个换行不会产生多余空行；空文本返回空矩阵。
 */
export function parseTsvMatrix(text: string): string[][] {
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;

  const pushField = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
      continue;
    }
    if (ch === "\t") {
      pushField();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      const isCrLf = ch === "\r" && text[i + 1] === "\n";
      pushRow();
      i += isCrLf ? 2 : 1;
      continue;
    }
    field += ch;
    fieldStarted = true;
    i += 1;
  }

  // 文本末尾没有换行时收口最后一格/行；以换行结尾时 rows 已收口，不追加空行
  if (fieldStarted || field.length > 0 || row.length > 0) {
    pushRow();
  }
  return rows;
}

/** 仅当粘贴内容为多行或多列时才视为批量粘贴新增（单格普通文本不拦截）。 */
export function shouldBulkPasteMatrix(matrix: string[][]): boolean {
  if (matrix.length === 0) return false;
  if (matrix.length > 1) return true;
  return (matrix[0]?.length ?? 0) > 1;
}

/** 判断粘贴事件目标是否为输入控件（此时应保留浏览器默认粘贴，不劫持）。 */
export function isEditablePasteTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable === true;
}

/** 将选中键（`row:<原始下标>`）还原为按原始下标升序排列的结果行数组。 */
export function selectedRowKeysToRows(keys: string[], rows: unknown[][]): unknown[][] {
  const indices = Array.from(
    new Set(
      keys
        .filter((key) => key.startsWith("row:"))
        .map((key) => Number(key.slice(4)))
        .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < rows.length),
    ),
  ).sort((a, b) => a - b);
  return indices.map((idx) => rows[idx]);
}
