import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataTransferModal } from "./DataTransferModal";
import {
  MAX_TRANSFER_ROWS,
  TRUNCATE_ROLLBACK_WARNING,
  buildClearTargetSql,
  buildSourceSelectSql,
  buildTransferBatches,
  buildTransferInsertSql,
  buildTransferPlanSummary,
  buildTransferRiskCommand,
  chunkTransferRows,
  findLossyTransferCell,
  formatTransferLiteral,
  quoteTransferIdentifier,
} from "./dataTransfer";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbSchemaTree, RiskAssessment } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    dbSchemaTree: vi.fn(),
    dbExecuteQuery: vi.fn(),
    assessCommandRisk: vi.fn(),
    dbExecuteBatchTx: vi.fn(),
  },
}));

function makeConn(overrides: Partial<ConnectionSummary> & { id: string; name: string; kind: ConnectionSummary["kind"] }): ConnectionSummary {
  return {
    env: "dev",
    host: "localhost",
    port: 0,
    username: null,
    database: null,
    color: null,
    notes: null,
    hasSecret: false,
    createdAt: "2026-12-31T00:00:00Z",
    updatedAt: "2026-12-31T00:00:00Z",
    ...overrides,
  };
}

const sqliteConn = makeConn({ id: "sqlite-1", name: "本地 SQLite", kind: "sqlite", host: "D:\\demo.db", database: "main" });
const pgConn = makeConn({ id: "pg-1", name: "PG 目标", kind: "postgres", host: "127.0.0.1", port: 5432, database: "analytics" });
const mysqlConn = makeConn({ id: "mysql-1", name: "MySQL 目标", kind: "mysql", host: "127.0.0.1", port: 3306, database: "app_db" });
const readOnlyMysqlConn = makeConn({ id: "mysql-ro", name: "只读目标", kind: "mysql", host: "127.0.0.1", port: 3306, database: "app_db", readOnly: true });

const sourceSchema: DbSchemaTree = {
  databases: [{ name: "main", tables: [{ name: "users", tableType: "TABLE" }] }],
};
const targetSchema: DbSchemaTree = {
  databases: [{ name: "analytics", tables: [{ name: "users_archive", tableType: "TABLE" }] }],
};

const l1Assessment: RiskAssessment = {
  level: "l1_write_change",
  summary: "数据变更操作（需二次确认）",
  reasons: ["包含数据新增操作（INSERT）"],
  requiresConfirmation: true,
  requiredConfirmPhrase: null,
  detectedActions: ["INSERT"],
};
const l2Assessment: RiskAssessment = {
  ...l1Assessment,
  level: "l2_destructive",
  summary: "高危破坏性操作（红线拦截）",
  requiredConfirmPhrase: "MySQL 目标",
  detectedActions: ["TRUNCATE", "INSERT"],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(oxiBridge.dbSchemaTree).mockImplementation(async (connId) =>
    connId === "sqlite-1" ? sourceSchema : targetSchema,
  );
});

