import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { DevWorkbench } from "../DevWorkbench";
import { DatabaseDocsModal } from "./DatabaseDocsModal";
import { loadDatabaseDocNotes } from "./databaseDocNotes";
import {
  buildDatabaseDocFilename,
  buildDbmlDocs,
  buildHtmlDocs,
  buildMarkdownDocs,
  docNoteKey,
  downloadDocFile,
  escapeHtml,
  lookupDocNote,
  quoteDbmlIdent,
} from "./databaseDocs";
import type { ConnectionSummary, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

const usersTable: DbTableStructure = {
  database: "shop",
  table: "users",
  columns: [
    {
      name: "id",
      dataType: "bigint",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: null,
      extra: "auto_increment",
      comment: "主键 ID",
    },
    {
      name: "email",
      dataType: "varchar(120)",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: "'x|y'",
      comment: "登录邮箱",
    },
    {
      name: "bio",
      dataType: "text",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: null,
      comment: null,
    },
  ],
  indexes: [
    {
      name: "PRIMARY",
      columns: ["id"],
      isUnique: true,
      isPrimary: true,
      indexType: "BTREE",
    },
    {
      name: "uk_users_email",
      columns: ["email"],
      isUnique: true,
      isPrimary: false,
      indexType: "BTREE",
    },
  ],
  foreignKeys: [],
  ddl: "CREATE TABLE `users` (`id` bigint PRIMARY KEY, `email` varchar(120) NOT NULL);",
};

const ordersTable: DbTableStructure = {
  database: "shop",
  table: "orders",
  columns: [
    {
      name: "id",
      dataType: "bigint",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: null,
      comment: null,
    },
    {
      name: "user_id",
      dataType: "bigint",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: "0",
      comment: "用户外键",
    },
  ],
  indexes: [
    {
      name: "idx_orders_user",
      columns: ["user_id"],
      isUnique: false,
      isPrimary: false,
      indexType: null,
    },
  ],
  foreignKeys: [
    {
      name: "fk_orders_user",
      columns: ["user_id"],
      referencedTable: "users",
      referencedColumns: ["id"],
      onDelete: "CASCADE",
      onUpdate: "RESTRICT",
    },
  ],
  ddl: null,
};

const xssTable: DbTableStructure = {
  database: 'shop"><script>alert("db")</script>',
  table: '<img src=x onerror="alert(1)">',
  columns: [
    {
      name: "col|name<script>",
      dataType: "varchar(20)&<b>",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: "'a'&<svg onload=alert(2)>",
      comment: "</td><script>alert(3)</script>",
    },
  ],
  indexes: [
    {
      name: "<script>alert(4)</script>",
      columns: ["col|name<script>"],
      isUnique: false,
      isPrimary: false,
      indexType: "<img src=x>",
    },
  ],
  foreignKeys: [
    {
      name: 'fk"><script>alert(5)</script>',
      columns: ["col|name<script>"],
      referencedTable: 'users" ON DELETE CASCADE --',
      referencedColumns: ["id"],
      onDelete: "CASCADE",
      onUpdate: null,
    },
  ],
  ddl: "CREATE TABLE `<script>alert(6)</script>` (col int);",
};

const weirdIdentTable: DbTableStructure = {
  database: "shop",
  table: "order-items",
  columns: [
    {
      name: "select",
      dataType: "varchar(100)",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: "`boom`",
      comment: "it's fine",
    },
    {
      name: 'weird "col"\nRef: inject',
      dataType: "timestamp with time zone",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: null,
      comment: null,
    },
  ],
  indexes: [],
  foreignKeys: [
    {
      name: "fk_weird",
      columns: ['weird "col"\nRef: inject'],
      referencedTable: "order-items",
      referencedColumns: ["select"],
      onDelete: "SET NULL",
      onUpdate: null,
    },
  ],
  ddl: null,
};

const DATABASE_DOC_MIME_MARKDOWN = "text/markdown;charset=utf-8";

const conn: ConnectionSummary = {
  id: "conn-dev",
  name: "dev_mysql",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop",
  hasSecret: true,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const tables: DbTableStructure[] = [usersTable, ordersTable];

describe("P1 数据库文档 / 数据字典生成器", () => {
  it("buildMarkdownDocs 包含标题、表清单、字段/索引/外键明细与 DDL 代码块", () => {
    const md = buildMarkdownDocs(conn.name, "shop", tables);
    expect(md).toContain("# 数据库文档 · dev_mysql / shop");
    expect(md).toContain("## 表清单");
    expect(md).toContain("| 1 | `users` | 3 | 2 | 0 |");
    expect(md).toContain("| 2 | `orders` | 2 | 1 | 1 |");
    expect(md).toContain("| 字段名 | 数据类型 | 允许 NULL | 主键 | 默认值 | 注释 |");
    expect(md).toContain("| `id` | bigint | 否 | 是 | - | 主键 ID |");
    expect(md).toContain("| `email` | varchar(120) | 否 | 否 | 'x\\|y' | 登录邮箱 |");
    expect(md).toContain("| `uk_users_email` | email | UNIQUE | BTREE |");
    expect(md).toContain("| `fk_orders_user` | user_id | `users(id)` | RESTRICT | CASCADE |");
    expect(md).toContain("#### DDL");
    expect(md).toContain("```sql\nCREATE TABLE `users`");
    expect(md).toContain("_暂无 DDL 定义_");
  });

  it("buildHtmlDocs 生成自包含单文件 HTML、目录导航与表卡片且严格转义防 XSS", () => {
    const html = buildHtmlDocs(conn.name, "shop", [usersTable, xssTable]);
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain("<style>");
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain('<nav aria-label="表目录">');
    expect(html).toContain('href="#table-0"');
    expect(html).toContain('class="card" id="table-1"');
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;script&gt;alert(3)&lt;/script&gt;");
    expect(html).toContain("varchar(20)&amp;&lt;b&gt;");
    expect(escapeHtml(`'&<>"'`)).toBe("&#39;&amp;&lt;&gt;&quot;&#39;");

    // 动态文本中不得出现任何可执行标签或属性注入
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("<svg onload");
    expect(html.toLowerCase()).not.toContain("<img src=x>");
    expect(html.toLowerCase()).not.toContain("onerror=alert");
  });

  it("buildDbmlDocs 输出 Table 列约束与基于外键推导的 Ref 关系", () => {
    const dbml = buildDbmlDocs("shop", tables);
    expect(dbml).toContain("Project shop {");
    expect(dbml).toContain("Table users {");
    expect(dbml).toContain("  id bigint [pk, not null, note: '主键 ID']");
    expect(dbml).toContain("  email varchar(120) [not null, default: `'x|y'`, note: '登录邮箱']");
    expect(dbml).toContain("  bio text");
    expect(dbml).toContain("Table orders {");
    expect(dbml).toContain("  user_id bigint [not null, default: `0`, note: '用户外键']");
    expect(dbml).toContain("Ref: orders.user_id > users.id [delete: cascade]");
  });

  it("buildDbmlDocs 对非常规标识符、类型与默认值按 DBML 规范安全引用", () => {
    expect(quoteDbmlIdent("Table")).toBe('"Table"');
    expect(quoteDbmlIdent("users")).toBe("users");
    expect(quoteDbmlIdent('bad "name"\nRef: inject')).toBe('"bad \\"name\\" Ref: inject"');

    const dbml = buildDbmlDocs('my "db"\nRef: inject', [weirdIdentTable]);
    expect(dbml).toContain('Table "order-items" {');
    expect(dbml).toContain("  select varchar(100) [pk, not null, default: `\\`boom\\``, note: 'it\\'s fine']");
    expect(dbml).toContain('"timestamp with time zone"');
    expect(dbml).toContain('"weird \\"col\\" Ref: inject"');
    expect(dbml).toContain(
      'Ref: "order-items"."weird \\"col\\" Ref: inject" > "order-items".select [delete: set null]',
    );
    // 恶意换行不得在生成内容中形成新的顶层语句
    expect(dbml.split("\n").some((line) => line.trim() === "Ref: inject")).toBe(false);
    expect(dbml.split("\n").some((line) => line.trim() === "Ref: hack")).toBe(false);
  });

  it("viewNames 清单可将缺少 DDL 的对象准确归入视图章节", () => {
    const noDdlView: DbTableStructure = {
      database: "shop",
      table: "v_stats",
      columns: [{ name: "total", dataType: "bigint", nullable: true, isPrimaryKey: false }],
      indexes: [],
      foreignKeys: [],
      ddl: null,
    };
    const md = buildMarkdownDocs(conn.name, "shop", [usersTable, noDdlView], {
      viewNames: ["v_stats"],
    });
    expect(md).toContain("## 视图清单");
    expect(md).toContain("| 1 | `v_stats` | 1 | - |");
    expect(md).toContain("视图数量：1");
    const html = buildHtmlDocs(conn.name, "shop", [usersTable, noDdlView], {
      viewNames: ["v_stats"],
    });
    expect(html).toContain('id="view-0"');
    expect(html).toContain("1 个视图");
    const dbml = buildDbmlDocs("shop", [usersTable, noDdlView], { viewNames: ["v_stats"] });
    expect(dbml).toContain("// View: v_stats");
  });

  it("备注复合键区分同名表 / 视图 / 对象，避免互相串用", () => {
    const notes = {
      "table:orders": "表备注",
      "view:orders": "视图备注",
      "TRIGGER:trg_orders": "触发器备注",
    };
    expect(lookupDocNote(notes, "table", "orders")).toBe("表备注");
    expect(lookupDocNote(notes, "view", "orders")).toBe("视图备注");
    expect(lookupDocNote(notes, "object", "trg_orders", "TRIGGER")).toBe("触发器备注");
    // 兼容旧版仅按对象名存储的备注
    expect(lookupDocNote({ orders: "旧备注" }, "table", "orders")).toBe("旧备注");
    expect(docNoteKey("table", "orders")).toBe("table:orders");
    expect(docNoteKey("view", "orders")).toBe("view:orders");
    expect(docNoteKey("object", "trg", "trigger")).toBe("TRIGGER:trg");
    expect(docNoteKey("table", "orders")).not.toBe(docNoteKey("view", "orders"));
  });

  it("downloadDocFile 通过 Blob 与 <a download> 触发下载", () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:doc-mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    const clicked: { anchor: HTMLAnchorElement | null } = { anchor: null };
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.anchor = this;
    });

    downloadDocFile("# 数据字典", "oxihelm_docs.md", DATABASE_DOC_MIME_MARKDOWN);

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe("text/markdown;charset=utf-8");
    expect(blob.size).toBeGreaterThan(0);
    expect(clicked.anchor?.download).toBe("oxihelm_docs.md");
    expect(clicked.anchor?.href).toBe("blob:doc-mock");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:doc-mock");
  });

  it("buildDatabaseDocFilename 清理连接名与库名中的非法路径字符", () => {
    expect(buildDatabaseDocFilename('dev/mysql:prod', 'shop<>', "html")).toBe(
      "oxihelm_docs_dev_mysql_prod_shop.html",
    );
  });
});

