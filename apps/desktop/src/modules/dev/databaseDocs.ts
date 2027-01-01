import type {
  DbColumnMeta,
  DbIndexMeta,
  DbObjectNode,
  DbTableStructure,
} from "../../types/oxihelm";

/** 支持一键生成的数据字典格式。 */
export type DatabaseDocFormat = "markdown" | "html" | "dbml";

export const DATABASE_DOC_FORMATS: readonly DatabaseDocFormat[] = [
  "markdown",
  "html",
  "dbml",
] as const;

export const DATABASE_DOC_LABELS: Record<DatabaseDocFormat, string> = {
  markdown: "Markdown",
  html: "HTML",
  dbml: "DBML",
};

export const DATABASE_DOC_EXTENSIONS: Record<DatabaseDocFormat, string> = {
  markdown: "md",
  html: "html",
  dbml: "dbml",
};

export const DATABASE_DOC_MIMES: Record<DatabaseDocFormat, string> = {
  markdown: "text/markdown;charset=utf-8",
  html: "text/html;charset=utf-8",
  dbml: "text/plain;charset=utf-8",
};

const DBML_KEYWORDS = new Set([
  "table",
  "ref",
  "project",
  "enum",
  "note",
  "index",
  "tablegroup",
  "tablesettings",
  "headercolor",
  "notecolor",
]);

const DBML_REF_ACTIONS = new Set([
  "cascade",
  "restrict",
  "no action",
  "set null",
  "set default",
]);

export function cleanText(value?: string | null): string {
  return (value ?? "").trim();
}

export function dashOr(value?: string | null): string {
  return cleanText(value) || "-";
}

/** Markdown 表格单元格转义：管道符与换行不得破坏表格结构。 */
function escapeMarkdownCell(value?: string | null): string {
  return cleanText(value)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r\n|\r|\n/g, "<br>");
}

/** Markdown 单行标题/行内代码转义。 */
function escapeMarkdownInline(value?: string | null): string {
  return cleanText(value)
    .replace(/`/g, "\\`")
    .replace(/\r\n|\r|\n/g, " ");
}

/** Markdown 代码块围栏需长于内容中任意连续反引号，避免提前闭合。 */
function markdownCodeFence(value: string): string {
  const longest = value.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  return "`".repeat(Math.max(3, longest + 1));
}

/** HTML 严格转义（& < > " '），用于所有动态文本与代码内容。 */
export function escapeHtml(value?: string | null): string {
  return cleanText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** DBML 标识符安全引用：常规标识符直出，其余以双引号包裹并转义内部引号与换行。 */
export function quoteDbmlIdent(name?: string | null): string {
  const raw = cleanText(name).replace(/\r\n|\r|\n/g, " ");
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) && !DBML_KEYWORDS.has(raw.toLowerCase())) {
    return raw;
  }
  return `"${raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"').trim()}"`;
}

