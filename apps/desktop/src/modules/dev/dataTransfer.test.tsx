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
    dbTransferData: vi.fn(),
    dbCancelTransfer: vi.fn(),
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
  databases: [
    {
      name: "main",
      tables: [
        { name: "users", tableType: "TABLE" },
        { name: "orders", tableType: "TABLE" },
      ],
    },
  ],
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
    expect(buildSourceSelectSql("HR.EMPLOYEES", "oracle", 100)).toBe('SELECT * FROM "HR"."EMPLOYEES" FETCH FIRST 100 ROWS ONLY');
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
    // 无标注的 0x 文本可能是合法字符串主键/业务值，绝不能猜测为二进制占位符
    expect(findLossyTransferCell([[1, "0xDEADBEEF"]])).toBeNull();
    expect(findLossyTransferCell([["0xAB"]])).toBeNull();
    expect(findLossyTransferCell([["0x"]])).toBeNull();
    expect(findLossyTransferCell([[1, "0x123"]])).toBeNull();
    expect(findLossyTransferCell([[1, "普通 0xABCD 文本"]])).toBeNull();
    for (const [dialect, value] of [
      ["mysql", "<BINARY 4 bytes>"],
      ["postgres", "<NUMERIC 8 bytes>"],
      ["sqlite", "<BLOB 4 bytes>"],
      ["sqlserver", "0xAB...(8 B)"],
      ["sqlserver", "0xDEADBEEF (4 B)"],
      ["sqlserver", "0x (0 B)"],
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

describe("P1-5 DataTransferModal Rust transfer_runner 执行链路", () => {
  const okResult = {
    tables: [{ sourceTable: "users", targetTable: "users_archive", rowsCopied: 2, batches: 1, created: false }],
    totalRows: 2,
    totalBatches: 1,
    elapsedMs: 5,
    message: "传输完成：共写入 2 行（1 张表，1 个事务批次，耗时 5 ms）",
  };

  it("预览采样后一次性风控确认，调用 dbTransferData 并展示进度与结果", async () => {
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
    const progressCalls: string[] = [];
    vi.mocked(oxiBridge.dbTransferData).mockImplementation(async (_input, taskId, onProgress) => {
      progressCalls.push(taskId);
      onProgress?.({
        taskId,
        phase: "copy",
        table: "users_archive",
        tableIndex: 1,
        tableTotal: 1,
        rowsCopied: 2,
        percent: 0,
        message: "表 1/1（users_archive）：已读取 2 行，已提交 2 行",
      });
      return okResult;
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
      expect(screen.getByText(/采样 2 行，展示前 2 行/)).toBeInTheDocument();
      expect(screen.getByText("O'Neil")).toBeInTheDocument();
    });
    expect(oxiBridge.dbExecuteQuery).toHaveBeenCalledWith({
      connectionId: "sqlite-1",
      database: "main",
      sql: 'SELECT * FROM "users" LIMIT 2000',
      confirmed: false,
    });
    // 计划摘要声明流式不限 2000 行
    expect(screen.getByText(/不受 2000 行预览限制/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "sql",
        command: expect.stringContaining('INSERT INTO "users_archive" (col1) VALUES (NULL);'),
        env: "dev",
        targetName: "PG 目标",
        dialect: "postgres",
      });
      expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(1);
      expect(oxiBridge.dbTransferData).toHaveBeenCalledWith(
        {
          sourceConnectionId: "sqlite-1",
          sourceDatabase: "main",
          sourceTables: ["users"],
          targetConnectionId: "pg-1",
          targetDatabase: "analytics",
          targetTables: ["users_archive"],
          mode: "append",
          autoCreate: false,
          batchSize: null,
          confirmed: true,
          confirmPhrase: null,
        },
        expect.stringMatching(/^transfer-/),
        expect.any(Function),
      );
      expect(screen.getByText(okResult.message)).toBeInTheDocument();
      expect(onNotify).toHaveBeenCalledWith(okResult.message);
      expect(progressCalls).toHaveLength(1);
    });
    expect(screen.getByText(/表 1\/1（users_archive） · 已写入 2 行/)).toBeInTheDocument();
    expect(oxiBridge.dbExecuteBatchTx).not.toHaveBeenCalled();
  });

  it("replace 模式显式警示 TRUNCATE 不可回滚，L2 口令确认一次后携带 confirmPhrase 执行", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l2Assessment);
    vi.mocked(oxiBridge.dbTransferData).mockResolvedValue({
      ...okResult,
      tables: [{ sourceTable: "users", targetTable: "users_new", rowsCopied: 205, batches: 2, created: false }],
      totalRows: 205,
      totalBatches: 2,
      message: "传输完成：共写入 205 行（1 张表，2 个事务批次，耗时 9 ms）",
    });
    const onNotify = vi.fn();

    render(<DataTransferModal connections={[sqliteConn, mysqlConn]} onClose={vi.fn()} onNotify={onNotify} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));

    fireEvent.change(screen.getByLabelText("写入模式"), { target: { value: "replace" } });
    expect(screen.getByRole("alert")).toHaveTextContent(TRUNCATE_ROLLBACK_WARNING);
    fireEvent.change(screen.getByLabelText("目标表"), { target: { value: "users_new" } });
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));

    await waitFor(() => expect(screen.getByPlaceholderText("请输入 MySQL 目标")).toBeInTheDocument());
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledTimes(1);
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("TRUNCATE TABLE `analytics`.`users_new`;"),
        dialect: "mysql",
      }),
    );
    expect(oxiBridge.dbTransferData).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("请输入 MySQL 目标"), { target: { value: "MySQL 目标" } });
    fireEvent.click(screen.getByRole("button", { name: "确认解锁并执行高危操作" }));
    await waitFor(() => {
      expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/传输完成：共写入 205 行/)).toBeInTheDocument();
    });
    const [input, taskId, cb] = vi.mocked(oxiBridge.dbTransferData).mock.calls[0];
    expect(input.mode).toBe("replace");
    expect(input.confirmed).toBe(true);
    expect(input.confirmPhrase).toBe("MySQL 目标");
    expect(input.targetTables).toEqual(["users_new"]);
    expect(taskId).toMatch(/^transfer-/);
    expect(typeof cb).toBe("function");
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledTimes(1);
  });

  it("批量源表多选 + 自动建表 + Upsert + 每批行数透传到 dbTransferData", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbTransferData).mockResolvedValue({
      tables: [
        { sourceTable: "users", targetTable: "users", rowsCopied: 1, batches: 1, created: true },
        { sourceTable: "orders", targetTable: "orders", rowsCopied: 1, batches: 1, created: true },
      ],
      totalRows: 2,
      totalBatches: 2,
      elapsedMs: 8,
      message: "传输完成：共写入 2 行（2 张表，2 个事务批次，耗时 8 ms）",
    });
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    render(<DataTransferModal connections={[sqliteConn, sqliteConn]} onClose={vi.fn()} onNotify={vi.fn()} onRequestRisk={onRequestRisk} />);
    await waitFor(() => expect(screen.getByLabelText("源表")).toHaveValue("users"));
    // 目标为 SQLite 支持 Upsert；选择批量源表 users + orders
    const batchSelect = screen.getByLabelText("批量源表") as HTMLSelectElement;
    Array.from(batchSelect.options).forEach((opt) => { opt.selected = opt.value === "users" || opt.value === "orders"; });
    fireEvent.change(batchSelect);
    fireEvent.change(screen.getByLabelText("写入模式"), { target: { value: "upsert" } });
    fireEvent.click(screen.getByLabelText("自动创建目标表"));
    fireEvent.change(screen.getByLabelText("每批行数"), { target: { value: "500" } });
    expect(screen.getByText(/共 2 张表/)).toBeInTheDocument();
    expect(screen.getByText(/Upsert 按主键冲突覆盖/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(1));
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining('ON CONFLICT (col1) DO UPDATE SET col1 = EXCLUDED.col1;'),
      }),
    );
    const [input] = vi.mocked(oxiBridge.dbTransferData).mock.calls[0];
    expect(input.sourceTables).toEqual(["users", "orders"]);
    expect(input.targetTables).toEqual(["users", "orders"]);
    expect(input.mode).toBe("upsert");
    expect(input.autoCreate).toBe(true);
    expect(input.batchSize).toBe(500);
    expect(input.confirmed).toBe(true);
  });

  it("执行失败显示错误并通知；运行中取消调用 dbCancelTransfer 并展示已取消提示", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    let rejectRun: (err: Error) => void = () => {};
    vi.mocked(oxiBridge.dbTransferData).mockImplementation(
      () => new Promise((_resolve, reject) => { rejectRun = reject; }),
    );
    vi.mocked(oxiBridge.dbCancelTransfer).mockResolvedValue(true);
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    const onNotify = vi.fn();
    render(<DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={onNotify} onRequestRisk={onRequestRisk} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));

    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(1));
    const taskId = vi.mocked(oxiBridge.dbTransferData).mock.calls[0][1];

    fireEvent.click(screen.getByRole("button", { name: "取消传输" }));
    expect(oxiBridge.dbCancelTransfer).toHaveBeenCalledWith(taskId);
    await act(async () => {
      rejectRun(new Error("数据传输已取消：已完成 0/1 张表，已提交 0 行"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("数据传输已取消");
      expect(onNotify).toHaveBeenCalledWith("已取消跨连接数据传输");
    });
    expect(screen.queryByRole("button", { name: "取消传输" })).not.toBeInTheDocument();
  });

  it("写入失败明确报错；只读目标禁用按钮；不支持的 Upsert 组合前端拦截", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbTransferData).mockRejectedValue(new Error("UNIQUE constraint failed: users_archive.id"));
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    const onNotify = vi.fn();
    render(<DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={onNotify} onRequestRisk={onRequestRisk} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(screen.getByText(/数据传输失败：UNIQUE constraint failed/)).toBeInTheDocument();
      expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("UNIQUE constraint failed"));
    });
  });

  it("只读目标禁用「传输数据」并附说明；SQL Server 目标 Upsert 被明确拦截", async () => {
    const sqlserverConn = makeConn({ id: "mssql-1", name: "MSSQL 目标", kind: "sqlserver", host: "127.0.0.1", port: 1433, database: "app" });
    const { unmount } = render(<DataTransferModal connections={[sqliteConn, readOnlyMysqlConn]} onClose={vi.fn()} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    const transferBtn = screen.getByRole("button", { name: "传输数据" });
    expect(transferBtn).toBeDisabled();
    expect(transferBtn).toHaveAttribute("title", expect.stringContaining("只读模式"));
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
    unmount();

    render(<DataTransferModal connections={[sqliteConn, sqlserverConn]} onClose={vi.fn()} onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("目标连接")).toHaveValue("mssql-1"));
    fireEvent.change(screen.getByLabelText("写入模式"), { target: { value: "upsert" } });
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(screen.getByText(/Upsert 模式仅支持 MySQL \/ MariaDB \/ PostgreSQL \/ SQLite/)).toBeInTheDocument();
    });
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
  });

  it("StrictMode 双挂载后仍可执行；卸载运行中任务触发取消", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(l1Assessment);
    vi.mocked(oxiBridge.dbTransferData).mockResolvedValue({
      ...okResult,
      tables: [{ sourceTable: "users", targetTable: "users_archive", rowsCopied: 1, batches: 1, created: false }],
      totalRows: 1,
      message: "传输完成：共写入 1 行（1 张表，1 个事务批次，耗时 4 ms）",
    });
    vi.mocked(oxiBridge.dbCancelTransfer).mockResolvedValue(true);
    const onRequestRisk = vi.fn((_req, _assessment, run: (phrase?: string) => Promise<void>) => { void run(); });
    const { unmount } = render(
      <StrictMode>
        <DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={vi.fn()} onRequestRisk={onRequestRisk} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => {
      expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/传输完成：共写入 1 行/)).toBeInTheDocument();
    });
    unmount();

    // 运行中卸载：必须向 Rust 取消任务
    let pendingReject: (err: Error) => void = () => {};
    vi.mocked(oxiBridge.dbTransferData).mockImplementation(
      () => new Promise((_resolve, reject) => { pendingReject = reject; }),
    );
    vi.mocked(oxiBridge.dbCancelTransfer).mockClear();
    const second = render(<DataTransferModal connections={[sqliteConn, pgConn]} onClose={vi.fn()} onNotify={vi.fn()} onRequestRisk={onRequestRisk} />);
    await waitFor(() => expect(screen.getByLabelText("目标表")).toHaveValue("users_archive"));
    fireEvent.click(screen.getByRole("button", { name: "传输数据" }));
    await waitFor(() => expect(oxiBridge.dbTransferData).toHaveBeenCalledTimes(2));
    const taskId = vi.mocked(oxiBridge.dbTransferData).mock.calls[1][1];
    second.unmount();
    expect(oxiBridge.dbCancelTransfer).toHaveBeenCalledWith(taskId);
    await act(async () => {
      pendingReject(new Error("数据传输已取消"));
      await Promise.resolve();
    });
  });
});