describe("DatabaseDocsModal 弹窗交互", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const viewTable: DbTableStructure = {
    database: "shop",
    table: "v_user_orders",
    columns: [
      { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: false },
      { name: "order_id", dataType: "bigint", nullable: false, isPrimaryKey: false },
    ],
    indexes: [],
    foreignKeys: [],
    ddl: "CREATE VIEW v_user_orders AS SELECT u.id, o.id AS order_id FROM users u JOIN orders o ON o.user_id = u.id;",
  };

  const triggerObject: DbObjectNode = {
    name: "trg_orders_audit",
    objectType: "TRIGGER",
    definition: "CREATE TRIGGER trg_orders_audit AFTER INSERT ON orders BEGIN SELECT 1; END;",
    comment: "订单审计触发器",
    parentTable: "orders",
  };

  it("单次并发拉取表/视图/对象、切换三种格式预览、HTML 沙箱内嵌预览、备注编辑与下载复制", async () => {
    const docsSpy = vi.spyOn(oxiBridge, "dbDatabaseDocs").mockResolvedValue({
      database: "shop",
      tables: [usersTable, ordersTable, viewTable],
      objects: [triggerObject],
      failed: [],
    });
    const notify = vi.fn();
    const onClose = vi.fn();
    window.localStorage.clear();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const createObjectURL = vi.fn(() => "blob:docs-mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    const clicked: { anchor: HTMLAnchorElement | null } = { anchor: null };
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.anchor = this;
    });

    render(
      <DatabaseDocsModal
        connection={conn}
        database="shop"
        onClose={onClose}
        onNotify={notify}
      />,
    );

    expect(screen.getByText(/正在并发读取表 \/ 视图结构与对象元数据/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText("文档预览")).toHaveTextContent("# 数据库文档 · dev_mysql / shop");
    });
    expect(docsSpy).toHaveBeenCalledTimes(1);
    expect(docsSpy).toHaveBeenCalledWith({
      connectionId: "conn-dev",
      database: "shop",
      includeObjects: true,
    });
    expect(screen.getByText("2 表")).toBeInTheDocument();
    expect(screen.getByText("1 视图")).toBeInTheDocument();
    expect(screen.getByText("1 对象")).toBeInTheDocument();

    // Markdown 纳入视图、对象与定义
    const mdPreview = screen.getByLabelText("文档预览");
    expect(mdPreview).toHaveTextContent("## 视图清单");
    expect(mdPreview).toHaveTextContent("v_user_orders");
    expect(mdPreview).toHaveTextContent("## 例程 / 触发器 / 序列 / 事件");
    expect(mdPreview).toHaveTextContent("trg_orders_audit");
    expect(mdPreview).toHaveTextContent("订单审计触发器");

    // HTML：默认沙箱 iframe 内嵌预览，可切换源码
    fireEvent.click(screen.getByRole("tab", { name: "HTML" }));
    const iframe = screen.getByTitle("HTML 文档预览") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("<!doctype html>");
    expect(srcDoc).toContain('href="#table-0"');
    expect(srcDoc).toContain('id="view-0"');
    expect(srcDoc).toContain('id="objects"');
    expect(srcDoc).toContain("v_user_orders");
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(screen.queryByLabelText("文档预览")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("<!doctype html>");
    fireEvent.click(screen.getByRole("button", { name: "内嵌预览" }));
    expect(screen.getByTitle("HTML 文档预览")).toBeInTheDocument();

    // DBML：视图标记与对象注释
    fireEvent.click(screen.getByRole("tab", { name: "DBML" }));
    const preview = screen.getByLabelText("文档预览");
    expect(preview).toHaveTextContent("Table users {");
    expect(preview).toHaveTextContent("Ref: orders.user_id > users.id [delete: cascade]");
    expect(preview).toHaveTextContent("// View: v_user_orders");
    expect(preview).toHaveTextContent("// 触发器 trg_orders_audit ON orders");

    // 备注编辑：保存后并入 DBML / Markdown 输出并持久化到 localStorage
    fireEvent.click(screen.getByRole("button", { name: "备注" }));
    expect(screen.getByLabelText("文档备注编辑")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑 orders 备注" }));
    fireEvent.change(screen.getByLabelText("对象备注内容"), { target: { value: "订单主表" } });
    fireEvent.click(screen.getByRole("button", { name: "保存备注" }));
    expect(notify).toHaveBeenCalledWith("已保存「orders」备注");
    expect(loadDatabaseDocNotes("conn-dev", "shop")).toEqual({ "table:orders": "订单主表" });
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("Note: '订单主表'");
    fireEvent.click(screen.getByRole("tab", { name: "Markdown" }));
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("> **备注**：订单主表");
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("## 备注");

    // 清空备注
    fireEvent.click(screen.getByRole("button", { name: "清空备注" }));
    expect(loadDatabaseDocNotes("conn-dev", "shop")).toEqual({});
    expect(screen.getByLabelText("文档预览")).not.toHaveTextContent("订单主表");
    fireEvent.click(screen.getByRole("button", { name: "关闭备注编辑" }));
    expect(screen.queryByLabelText("文档备注编辑")).not.toBeInTheDocument();

    // 下载与复制（以当前 Markdown 为准）
    fireEvent.click(screen.getByRole("button", { name: "下载 Markdown" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clicked.anchor?.download).toBe("oxihelm_docs_dev_mysql_shop.md");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("已下载 Markdown 文档"));

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("v_user_orders"));
    });
    expect(notify).toHaveBeenCalledWith("已复制 Markdown 文档");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = screen.getByRole("dialog", { name: "数据库文档" }).parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop as HTMLElement);
    fireEvent.click(backdrop as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("单表结构读取失败时降级提示并继续生成其余表的文档", async () => {
    vi.spyOn(oxiBridge, "dbDatabaseDocs").mockResolvedValue({
      database: "shop",
      tables: [usersTable],
      objects: [],
      failed: [{ name: "orders", error: "permission denied" }],
    });

    render(
      <DatabaseDocsModal
        connection={conn}
        database="shop"
        onClose={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("1 张表结构读取失败已跳过：orders");
    });
    expect(screen.getByRole("status")).toHaveTextContent("permission denied");
    expect(screen.getByText("1 表")).toBeInTheDocument();
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("| 1 | `users` | 3 | 2 | 0 |");
    expect(screen.getByRole("button", { name: "下载 Markdown" })).toBeEnabled();
  });

  it("内核读取失败时显示错误并支持重试", async () => {
    const docsSpy = vi
      .spyOn(oxiBridge, "dbDatabaseDocs")
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce({
        database: "shop",
        tables: [usersTable],
        objects: [],
        failed: [],
      });

    render(
      <DatabaseDocsModal
        connection={conn}
        database="shop"
        onClose={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("connection lost");
    });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByLabelText("文档预览")).toHaveTextContent("users");
    });
    expect(docsSpy).toHaveBeenCalledTimes(2);
  });
});

