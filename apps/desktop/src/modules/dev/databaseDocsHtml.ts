import type { DbObjectNode, DbTableStructure } from "../../types/oxihelm";
import {
  type DatabaseDocsOptions,
  cleanText,
  dashOr,
  escapeHtml,
  indexAttributes,
  isViewStructure,
  lookupDocNote,
  objectDefinition,
  objectTypeLabel,
} from "./databaseDocs";

function structureHtmlCard(
  tbl: DbTableStructure,
  idx: number,
  idPrefix: string,
  notes: Record<string, string> | undefined,
  kind: "table" | "view",
): string {
  const indexes = tbl.indexes ?? [];
  const foreignKeys = tbl.foreignKeys ?? [];
  const note = lookupDocNote(notes, kind, tbl.table);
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

  return `      <section class="card" id="${idPrefix}-${idx}">
        <div class="card-head">
          <h2>${escapeHtml(tbl.table)}</h2>
          <span>${tbl.columns.length} 字段 · ${indexes.length} 索引 · ${foreignKeys.length} 外键</span>
        </div>
${note ? `        <p class="note">备注：${escapeHtml(note)}</p>\n` : ""}        <h3>字段</h3>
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
}

function objectsHtmlSection(objects: DbObjectNode[], notes: Record<string, string> | undefined): string {
  if (objects.length === 0) return "";
  const rows = objects
    .map(
      (object) => `              <tr>
                <td><span class="badge">${escapeHtml(objectTypeLabel(object.objectType))}</span></td>
                <td><code>${escapeHtml(object.name)}</code></td>
                <td><code>${escapeHtml(dashOr(object.parentTable))}</code></td>
                <td>${escapeHtml(dashOr(object.comment))}</td>
                <td>${escapeHtml(lookupDocNote(notes, "object", object.name, object.objectType) || "-")}</td>
              </tr>`,
    )
    .join("\n");
  const definitions = objects
    .map((object) => {
      const definition = objectDefinition(object);
      if (!definition) return "";
      return `        <h3>${escapeHtml(objectTypeLabel(object.objectType))} · <code>${escapeHtml(object.name)}</code></h3>
        <pre><code>${escapeHtml(definition)}</code></pre>`;
    })
    .filter(Boolean)
    .join("\n");
  return `      <section class="card" id="objects">
        <div class="card-head">
          <h2>例程 / 触发器 / 序列 / 事件</h2>
          <span>${objects.length} 个对象</span>
        </div>
        <table>
          <thead><tr><th>类型</th><th>名称</th><th>所属表</th><th>注释</th><th>备注</th></tr></thead>
          <tbody>
${rows}
          </tbody>
        </table>
${definitions}
      </section>`;
}

/** 生成自包含单文件 HTML 数据字典（内联样式、目录导航、表/视图卡片与对象清单，严格 HTML 转义防 XSS）。 */
export function buildHtmlDocs(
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
  const safeTitle = escapeHtml(`${connName || "未命名连接"} / ${database || "默认库"} 数据库文档`);
  const tocLines = [
    ...baseTables.map(
      (tbl, idx) =>
        `      <li><a href="#table-${idx}">${escapeHtml(tbl.table)}</a><span>${tbl.columns.length} 字段</span></li>`,
    ),
    ...views.map(
      (view, idx) =>
        `      <li><a href="#view-${idx}">${escapeHtml(view.table)}</a><span>视图</span></li>`,
    ),
  ];
  if (objects.length > 0) {
    tocLines.push(`      <li><a href="#objects">例程 / 对象</a><span>${objects.length}</span></li>`);
  }
  const toc = tocLines.join("\n");
  const tableCards = baseTables.map((tbl, idx) => structureHtmlCard(tbl, idx, "table", notes, "table"));
  const viewCards = views.map((view, idx) => structureHtmlCard(view, idx, "view", notes, "view"));
  const cards = [...tableCards, ...viewCards].join("\n");
  const objectsSection = objectsHtmlSection(objects, notes);
  const tocTitle = views.length > 0 ? `目录（${baseTables.length} 表 · ${views.length} 视图）` : `目录（${baseTables.length} 表）`;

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
    .note { margin: 0 0 12px; padding: 8px 10px; border-left: 3px solid #38bdf8; background: #0b1120; color: #cbd5e1; font-size: 12px; }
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
      <h2>${tocTitle}</h2>
      <ul>
${toc || '        <li class="empty">暂无数据表</li>'}
      </ul>
    </nav>
    <main>
      <header>
        <h1>${safeTitle}</h1>
        <div class="meta">连接：${escapeHtml(connName) || "-"} · 数据库：${escapeHtml(database) || "-"} · 共 ${baseTables.length} 张表${views.length > 0 ? ` · ${views.length} 个视图` : ""}${objects.length > 0 ? ` · ${objects.length} 个对象` : ""}</div>
      </header>
${cards || '      <p class="empty">当前数据库暂无可展示的数据表</p>'}
${objectsSection}
    </main>
  </div>
</body>
</html>
`;
}