describe("P2 跨连接数据传输纯函数", () => {
  it("buildSourceSelectSql 按各方言安全转义标识符并生成 LIMIT / TOP", () => {
    expect(buildSourceSelectSql("users", "mysql", 500)).toBe("SELECT * FROM `users` LIMIT 500");
    expect(buildSourceSelectSql("shop.orders", "mariadb", 50)).toBe("SELECT * FROM `shop`.`orders` LIMIT 50");
    expect(buildSourceSelectSql("public.users", "postgres", 100)).toBe('SELECT * FROM "public"."users" LIMIT 100');
    expect(buildSourceSelectSql("main.users", "sqlite", 2000)).toBe('SELECT * FROM "main"."users" LIMIT 2000');
    expect(buildSourceSelectSql("analytics.events", "clickhouse", 30)).toBe("SELECT * FROM `analytics`.`events` LIMIT 30");
    expect(buildSourceSelectSql("sales.orders", "sqlserver", 100)).toBe("SELECT TOP 100 * FROM [sales].[orders]");
    expect(buildSourceSelectSql("users; DROP TABLE secrets", "mysql", 10)).toBe("SELECT * FROM `users; DROP TABLE secrets` LIMIT 10");
    expect(buildSourceSelectSql("bad`name", "clickhouse", 10)).toBe("SELECT * FROM `bad``name` LIMIT 10");
    expect(buildSourceSelectSql("bad]name", "sqlserver", 10)).toBe("SELECT TOP 10 * FROM [bad]]name]");
    expect(buildSourceSelectSql("bad\"name", "postgres", 10)).toBe('SELECT * FROM "bad""name" LIMIT 10');
    expect(buildSourceSelectSql("users", "mysql", 99999)).toBe(`SELECT * FROM \`users\` LIMIT ${MAX_TRANSFER_ROWS}`);
    expect(() => buildSourceSelectSql("  ", "mysql", 10)).toThrow();
    expect(() => quoteTransferIdentifier("postgres", "a\0b")).toThrow();
  });

  it("buildTransferInsertSql 支持所有方言的列/表标识符与参数化安全字面量", () => {
    const columns = ["id", "name"];
    const rows = [[1, "Alice"], [2, "Bob"]];
    expect(buildTransferInsertSql("users", columns, { dialect: "mysql", rows }))
      .toBe("INSERT INTO `users` (`id`, `name`) VALUES\n(1, 'Alice'),\n(2, 'Bob')");
    expect(buildTransferInsertSql("public.users", columns, { dialect: "postgres", rows }))
      .toBe('INSERT INTO "public"."users" ("id", "name") VALUES\n(1, \'Alice\'),\n(2, \'Bob\')');
    expect(buildTransferInsertSql("main.users", columns, { dialect: "sqlite", rows }))
      .toBe('INSERT INTO "main"."users" ("id", "name") VALUES\n(1, \'Alice\'),\n(2, \'Bob\')');
    expect(buildTransferInsertSql("dbo.users", columns, { dialect: "sqlserver", rows }))
      .toBe("INSERT INTO [dbo].[users] ([id], [name]) VALUES\n(1, 'Alice'),\n(2, 'Bob')");
    expect(buildTransferInsertSql("analytics.users", columns, { dialect: "clickhouse", rows }))
      .toBe("INSERT INTO `analytics`.`users` (`id`, `name`) VALUES\n(1, 'Alice'),\n(2, 'Bob')");
    expect(buildTransferInsertSql("users", columns, { mysql: rows }))
      .toBe(buildTransferInsertSql("users", columns, { dialect: "mysql", rows }));
  });

  it("严格转义单引号与反斜杠，防注入逃逸", () => {
    const sql = buildTransferInsertSql("users", ["id", "name"], {
      dialect: "mysql",
      rows: [[1, "a' OR '1'='1"], [2, "a\\'; DROP TABLE users; --"], [3, "O'Reilly\\Path"]],
    });
    expect(sql).toContain("(1, 'a'' OR ''1''=''1')");
    expect(sql).toContain("(2, 'a\\\\''; DROP TABLE users; --')");
    expect(sql).toContain("(3, 'O''Reilly\\\\Path')");
    expect(buildTransferInsertSql("users", ["name"], { dialect: "postgres", rows: [["a' OR 1=1 --"]] }))
      .toBe("INSERT INTO `users` (`name`) VALUES\n('a'' OR 1=1 --')".replace(/`/g, '"'));
    expect(formatTransferLiteral("postgres", "a\\b")).toBe("E'a\\\\b'");
    expect(formatTransferLiteral("sqlite", "a\\b")).toBe("'a\\b'");
    expect(quoteTransferIdentifier("mysql", "u`ser;DROP")).toBe("`u``ser;DROP`");
  });

  it("保持 null / 布尔 / 数字 / 日期保真，并拒绝超限与列数不匹配", () => {
    const date = new Date("2026-12-31T08:30:00.000Z");
    const mysqlSql = buildTransferInsertSql("t", ["a", "b", "c", "d", "e"], {
      dialect: "mysql",
      rows: [[null, true, 3.14, date, ""]],
    });
    expect(mysqlSql).toContain("(NULL, 1, 3.14, '2026-12-31T08:30:00.000Z', '')");
    const pgSql = buildTransferInsertSql("t", ["a", "b", "c"], {
      dialect: "postgres",
      rows: [[null, false, 0]],
    });
    expect(pgSql).toContain("(NULL, FALSE, 0)");
    expect(formatTransferLiteral("sqlite", true)).toBe("TRUE");
    expect(formatTransferLiteral("sqlserver", false)).toBe("0");
    expect(formatTransferLiteral("mysql", Number.POSITIVE_INFINITY)).toBe("NULL");

    const maxRows = Array.from({ length: MAX_TRANSFER_ROWS }, (_, i) => [i]);
    expect(buildTransferInsertSql("t", ["id"], { dialect: "sqlite", rows: maxRows }).split("),\n(").length)
      .toBe(MAX_TRANSFER_ROWS);
    expect(() => buildTransferInsertSql("t", ["id"], { dialect: "sqlite", rows: [...maxRows, [MAX_TRANSFER_ROWS]] }))
      .toThrow(/最多 2000 行/);
    expect(() => chunkTransferRows([...maxRows, [MAX_TRANSFER_ROWS]])).toThrow(/最多 2000 行/);
    expect(() => buildTransferInsertSql("t", ["id", "name"], { dialect: "sqlite", rows: [[1]] }))
      .toThrow(/字段数/);
    expect(() => buildTransferInsertSql("t", [], { dialect: "sqlite", rows: [[1]] })).toThrow(/列不能为空/);
    expect(() => buildTransferInsertSql("t", ["id"], { dialect: "sqlite", rows: [] })).toThrow(/没有可写入/);
  });

  it("清空语句与计划摘要、分批切分符合预期", () => {
    expect(buildClearTargetSql("users", "sqlite")).toBe('DELETE FROM "users"');
    expect(buildClearTargetSql("users", "mysql")).toBe("TRUNCATE TABLE `users`");
    expect(chunkTransferRows(Array.from({ length: 205 }, (_, i) => [i])).map((b) => b.length)).toEqual([200, 5]);
    const summary = buildTransferPlanSummary(
      { connectionName: "本地 SQLite", database: "main", table: "users" },
      { connectionName: "PG 目标", database: "analytics", table: "users_archive", mode: "replace" },
      205,
    );
    expect(summary).toContain("本地 SQLite/main.users → PG 目标/analytics.users_archive");
    expect(summary).toContain("共 205 行");
    expect(summary).toContain("分 3 个执行步骤");
    expect(summary).toContain("先清空目标表（TRUNCATE/DELETE 独立为第 1 步且不可回滚）再写入");
    expect(summary).toContain("一次性完成服务端 L1/L2 风控确认");
  });

  it("P0-7 replace 模式把清空语句独立为第 1 步，且总风控命令覆盖全部步骤", () => {
    const rows = Array.from({ length: 205 }, (_, i) => [i + 1, `u${i + 1}`]);
    const batches = buildTransferBatches("users_new", ["id", "name"], { dialect: "mysql", rows }, "replace");
    expect(batches).toHaveLength(3);
    expect(batches[0]).toEqual(["TRUNCATE TABLE `users_new`"]);
    expect(batches[1]).toHaveLength(1);
    expect(batches[1][0].split("),\n(")).toHaveLength(200);
    expect(batches[2][0].split("),\n(")).toHaveLength(5);
    // TRUNCATE 绝不与 INSERT 混在同一事务批次
    // （若混批，MySQL 的隐式提交会让回滚保护失效）
    expect(batches[0][0]).not.toContain("INSERT");

    const appendBatches = buildTransferBatches("users_new", ["id", "name"], { dialect: "mysql", rows }, "append");
    expect(appendBatches).toHaveLength(2);
    expect(appendBatches.every((b) => b.length === 1 && b[0].startsWith("INSERT"))).toBe(true);

    const riskCmd = buildTransferRiskCommand(batches);
    expect(riskCmd).toContain("TRUNCATE TABLE `users_new`");
    expect(riskCmd.match(/INSERT INTO/g)?.length).toBe(2);
  });

  it("P0-7 BLOB / 大数占位符保真：覆盖 MySQL/PG/SQLite/MSSQL 全部驱动占位格式，拒绝生成 SQL", () => {
    expect(findLossyTransferCell([[1, "ok"], [2, "<BINARY 16 bytes>"]])).toEqual({
      row: 1,
      column: 1,
      value: "<BINARY 16 bytes>",
    });
    expect(findLossyTransferCell([[1, "ok"]])).toBeNull();
    // SQLite 实际输出 <BLOB N bytes>，SQLite 多语句会话输出 <BLOB NB>
    expect(findLossyTransferCell([[1, "<BLOB 4 bytes>"]])).toEqual({
      row: 0,
      column: 1,
      value: "<BLOB 4 bytes>",
    });
    expect(findLossyTransferCell([["<BLOB 4B>"]])).not.toBeNull();
    // SQL Server 大二进制输出 0x... (N B)，小二进制 / 空二进制统一带 (N B) 标注
    expect(findLossyTransferCell([[1, "0xDEADBEEF... (64 B)"]])).toEqual({
      row: 0,
      column: 1,
      value: "0xDEADBEEF... (64 B)",
    });
    expect(findLossyTransferCell([[1, "0xDEADBEEF (4 B)"]])).toEqual({
      row: 0,
      column: 1,
      value: "0xDEADBEEF (4 B)",
    });
    expect(findLossyTransferCell([["0x (0 B)"]])).toEqual({
      row: 0,
      column: 0,
      value: "0x (0 B)",
    });
    // 兼容旧版 SQL Server 无标注小二进制输出（大写偶数字节 hex 与空 0x）
    expect(findLossyTransferCell([[1, "0xDEADBEEF"]])).toEqual({
      row: 0,
      column: 1,
      value: "0xDEADBEEF",
    });
    expect(findLossyTransferCell([["0x"]])).toEqual({ row: 0, column: 0, value: "0x" });
    // 非偶数字节的普通文本不被误判为二进制占位符
    expect(findLossyTransferCell([[1, "0x123"]])).toBeNull();
    expect(findLossyTransferCell([[1, "普通 0xABCD 文本"]])).toBeNull();
    for (const [dialect, value] of [
      ["mysql", "<BINARY 4 bytes>"],
      ["postgres", "<NUMERIC 8 bytes>"],
      ["sqlite", "<BLOB 4 bytes>"],
      ["sqlserver", "0xAB...(8 B)"],
      ["sqlserver", "0xDEADBEEF (4 B)"],
      ["sqlserver", "0x (0 B)"],
      ["sqlserver", "0xDEADBEEF"],
      ["sqlserver", "0x"],
    ] as const) {
      expect(() => formatTransferLiteral(dialect, value)).toThrow(/占位符/);
      expect(() =>
        buildTransferBatches("t", ["id", "blob"], { dialect, rows: [[1, value]] }, "append"),
      ).toThrow(/第 1 行第 2 列.*占位符/);
    }
    expect(() =>
      buildTransferBatches("t", ["id", "blob"], { dialect: "mysql", rows: [[1, "<BINARY 4 bytes>"]] }, "append"),
    ).toThrow(/<BINARY 4 bytes>/);
  });
});

describe("P2 DataTransferModal 预览 → 生成 → 风控确认 → 批量执行", () => {
  it("完整交互：预览前 10 行、生成 INSERT、一次性风控确认后执行并复制 SQL", async () => {
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name", "score", "active"],
      rows: [
        [1, "Alice", 9.5, true],
        [2, "O'Neil", null, false],
      ],
      affectedRows: 0,
      elapsedMs: 4,
      truncated: false,
      message: "ok",
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbExecuteBatchTx).mockResolvedValue({
      executedCount: 1, totalAffectedRows: 2, elapsedMs: 5, message: "ok",
    });
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => {
      void run();
    });
    const onNotify = vi.fn();

    render(
      <DataTransferModal
        connections={[sqliteConn, pgConn]}
        onClose={vi.fn()}
        onNotify={onNotify}
        onRequestRisk={onRequestRisk}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("源表")).toHaveValue("users");
      expect(screen.getByLabelText("目标表")).toHaveValue("users_archive");
    });

    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => {
      expect(screen.getByText(/共 2 行，展示前 2 行/)).toBeInTheDocument();
      expect(screen.getByText("O'Neil")).toBeInTheDocument();
      expect(screen.getByText("NULL")).toBeInTheDocument();
    });
    expect(oxiBridge.dbExecuteQuery).toHaveBeenCalledWith({
      connectionId: "sqlite-1",
      database: "main",
      sql: 'SELECT * FROM "users" LIMIT 2000',
      confirmed: false,
    });

    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    expect(screen.getByText(/影响行数：2 行/)).toBeInTheDocument();
    expect(screen.getByText(/INSERT INTO "users_archive" \("id", "name", "score", "active"\) VALUES/)).toBeInTheDocument();
    expect(screen.getByText(/\(1, 'Alice', 9\.5, TRUE\),\s*\(2, 'O''Neil', NULL, FALSE\);/)).toBeInTheDocument();
    expect(screen.getByText(/传输计划：/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy SQL" }));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("已复制同步 SQL，可人工审阅"));

    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "sql",
        command: expect.stringContaining('INSERT INTO "users_archive"'),
        env: "dev",
        targetName: "PG 目标",
        dialect: "postgres",
      });
      expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledWith({
        connectionId: "pg-1",
        database: "analytics",
        statements: [expect.stringContaining('INSERT INTO "users_archive"')],
        confirmed: true,
        confirmPhrase: null,
      });
      expect(screen.getByText(/传输完成：共写入 2 行（1 步），全部经一次性风控确认/)).toBeInTheDocument();
    });
  });

  it("P0-7 205 行 replace 模式仅弹 1 次 L2 确认，清空独立为第 1 步并显式提示不可回滚", async () => {
    const rows = Array.from({ length: 205 }, (_, i) => [i + 1, `user_${i + 1}`]);
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name"], rows, affectedRows: 0, elapsedMs: 6, truncated: false, message: "ok",
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l2Assessment);
    vi.mocked(oxiBridge.dbExecuteBatchTx)
      .mockResolvedValueOnce({ executedCount: 1, totalAffectedRows: 0, elapsedMs: 3, message: "truncated" })
      .mockResolvedValueOnce({ executedCount: 1, totalAffectedRows: 200, elapsedMs: 9, message: "ok" })
      .mockResolvedValueOnce({ executedCount: 1, totalAffectedRows: 5, elapsedMs: 4, message: "ok" });
    const onNotify = vi.fn();

    render(<DataTransferModal connections={[sqliteConn, mysqlConn]} onClose={vi.fn()} onNotify={onNotify} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));

    fireEvent.change(screen.getByLabelText("写入模式"), { target: { value: "replace" } });
    // 选中 replace 后立即显式警示 TRUNCATE/DELETE 不可回滚
    expect(screen.getByRole("alert")).toHaveTextContent(TRUNCATE_ROLLBACK_WARNING);
    fireEvent.change(screen.getByLabelText("目标表"), { target: { value: "users_new" } });
    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => expect(screen.getByText(/共 205 行，展示前 10 行/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    expect(screen.getByText(/TRUNCATE TABLE `users_new`/)).toBeInTheDocument();
    expect(screen.getByText(/影响行数：205 行 · 3 个执行步骤/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    // 整个传输（含 TRUNCATE 与全部 INSERT 批次）只评估一次、只弹一次 L2 口令确认
    await waitFor(() => expect(screen.getByPlaceholderText("请输入 MySQL 目标")).toBeInTheDocument());
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledTimes(1);
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("TRUNCATE TABLE `users_new`"),
        dialect: "mysql",
      }),
    );
    expect(oxiBridge.dbExecuteBatchTx).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("请输入 MySQL 目标"), { target: { value: "MySQL 目标" } });
    fireEvent.click(screen.getByRole("button", { name: "确认解锁并执行高危操作" }));
    await waitFor(() => {
      expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledTimes(3);
      expect(screen.getByText(/传输完成：共写入 205 行（3 步），全部经一次性风控确认/)).toBeInTheDocument();
    });
    const calls = vi.mocked(oxiBridge.dbExecuteBatchTx).mock.calls.map((c) => c[0]);
    // 第 1 步：仅 TRUNCATE 独立执行（不可回滚）
    expect(calls[0].statements).toEqual(["TRUNCATE TABLE `users_new`"]);
    expect(calls[0].confirmPhrase).toBe("MySQL 目标");
    // 第 2/3 步：每批 ≤200 行 INSERT，复用同一次确认口令，不再弹窗
    expect(calls[1].statements).toHaveLength(1);
    expect(calls[1].statements[0]).toContain("INSERT INTO `users_new`");
    expect(calls[1].statements[0].split("),\n(")).toHaveLength(200);
    expect(calls[2].statements[0].split("),\n(")).toHaveLength(5);
    expect(calls[1].confirmPhrase).toBe("MySQL 目标");
    expect(screen.queryByPlaceholderText("请输入 MySQL 目标")).not.toBeInTheDocument();
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledTimes(1);
  });

  it("某一批失败立即停止并报告错误，不再提交后续批次", async () => {
    const rows = Array.from({ length: 210 }, (_, i) => [i + 1, `v${i + 1}`]);
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name"], rows, affectedRows: 0, elapsedMs: 3, truncated: false, message: "ok",
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbExecuteBatchTx)
      .mockResolvedValueOnce({ executedCount: 1, totalAffectedRows: 200, elapsedMs: 7, message: "ok" })
      .mockRejectedValueOnce(new Error("UNIQUE constraint failed: users_archive.id"));

    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    const onNotify = vi.fn();
    render(
      <DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={onNotify} onRequestRisk={onRequestRisk} />,
    );
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));

    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => expect(screen.getByText(/共 210 行，展示前 10 行/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));

    await waitFor(() => {
      expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/第 2\/2 步执行失败，已停止：UNIQUE constraint failed/)).toBeInTheDocument();
      expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("已停止"));
    });
    expect(onRequestRisk).toHaveBeenCalledTimes(1);
  });

  it("P0-7 传输中途卸载弹窗会触发取消，不再继续提交后续批次", async () => {
    const rows = Array.from({ length: 205 }, (_, i) => [i + 1, `u${i + 1}`]);
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name"], rows, affectedRows: 0, elapsedMs: 3, truncated: false, message: "ok",
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    let resolveFirst: (value: { executedCount: number; totalAffectedRows: number; elapsedMs: number; message: string }) => void = () => {};
    vi.mocked(oxiBridge.dbExecuteBatchTx).mockImplementation(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    const { unmount } = render(
      <DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={vi.fn()} onRequestRisk={onRequestRisk} />,
    );
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => expect(screen.getByText(/共 205 行，展示前 10 行/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => {
      resolveFirst({ executedCount: 1, totalAffectedRows: 200, elapsedMs: 2, message: "ok" });
      await Promise.resolve();
    });
    // 卸载后即使首批次返回，也不得继续提交第 2 批（205 行应为 2 批）
    expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledTimes(1);
  });

  it("P2 StrictMode 双重挂载后传输仍能正常执行（mountedRef 在二次 setup 恢复为 true）", async () => {
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name"], rows: [[1, "alice"]], affectedRows: 0, elapsedMs: 3, truncated: false, message: "ok",
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbExecuteBatchTx).mockResolvedValue({
      executedCount: 1, totalAffectedRows: 1, elapsedMs: 4, message: "ok",
    });
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    render(
      <StrictMode>
        <DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={vi.fn()} onRequestRisk={onRequestRisk} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => expect(screen.getByText(/共 1 行，展示前 1 行/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(oxiBridge.dbExecuteBatchTx).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/传输完成：共写入 1 行（1 步）/)).toBeInTheDocument();
    });
  });

  it("P0-12 目标连接为只读时禁用「传输数据」按钮并附 Tooltip 说明", async () => {
    vi.mocked(oxiBridge.dbExecuteQuery).mockResolvedValue({
      columns: ["id", "name"], rows: [[1, "a"]], affectedRows: 0, elapsedMs: 3, truncated: false, message: "ok",
    });
    render(<DataTransferModal connections={[sqliteConn, readOnlyMysqlConn]} onClose={vi.fn()} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "预览源数据" }));
    await waitFor(() => expect(screen.getByText(/共 1 行，展示前 1 行/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "生成同步 SQL" }));
    const transferBtn = screen.getByRole("button", { name: "传输数据" });
    expect(transferBtn).toBeDisabled();
    expect(transferBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
  });
});
