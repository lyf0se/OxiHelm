import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { DevWorkbench } from "../DevWorkbench";
import { DatabaseDocsModal } from "./DatabaseDocsModal";
import {
  buildDatabaseDocFilename,
  buildDbmlDocs,
  buildHtmlDocs,
  buildMarkdownDocs,
  downloadDocFile,
  escapeHtml,
  quoteDbmlIdent,
} from "./databaseDocs";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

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

  it("逐表拉取结构、切换三种格式预览并一键下载与复制", async () => {
    const listSpy = vi.spyOn(oxiBridge, "dbListDatabaseTables").mockResolvedValue([
      { name: "users", tableType: "TABLE" },
      { name: "orders", tableType: "TABLE" },
      { name: "v_users", tableType: "VIEW" },
    ]);
    const structSpy = vi
      .spyOn(oxiBridge, "dbTableStructure")
      .mockImplementation(async (_cid, _db, tableName) =>
        tableName === "users" ? usersTable : ordersTable,
      );
    const notify = vi.fn();
    const onClose = vi.fn();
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

    expect(screen.getByText(/正在逐表读取结构与外键/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText("文档预览")).toHaveTextContent("# 数据库文档 · dev_mysql / shop");
    });
    expect(listSpy).toHaveBeenCalledWith("conn-dev", "shop");
    expect(structSpy).toHaveBeenCalledTimes(2);
    expect(structSpy).toHaveBeenCalledWith("conn-dev", "shop", "users");
    expect(structSpy).toHaveBeenCalledWith("conn-dev", "shop", "orders");
    expect(structSpy).not.toHaveBeenCalledWith("conn-dev", "shop", "v_users");
    expect(screen.getByText("2 表")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "HTML" }));
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("<!doctype html>");
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("href=\"#table-0\"");

    fireEvent.click(screen.getByRole("tab", { name: "DBML" }));
    const preview = screen.getByLabelText("文档预览");
    expect(preview).toHaveTextContent("Table users {");
    expect(preview).toHaveTextContent("Ref: orders.user_id > users.id [delete: cascade]");

    fireEvent.click(screen.getByRole("button", { name: "下载 DBML" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clicked.anchor?.download).toBe("oxihelm_docs_dev_mysql_shop.dbml");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("已下载 DBML 文档"));

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Ref: orders.user_id > users.id"));
    });
    expect(notify).toHaveBeenCalledWith("已复制 DBML 文档");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = screen.getByRole("dialog", { name: "数据库文档" }).parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop as HTMLElement);
    fireEvent.click(backdrop as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("单表结构读取失败时降级提示并继续生成其余表的文档", async () => {
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockResolvedValue([
      { name: "users", tableType: "TABLE" },
      { name: "orders", tableType: "TABLE" },
    ]);
    vi.spyOn(oxiBridge, "dbTableStructure").mockImplementation(async (_cid, _db, tableName) => {
      if (tableName === "orders") throw new Error("permission denied");
      return usersTable;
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
    expect(screen.getByText("1 表")).toBeInTheDocument();
    expect(screen.getByLabelText("文档预览")).toHaveTextContent("| 1 | `users` | 3 | 2 | 0 |");
    expect(screen.getByRole("button", { name: "下载 Markdown" })).toBeEnabled();
  });

  it("库表清单加载失败时显示错误并支持重试", async () => {
    const listSpy = vi
      .spyOn(oxiBridge, "dbListDatabaseTables")
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce([{ name: "users", tableType: "TABLE" }]);
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(usersTable);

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
    expect(listSpy).toHaveBeenCalledTimes(2);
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
    vi.spyOn(oxiBridge, "dbListDatabaseTables").mockResolvedValue([
      { name: "users", tableType: "TABLE" },
    ]);
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(usersTable);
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
    // 只读功能：不触发任何 SQL 执行或风控确认
    expect(execSpy).not.toHaveBeenCalled();
  });
});