describe("DevWorkbench 数据库文档顶栏入口", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("点击顶栏「数据库文档」按钮打开只读弹窗并加载当前库表结构", async () => {
    const execSpy = vi.spyOn(oxiBridge, "dbExecuteQuery");
    vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
      ok: true,
      serverVersion: "MySQL 8.0",
      elapsedMs: 2,
      message: "ok",
    });
    vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
      databases: [
        {
          name: "shop",
          tables: [{ name: "users", tableType: "TABLE", rowEstimate: 1, comment: null }],
        },
      ],
    });
    const docsSpy = vi.spyOn(oxiBridge, "dbDatabaseDocs").mockResolvedValue({
      database: "shop",
      tables: [usersTable],
      objects: [],
      failed: [],
    });
    vi.spyOn(oxiBridge, "dbTableColumnsBulk").mockResolvedValue({
      database: "shop",
      columnsByTable: {},
    });

    render(
      <DevWorkbench
        connections={[conn]}
        selectedConnId={conn.id}
        openRequest={{ connId: conn.id, tick: 1 }}
        onSelectConnection={vi.fn()}
        onOpenNewConnection={vi.fn()}
        onEditConnection={vi.fn()}
        onDeleteConnection={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const toolMenu = await screen.findByRole("button", { name: "工具" });
    expect(toolMenu).toBeInTheDocument();
    fireEvent.click(toolMenu);
    fireEvent.click(await screen.findByRole("menuitem", { name: "数据库文档" }));

    const dialog = await screen.findByRole("dialog", { name: "数据库文档" });
    await waitFor(() => {
      expect(within(dialog).getByLabelText("文档预览")).toHaveTextContent("users");
    });
    expect(docsSpy).toHaveBeenCalledWith({
      connectionId: conn.id,
      database: "shop",
      includeObjects: true,
    });
    // 只读功能：不触发任何 SQL 执行或风控确认
    expect(execSpy).not.toHaveBeenCalled();
  });
});
