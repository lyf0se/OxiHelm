/** 对象树拖拽到 SQL 编辑器的载荷约定。 */

export const SCHEMA_DRAG_MIME = "application/x-oxihelm-schema";

export type SchemaDragKind = "database" | "table" | "column" | "object";

export interface SchemaDragRef {
  kind: SchemaDragKind;
  /** 拖拽后插入 SQL 编辑器的纯文本（保持用户可编辑的原始名字）。 */
  text: string;
  database: string;
  table?: string;
  column?: string;
  objectType?: string;
}

/** 兼容浏览器 DataTransfer 与测试替身的最小写入接口。 */
export interface DragDataWriter {
  setData?: (format: string, data: string) => void;
  effectAllowed?: string;
}

export function setSchemaDragData(writer: DragDataWriter | null | undefined, ref: SchemaDragRef): void {
  if (!writer?.setData) return;
  writer.effectAllowed = "copy";
  writer.setData("text/plain", ref.text);
  writer.setData(SCHEMA_DRAG_MIME, JSON.stringify(ref));
}

export function parseSchemaDragPayload(raw: string): SchemaDragRef | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Partial<SchemaDragRef>;
    if (
      (obj.kind === "database" || obj.kind === "table" || obj.kind === "column" || obj.kind === "object") &&
      typeof obj.text === "string" &&
      typeof obj.database === "string"
    ) {
      return {
        kind: obj.kind,
        text: obj.text,
        database: obj.database,
        table: typeof obj.table === "string" ? obj.table : undefined,
        column: typeof obj.column === "string" ? obj.column : undefined,
        objectType: typeof obj.objectType === "string" ? obj.objectType : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}