/** DBML 类型含空格或特殊字符时按规范使用双引号包裹。 */
function quoteDbmlType(dataType?: string | null): string {
  const raw = cleanText(dataType).replace(/\r\n|\r|\n/g, " ") || "unknown";
  if (/^[A-Za-z0-9_]+(\([^()\r\n]*\))?$/.test(raw)) {
    return raw;
  }
  return `"${raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** DBML 默认值使用反引号字面量，防止注入额外语法。 */
function quoteDbmlDefault(value?: string | null): string {
  const raw = cleanText(value).replace(/\r\n|\r|\n/g, " ");
  return `\`${raw.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
}

/** DBML 单行注释/Note 字符串转义。 */
function quoteDbmlNote(value?: string | null): string {
  const raw = cleanText(value).replace(/\r\n|\r|\n/g, " ");
  return `'${raw.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\*\//g, "* /")}'`;
}

/** 归一化 ON DELETE 动作为 DBML 允许的枚举值，不可识别时返回 null 而不输出。 */
function dbmlDeleteAction(onDelete?: string | null): string | null {
  const normalized = cleanText(onDelete).toLowerCase().replace(/\s+/g, " ");
  return DBML_REF_ACTIONS.has(normalized) ? normalized : null;
}

export function indexAttributes(index: DbIndexMeta): string {
  if (index.isPrimary) return "PRIMARY";
  if (index.isUnique) return "UNIQUE";
  return "INDEX";
}

function columnSettings(col: DbColumnMeta): string {
  const settings: string[] = [];
  if (col.isPrimaryKey) settings.push("pk");
  if (!col.nullable) settings.push("not null");
  const defaultValue = cleanText(col.defaultValue);
  if (defaultValue && defaultValue.toLowerCase() !== "null") {
    settings.push(`default: ${quoteDbmlDefault(defaultValue)}`);
  }
  const comment = cleanText(col.comment);
  if (comment) settings.push(`note: ${quoteDbmlNote(comment)}`);
  return settings.length > 0 ? ` [${settings.join(", ")}]` : "";
}

function tableRefs(tables: DbTableStructure[]): string[] {
  const refs = new Set<string>();
  for (const tbl of tables) {
    for (const fk of tbl.foreignKeys ?? []) {
      const deleteAction = dbmlDeleteAction(fk.onDelete);
      const settings = deleteAction ? ` [delete: ${deleteAction}]` : "";
      const pairCount = Math.max(fk.columns.length, fk.referencedColumns.length);
      for (let i = 0; i < pairCount; i += 1) {
        const fromCol = fk.columns[i];
        const toCol = fk.referencedColumns[i];
        if (!cleanText(fromCol) || !cleanText(toCol)) continue;
        const from = `${quoteDbmlIdent(tbl.table)}.${quoteDbmlIdent(fromCol)}`;
        const to = `${quoteDbmlIdent(fk.referencedTable)}.${quoteDbmlIdent(toCol)}`;
        refs.add(`Ref: ${from} > ${to}${settings}`);
      }
    }
  }
  return [...refs];
}

/** 数据库文档生成可选扩展：例程/触发器/序列/事件对象与用户备注（对象名 → 备注文本）。 */
export interface DatabaseDocsOptions {
  objects?: DbObjectNode[];
  notes?: Record<string, string>;
  /** 视图名称清单（对象树 table_type=VIEW；用于缺少 DDL 定义时仍准确归入视图章节）。 */
  viewNames?: string[];
}

const VIEW_DDL_PATTERN =
  /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:ALGORITHM\s*=\s*\S+|DEFINER\s*=\s*\S+|SQL\s+SECURITY\s+\S+|FORCE|NOFORCE|EDITIONING|EDITIONABLE|NONEDITIONABLE)\s+)*(?:MATERIALIZED\s+)?VIEW\b/i;

/** 依据 DDL 头判断结构是否为视图（视图同样由 `db_table_structure` 返回列与定义）。 */
export function isViewStructure(structure: DbTableStructure): boolean {
  return VIEW_DDL_PATTERN.test(structure.ddl ?? "");
}

/** 备注键分类：表 / 视图 / 例程对象（避免同名表与视图/对象备注互相串用）。 */
export type DocNoteKind = "table" | "view" | "object";

/** 生成备注复合键：`table:<name>` / `view:<name>` / `<OBJECT_TYPE>:<name>`。 */
export function docNoteKey(kind: DocNoteKind, name: string, objectType?: string): string {
  const prefix = kind === "object" ? objectType?.trim().toUpperCase() || "OBJECT" : kind;
  return `${prefix}:${name}`;
}

/** 按分类读取备注（兼容旧版仅按对象名存储的纯键）。 */
export function lookupDocNote(
  notes: Record<string, string> | undefined,
  kind: DocNoteKind,
  name: string,
  objectType?: string,
): string {
  if (!notes) return "";
  const typed = notes[docNoteKey(kind, name, objectType)];
  if (typed !== undefined) return cleanText(typed);
  return cleanText(notes[name]);
}

export function noteText(notes: Record<string, string> | undefined, name: string): string {
  return cleanText(notes?.[name]);
}

export function objectDefinition(object: DbObjectNode): string {
  return cleanText(object.definition);
}

export function objectTypeLabel(objectType: string): string {
  const upper = objectType.trim().toUpperCase();
  const labels: Record<string, string> = {
    FUNCTION: "函数",
    PROCEDURE: "存储过程",
    TRIGGER: "触发器",
    SEQUENCE: "序列",
    EVENT: "事件",
  };
  return labels[upper] ?? (upper || "对象");
}

function collectNamedNotes(
  baseTables: DbTableStructure[],
  views: DbTableStructure[],
  objects: DbObjectNode[],
  notes: Record<string, string> | undefined,
): Array<{ name: string; note: string }> {
  if (!notes) return [];
  const entries: Array<{ name: string; note: string }> = [];
  for (const tbl of baseTables) {
    const note = lookupDocNote(notes, "table", tbl.table);
    if (note) entries.push({ name: tbl.table, note });
  }
  for (const view of views) {
    const note = lookupDocNote(notes, "view", view.table);
    if (note) entries.push({ name: view.table, note });
  }
  for (const object of objects) {
    const note = lookupDocNote(notes, "object", object.name, object.objectType);
    if (note) entries.push({ name: object.name, note });
  }
  return entries;
}

function structureMarkdownDetail(
  tbl: DbTableStructure,
  idx: number,
  notes: Record<string, string> | undefined,
  kind: "table" | "view",
): string[] {
  const lines: string[] = [];
  const indexes = tbl.indexes ?? [];
  const foreignKeys = tbl.foreignKeys ?? [];
  lines.push("", `### ${idx + 1}. \`${escapeMarkdownInline(tbl.table)}\``, "");
  const note = lookupDocNote(notes, kind, tbl.table);
  if (note) {
    lines.push(`> **备注**：${escapeMarkdownInline(note)}`, "");
  }
  lines.push(
    "#### 字段",
    "",
    "| 字段名 | 数据类型 | 允许 NULL | 主键 | 默认值 | 注释 |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  if (tbl.columns.length === 0) {
    lines.push("| - | - | - | - | - | - |");
  } else {
    for (const col of tbl.columns) {
      lines.push(
        `| \`${escapeMarkdownCell(col.name)}\` | ${escapeMarkdownCell(col.dataType)} | ${col.nullable ? "是" : "否"} | ${col.isPrimaryKey ? "是" : "否"} | ${escapeMarkdownCell(dashOr(col.defaultValue))} | ${escapeMarkdownCell(dashOr(col.comment))} |`,
      );
    }
  }
  lines.push("", "#### 索引", "", "| 索引名 | 索引列 | 属性 | 方法 |", "| --- | --- | --- | --- |");
  if (indexes.length === 0) {
    lines.push("_暂无显式索引信息_");
  } else {
    for (const index of indexes) {
      lines.push(
        `| \`${escapeMarkdownCell(index.name)}\` | ${escapeMarkdownCell(index.columns.join(", ") || "-")} | ${indexAttributes(index)} | ${escapeMarkdownCell(dashOr(index.indexType))} |`,
      );
    }
  }
  lines.push(
    "",
    "#### 外键",
    "",
    "| 约束名 | 本表列 | 引用目标 | ON UPDATE | ON DELETE |",
    "| --- | --- | --- | --- | --- |",
  );
  if (foreignKeys.length === 0) {
    lines.push("_暂无外键约束_");
  } else {
    for (const fk of foreignKeys) {
      const target = `${fk.referencedTable}${
        fk.referencedColumns.length > 0 ? `(${fk.referencedColumns.join(", ")})` : ""
      }`;
      lines.push(
        `| \`${escapeMarkdownCell(fk.name)}\` | ${escapeMarkdownCell(fk.columns.join(", ") || "-")} | \`${escapeMarkdownCell(target)}\` | ${escapeMarkdownCell(dashOr(fk.onUpdate))} | ${escapeMarkdownCell(dashOr(fk.onDelete))} |`,
      );
    }
  }
  const ddl = cleanText(tbl.ddl);
  lines.push("", "#### DDL", "");
  if (ddl) {
    const fence = markdownCodeFence(ddl);
    lines.push(`${fence}sql`, ddl, fence);
  } else {
    lines.push("_暂无 DDL 定义_");
  }
  return lines;
}

