import type { DbColumnMeta, DbIndexMeta, DbTableStructure } from "../../types/oxihelm";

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

function cleanText(value?: string | null): string {
  return (value ?? "").trim();
}

function dashOr(value?: string | null): string {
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

function indexAttributes(index: DbIndexMeta): string {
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

/** 生成 Markdown 格式数据字典（表清单、字段/索引/外键明细与建表 DDL）。 */
export function buildMarkdownDocs(
  connName: string,
  database: string,
  tables: DbTableStructure[],
): string {
  const lines: string[] = [];
  const titleConn = escapeMarkdownInline(connName) || "未命名连接";
  const titleDb = escapeMarkdownInline(database) || "默认库";
  lines.push(`# 数据库文档 · ${titleConn} / ${titleDb}`, "");
  lines.push(
    `连接：${titleConn}　数据库：${titleDb}　表数量：${tables.length}`,
    "",
    "## 表清单",
    "",
    "| 序号 | 表名 | 字段数 | 索引数 | 外键数 |",
    "| --- | --- | --- | --- | --- |",
  );
  tables.forEach((tbl, idx) => {
    lines.push(
      `| ${idx + 1} | \`${escapeMarkdownCell(tbl.table)}\` | ${tbl.columns.length} | ${(tbl.indexes ?? []).length} | ${(tbl.foreignKeys ?? []).length} |`,
    );
  });

  lines.push("", "## 表详情");
  if (tables.length === 0) {
    lines.push("", "_当前数据库暂无可展示的数据表_", "");
    return lines.join("\n");
  }

  tables.forEach((tbl, idx) => {
    const indexes = tbl.indexes ?? [];
    const foreignKeys = tbl.foreignKeys ?? [];
    lines.push("", `### ${idx + 1}. \`${escapeMarkdownInline(tbl.table)}\``, "");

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

    lines.push(
      "",
      "#### 索引",
      "",
      "| 索引名 | 索引列 | 属性 | 方法 |",
      "| --- | --- | --- | --- |",
    );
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
  });

  lines.push("");
  return lines.join("\n");
}

/** 生成自包含单文件 HTML 数据字典（内联样式、目录导航、表卡片，严格 HTML 转义防 XSS）。 */
export function buildHtmlDocs(
  connName: string,
  database: string,
  tables: DbTableStructure[],
): string {
  const safeTitle = escapeHtml(`${connName || "未命名连接"} / ${database || "默认库"} 数据库文档`);
  const toc = tables
    .map(
      (tbl, idx) =>
        `      <li><a href="#table-${idx}">${escapeHtml(tbl.table)}</a><span>${tbl.columns.length} 字段</span></li>`,
    )
    .join("\n");

  const cards = tables
    .map((tbl, idx) => {
      const indexes = tbl.indexes ?? [];
      const foreignKeys = tbl.foreignKeys ?? [];
      const columnRows = tbl.columns
        .map(
          (col) => `            <tr>
              <td><code>${escapeHtml(col.name)}</code></td>
              <td>${escapeHtml(col.dataType)}</td>
              <td>${col.nullable ? "是" : "否"}</td>
              <td>${col.isPrimaryKey ? '<span class="badge pk">PK</span>' : "-"}</td>
              <td><code>${escapeHtml(dashOr(col.defaultValue))}</code></td>
              <td>${escapeHtml(dashOr(col.comment))}</td>
            </tr>`,
        )
        .join("\n");

      const indexRows =
        indexes.length === 0
          ? '          <p class="empty">暂无显式索引信息</p>'
          : `          <table>
            <thead><tr><th>索引名</th><th>索引列</th><th>属性</th><th>方法</th></tr></thead>
            <tbody>
${indexes
  .map(
    (index) => `              <tr>
                <td><code>${escapeHtml(index.name)}</code></td>
                <td>${escapeHtml(index.columns.join(", ") || "-")}</td>
                <td><span class="badge">${escapeHtml(indexAttributes(index))}</span></td>
                <td>${escapeHtml(dashOr(index.indexType))}</td>
              </tr>`,
  )
  .join("\n")}
            </tbody>
          </table>`;

      const fkRows =
        foreignKeys.length === 0
          ? '          <p class="empty">暂无外键约束</p>'
          : `          <table>
            <thead><tr><th>约束名</th><th>本表列</th><th>引用目标</th><th>ON UPDATE</th><th>ON DELETE</th></tr></thead>
            <tbody>
${foreignKeys
  .map((fk) => {
    const target = `${fk.referencedTable}${
      fk.referencedColumns.length > 0 ? `(${fk.referencedColumns.join(", ")})` : ""
    }`;
    return `              <tr>
                <td><code>${escapeHtml(fk.name)}</code></td>
                <td>${escapeHtml(fk.columns.join(", ") || "-")}</td>
                <td><code>${escapeHtml(target)}</code></td>
                <td>${escapeHtml(dashOr(fk.onUpdate))}</td>
                <td>${escapeHtml(dashOr(fk.onDelete))}</td>
              </tr>`;
  })
  .join("\n")}
            </tbody>
          </table>`;

      const ddl = cleanText(tbl.ddl);
      const ddlBlock = ddl
        ? `          <pre><code>${escapeHtml(ddl)}</code></pre>`
        : '          <p class="empty">暂无 DDL 定义</p>';

      return `      <section class="card" id="table-${idx}">
        <div class="card-head">
          <h2>${escapeHtml(tbl.table)}</h2>
          <span>${tbl.columns.length} 字段 · ${indexes.length} 索引 · ${foreignKeys.length} 外键</span>
        </div>
        <h3>字段</h3>
        <table>
          <thead><tr><th>字段名</th><th>数据类型</th><th>可空</th><th>主键</th><th>默认值</th><th>注释</th></tr></thead>
          <tbody>
${columnRows || '            <tr><td colspan="6" class="empty">暂无字段信息</td></tr>'}
          </tbody>
        </table>
        <h3>索引</h3>
${indexRows}
        <h3>外键</h3>
${fkRows}
        <h3>DDL</h3>
${ddlBlock}
      </section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px; background: #0b1120; color: #e2e8f0; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .layout { display: flex; gap: 28px; max-width: 1440px; margin: 0 auto; align-items: flex-start; }
    header { margin-bottom: 20px; border-bottom: 1px solid #1e293b; padding-bottom: 16px; }
    h1 { margin: 0 0 6px; font-size: 22px; color: #f8fafc; }
    .meta { color: #94a3b8; font-size: 12px; }
    nav { width: 220px; flex: 0 0 220px; position: sticky; top: 28px; max-height: calc(100vh - 56px); overflow: auto; padding: 14px; border: 1px solid #1e293b; border-radius: 12px; background: #111827; }
    nav h2 { margin: 0 0 10px; font-size: 13px; color: #94a3b8; }
    nav ul { list-style: none; margin: 0; padding: 0; }
    nav li { display: flex; justify-content: space-between; gap: 6px; padding: 3px 0; font-size: 12px; }
    nav a { color: #38bdf8; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    nav a:hover { text-decoration: underline; }
    nav span { color: #64748b; flex-shrink: 0; }
    main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 20px; }
    .card { border: 1px solid #1e293b; border-radius: 12px; background: #111827; padding: 18px; }
    .card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; border-bottom: 1px solid #1e293b; padding-bottom: 10px; margin-bottom: 12px; }
    .card-head h2 { margin: 0; font: 700 16px/1.4 ui-monospace, SFMono-Regular, Consolas, monospace; color: #f8fafc; }
    .card-head span { color: #94a3b8; font-size: 12px; }
    h3 { margin: 18px 0 8px; font-size: 13px; color: #cbd5e1; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #1e293b; padding: 7px 10px; text-align: left; vertical-align: top; }
    th { background: #1e293b; color: #cbd5e1; font-weight: 600; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    code { color: #7dd3fc; }
    pre { margin: 0; padding: 12px; overflow: auto; border: 1px solid #1e293b; border-radius: 8px; background: #0b1120; color: #e2e8f0; font-size: 12px; white-space: pre; }
    .badge { display: inline-block; padding: 1px 6px; border-radius: 4px; background: #1e293b; color: #cbd5e1; font-size: 11px; }
    .badge.pk { background: rgba(245, 158, 11, 0.15); color: #fbbf24; }
    .empty { color: #64748b; font-size: 12px; }
    @media (max-width: 860px) { .layout { flex-direction: column; } nav { position: static; width: 100%; flex: none; } }
  </style>
</head>
<body>
  <div class="layout">
    <nav aria-label="表目录">
      <h2>目录（${tables.length} 表）</h2>
      <ul>
${toc || '        <li class="empty">暂无数据表</li>'}
      </ul>
    </nav>
    <main>
      <header>
        <h1>${safeTitle}</h1>
        <div class="meta">连接：${escapeHtml(connName) || "-"} · 数据库：${escapeHtml(database) || "-"} · 共 ${tables.length} 张表</div>
      </header>
${cards || '      <p class="empty">当前数据库暂无可展示的数据表</p>'}
    </main>
  </div>
</body>
</html>
`;
}

/** 生成 DBML 数据字典（Table 列定义与基于外键推导的 Ref 关系）。 */
export function buildDbmlDocs(database: string, tables: DbTableStructure[]): string {
  const lines: string[] = [];
  const dbComment = cleanText(database)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\*\//g, "* /");
  lines.push(`// Database: ${dbComment || "default"} (${tables.length} tables)`, "");

  if (dbComment) {
    lines.push(`Project ${quoteDbmlIdent(dbComment)} {`, "}", "");
  }

  for (const tbl of tables) {
    lines.push(`Table ${quoteDbmlIdent(tbl.table)} {`);
    for (const col of tbl.columns) {
      lines.push(
        `  ${quoteDbmlIdent(col.name)} ${quoteDbmlType(col.dataType)}${columnSettings(col)}`,
      );
    }
    lines.push("}", "");
  }

  const refs = tableRefs(tables);
  if (refs.length > 0) {
    lines.push("// Relationships", ...refs, "");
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