/** 生成 Markdown 格式数据字典（表/视图清单、字段/索引/外键明细、对象元数据、备注与 DDL）。 */
export function buildMarkdownDocs(
  connName: string,
  database: string,
  tables: DbTableStructure[],
  options: DatabaseDocsOptions = {},
): string {
  const objects = options.objects ?? [];
  const notes = options.notes;
  const viewSet = new Set((options.viewNames ?? []).map((name) => name.toLowerCase()));
  const viewOf = (tbl: DbTableStructure) =>
    isViewStructure(tbl) || viewSet.has(tbl.table.toLowerCase());
  const views = tables.filter(viewOf);
  const baseTables = tables.filter((t) => !viewOf(t));
  const lines: string[] = [];
  const titleConn = escapeMarkdownInline(connName) || "未命名连接";
  const titleDb = escapeMarkdownInline(database) || "默认库";
  lines.push(`# 数据库文档 · ${titleConn} / ${titleDb}`, "");
  const countParts = [`表数量：${baseTables.length}`];
  if (views.length > 0) countParts.push(`视图数量：${views.length}`);
  if (objects.length > 0) countParts.push(`对象数量：${objects.length}`);
  lines.push(`连接：${titleConn}　数据库：${titleDb}　${countParts.join("　")}`, "", "## 表清单", "");
  lines.push("| 序号 | 表名 | 字段数 | 索引数 | 外键数 |", "| --- | --- | --- | --- | --- |");
  baseTables.forEach((tbl, idx) => {
    lines.push(
      `| ${idx + 1} | \`${escapeMarkdownCell(tbl.table)}\` | ${tbl.columns.length} | ${(tbl.indexes ?? []).length} | ${(tbl.foreignKeys ?? []).length} |`,
    );
  });

  if (views.length > 0) {
    lines.push("", "## 视图清单", "", "| 序号 | 视图名 | 字段数 | 备注 |", "| --- | --- | --- | --- |");
    views.forEach((view, idx) => {
      lines.push(
        `| ${idx + 1} | \`${escapeMarkdownCell(view.table)}\` | ${view.columns.length} | ${escapeMarkdownCell(lookupDocNote(notes, "view", view.table) || "-")} |`,
      );
    });
  }

  if (baseTables.length === 0 && views.length === 0 && objects.length === 0) {
    lines.push("", "## 表详情", "", "_当前数据库暂无可展示的数据表_", "");
    return lines.join("\n");
  }

  lines.push("", "## 表详情");
  if (baseTables.length === 0) {
    lines.push("", "_当前数据库暂无基础表_");
  } else {
    baseTables.forEach((tbl, idx) => {
      lines.push(...structureMarkdownDetail(tbl, idx, notes, "table"));
    });
  }

  if (views.length > 0) {
    lines.push("", "## 视图详情");
    views.forEach((view, idx) => {
      lines.push(...structureMarkdownDetail(view, idx, notes, "view"));
    });
  }

  if (objects.length > 0) {
    lines.push(
      "",
      "## 例程 / 触发器 / 序列 / 事件",
      "",
      "| 序号 | 类型 | 名称 | 所属表 | 注释 | 备注 |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    objects.forEach((object, idx) => {
      lines.push(
        `| ${idx + 1} | ${escapeMarkdownCell(objectTypeLabel(object.objectType))} | \`${escapeMarkdownCell(object.name)}\` | ${escapeMarkdownCell(dashOr(object.parentTable))} | ${escapeMarkdownCell(dashOr(object.comment))} | ${escapeMarkdownCell(lookupDocNote(notes, "object", object.name, object.objectType) || "-")} |`,
      );
    });
    const withDefs = objects.filter((object) => objectDefinition(object).length > 0);
    if (withDefs.length > 0) {
      lines.push("", "### 对象定义");
      for (const object of withDefs) {
        const definition = objectDefinition(object);
        const fence = markdownCodeFence(definition);
        lines.push(
          "",
          `#### ${escapeMarkdownInline(objectTypeLabel(object.objectType))} \`${escapeMarkdownInline(object.name)}\``,
          "",
          `${fence}sql`,
          definition,
          fence,
        );
      }
    }
  }

  const namedNotes = collectNamedNotes(baseTables, views, objects, notes);
  if (namedNotes.length > 0) {
    lines.push("", "## 备注", "", "| 对象 | 备注 |", "| --- | --- |");
    for (const entry of namedNotes) {
      lines.push(`| \`${escapeMarkdownCell(entry.name)}\` | ${escapeMarkdownCell(entry.note)} |`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export { buildHtmlDocs } from "./databaseDocsHtml";

/** 生成 DBML 数据字典（Table 列定义、视图/对象注释与基于外键推导的 Ref 关系）。 */
export function buildDbmlDocs(
  database: string,
  tables: DbTableStructure[],
  options: DatabaseDocsOptions = {},
): string {
  const objects = options.objects ?? [];
  const notes = options.notes;
  const lines: string[] = [];
  const dbComment = cleanText(database)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\*\//g, "* /");
  lines.push(`// Database: ${dbComment || "default"} (${tables.length} tables)`, "");

  if (dbComment) {
    lines.push(`Project ${quoteDbmlIdent(dbComment)} {`, "}", "");
  }

  const dbmlViewSet = new Set((options.viewNames ?? []).map((name) => name.toLowerCase()));
  for (const tbl of tables) {
    if (isViewStructure(tbl) || dbmlViewSet.has(tbl.table.toLowerCase())) {
      lines.push(`// View: ${quoteDbmlIdent(tbl.table)}`);
    }
    lines.push(`Table ${quoteDbmlIdent(tbl.table)} {`);
    for (const col of tbl.columns) {
      lines.push(
        `  ${quoteDbmlIdent(col.name)} ${quoteDbmlType(col.dataType)}${columnSettings(col)}`,
      );
    }
    const note = lookupDocNote(notes, isViewStructure(tbl) || dbmlViewSet.has(tbl.table.toLowerCase()) ? "view" : "table", tbl.table);
    if (note) {
      lines.push(`  Note: ${quoteDbmlNote(note)}`);
    }
    lines.push("}", "");
  }

  const refs = tableRefs(tables);
  if (refs.length > 0) {
    lines.push("// Relationships", ...refs, "");
  }

  if (objects.length > 0) {
    lines.push("// Objects");
    for (const object of objects) {
      const parent = cleanText(object.parentTable);
      const note = lookupDocNote(notes, "object", object.name, object.objectType);
      lines.push(
        `// ${objectTypeLabel(object.objectType)} ${quoteDbmlIdent(object.name)}${parent ? ` ON ${quoteDbmlIdent(parent)}` : ""}${note ? ` — ${note.replace(/\r?\n/g, " ")}` : ""}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/** 按格式生成文档文件的安全默认文件名。 */
export function buildDatabaseDocFilename(
  connName: string,
  database: string,
  format: DatabaseDocFormat,
): string {
  const safePart = (value: string) =>
    cleanText(value)
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "schema";
  return `oxihelm_docs_${safePart(connName)}_${safePart(database)}.${DATABASE_DOC_EXTENSIONS[format]}`;
}

/** 通过 Blob + <a download> 在浏览器下载生成的文档文件。 */
export function downloadDocFile(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
