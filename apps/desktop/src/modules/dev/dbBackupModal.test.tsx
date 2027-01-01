import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DbBackupModal } from "./DbBackupModal";
import { oxiBridge } from "../../lib/bridge";
import type { DbBackupJob } from "../../types/backup";
import type { ConnectionSummary } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    dbListBackupJobs: vi.fn(),
    dbSaveBackupJob: vi.fn(),
    dbDeleteBackupJob: vi.fn(),
    dbRunBackupJobNow: vi.fn(),
    dbRestoreSqlBackup: vi.fn(),
    dbRestoreSqlBackupTables: vi.fn(),
    dbCancelSqlIo: vi.fn(),
    assessCommandRisk: vi.fn(),
    pickDirectory: vi.fn(),
    pickOpenFile: vi.fn(),
    pickSaveFile: vi.fn(),
  },
}));

function makeConn(
  overrides: Partial<ConnectionSummary> & { id: string; name: string; kind: ConnectionSummary["kind"] },
): ConnectionSummary {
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

const mysqlConn = makeConn({ id: "mysql-1", name: "MySQL 业务库", kind: "mysql", port: 3306 });
const sqliteConn = makeConn({ id: "sqlite-1", name: "SQLite 本地库", kind: "sqlite", host: "D:\\demo.db" });
const redisConn = makeConn({ id: "redis-1", name: "Redis 缓存", kind: "redis", port: 6379 });
const mongoConn = makeConn({ id: "mongo-1", name: "Mongo 文档库", kind: "mongodb", port: 27017 });
const readOnlyConn = makeConn({ id: "ro-1", name: "只读分析库", kind: "postgres", port: 5432, readOnly: true });
const sqlserverConn = makeConn({ id: "mssql-1", name: "SQL Server 业务库", kind: "sqlserver", port: 1433 });
const oracleConn = makeConn({ id: "oracle-1", name: "Oracle 业务库", kind: "oracle", port: 1521 });

function makeJob(overrides: Partial<DbBackupJob> = {}): DbBackupJob {
  return {
    id: "job_1",
    name: "每日备份",
    connectionId: "mysql-1",
    database: "app",
    intervalHours: 24,
    outputDir: "D:\\backups",
    retentionCount: 7,
    enabled: true,
    lastRunAt: "2026-12-31T00:00:00Z",
    nextRunAt: "2027-01-01T00:00:00Z",
    lastStatus: "ok",
    recentRuns: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(oxiBridge.dbListBackupJobs).mockResolvedValue([]);
  vi.mocked(oxiBridge.pickDirectory).mockResolvedValue(null);
});

describe("P0-8 DbBackupModal 原生目录选择 / 引擎白名单 / 失败告警", () => {
  it("按能力白名单仅展示支持备份的引擎，并用原生目录选择器选中空目录", async () => {
    vi.mocked(oxiBridge.pickDirectory).mockResolvedValue("D:\\empty-backup-dir");
    render(
      <DbBackupModal
        connections={[mysqlConn, redisConn, mongoConn, sqliteConn]}
        onClose={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());

    const targetSelect = screen.getByLabelText("备份目标连接") as HTMLSelectElement;
    const optionTexts = Array.from(targetSelect.options).map((o) => o.textContent ?? "");
    expect(optionTexts.some((t) => t.includes("MySQL 业务库"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("SQLite 本地库"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("Redis"))).toBe(false);
    expect(optionTexts.some((t) => t.includes("Mongo"))).toBe(false);

    const restoreSelect = screen.getByLabelText("恢复目标连接") as HTMLSelectElement;
    const restoreTexts = Array.from(restoreSelect.options).map((o) => o.textContent ?? "");
    expect(restoreTexts.some((t) => t.includes("Redis") || t.includes("Mongo"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    await waitFor(() => {
      expect(oxiBridge.pickDirectory).toHaveBeenCalledWith({
        title: "选择备份保存目录",
        initialDir: null,
      });
      expect(screen.getByLabelText("备份保存目录")).toHaveValue("D:\\empty-backup-dir");
    });
    // 不再调用文件选择器 + 正则裁文件名
    expect(oxiBridge.pickOpenFile).not.toHaveBeenCalled();
  });

  it("展示最近失败任务告警，且立即备份失败时同时通知并保留错误提示", async () => {
    vi.mocked(oxiBridge.dbListBackupJobs).mockResolvedValue([
      makeJob({
        lastStatus: "error",
        recentRuns: [
          {
            ranAt: "2026-12-31T00:00:00Z",
            filePath: "",
            success: false,
            message: "备份失败: 连接超时",
            elapsedMs: 10,
          },
        ],
      }),
    ]);
    vi.mocked(oxiBridge.dbRunBackupJobNow).mockRejectedValue(new Error("磁盘空间不足"));
    const onNotify = vi.fn();
    render(
      <DbBackupModal connections={[mysqlConn]} onClose={vi.fn()} onNotify={onNotify} />,
    );

    await waitFor(() => {
      expect(screen.getByText(/最近有 1 个定时备份任务失败/)).toBeInTheDocument();
      expect(screen.getByText(/每日备份：备份失败: 连接超时/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "立即备份" }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith("备份失败：磁盘空间不足");
      expect(screen.getByText("磁盘空间不足")).toBeInTheDocument();
    });
  });

  it("只读连接不可作为恢复目标，恢复前即被前端拦截", async () => {
    render(
      <DbBackupModal
        connections={[readOnlyConn, mysqlConn]}
        onClose={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("备份 SQL 文件路径"), {
      target: { value: "D:\\backups\\dump.sql" },
    });
    fireEvent.change(screen.getByLabelText("恢复目标连接"), { target: { value: "ro-1" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("只读模式");
    });
    expect(oxiBridge.assessCommandRisk).not.toHaveBeenCalled();
    expect(oxiBridge.dbRestoreSqlBackup).not.toHaveBeenCalled();
  });
});

describe("P1-6 定时备份调度方式（hourly / daily / weekly + 时区）", () => {
  it("选择每周定时后保存，载荷携带调度字段；非法时区被前端校验拦截", async () => {
    vi.mocked(oxiBridge.dbSaveBackupJob).mockResolvedValue(makeJob());
    render(
      <DbBackupModal connections={[mysqlConn]} onClose={vi.fn()} onNotify={vi.fn()} />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("备份任务名称"), { target: { value: "每周归档" } });
    fireEvent.change(screen.getByLabelText("备份保存目录"), { target: { value: "D:\\backups" } });
    fireEvent.change(screen.getByLabelText("调度方式"), { target: { value: "weekly" } });
    fireEvent.change(screen.getByLabelText("执行时间"), { target: { value: "03:30" } });
    fireEvent.change(screen.getByLabelText("执行星期"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("时区"), { target: { value: "BadZone" } });
    fireEvent.click(screen.getByRole("button", { name: "添加定时任务" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("不受支持");
    });
    expect(oxiBridge.dbSaveBackupJob).not.toHaveBeenCalled();

    // IANA 时区名（含夏令时规则）现已被接受并随载荷保存
    fireEvent.change(screen.getByLabelText("时区"), { target: { value: "Asia/Shanghai" } });
    await waitFor(() => expect(screen.getByLabelText("时区")).toHaveValue("Asia/Shanghai"));
    fireEvent.click(screen.getByRole("button", { name: "添加定时任务" }));
    await waitFor(() => {
      expect(oxiBridge.dbSaveBackupJob).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "每周归档",
          intervalHours: 24,
          scheduleKind: "weekly",
          timeOfDay: "03:30",
          weekday: 5,
          timezone: "Asia/Shanghai",
        }),
      );
    });
  });

  it("展示任务调度文案：旧 interval 任务与 daily/weekly 任务", async () => {
    vi.mocked(oxiBridge.dbListBackupJobs).mockResolvedValue([
      makeJob({ id: "j-interval", name: "旧任务" }),
      makeJob({
        id: "j-daily",
        name: "每日任务",
        scheduleKind: "daily",
        timeOfDay: "02:00",
        timezone: "UTC",
      }),
      makeJob({
        id: "j-weekly",
        name: "每周任务",
        scheduleKind: "weekly",
        timeOfDay: "23:00",
        weekday: 6,
        timezone: "UTC+08:00",
      }),
    ]);
    render(
      <DbBackupModal connections={[mysqlConn]} onClose={vi.fn()} onNotify={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByText(/每 24 小时 · 保留 7 份/)).toBeInTheDocument();
      expect(screen.getByText(/每天 02:00（UTC） · 保留 7 份/)).toBeInTheDocument();
      expect(screen.getByText(/每周六 23:00（UTC\+08:00） · 保留 7 份/)).toBeInTheDocument();
    });
  });
});

describe("P1-6 按表恢复 SQL 备份", () => {
  it("填写表名后走按表恢复接口并透传表列表；留空仍走整库恢复", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l0_read_only",
      summary: "只读导入评估",
      reasons: [],
      requiresConfirmation: false,
      requiredConfirmPhrase: null,
      detectedActions: ["IMPORT"],
    });
    vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mockResolvedValue({
      executedCount: 4,
      failedCount: 0,
      totalAffectedRows: 3,
      elapsedMs: 5,
      errors: [],
      message: "已按表恢复 2 张表",
    });
    vi.mocked(oxiBridge.dbRestoreSqlBackup).mockResolvedValue({
      executedCount: 1,
      failedCount: 0,
      totalAffectedRows: 1,
      elapsedMs: 5,
      errors: [],
      message: "整库恢复完成",
    });
    const onNotify = vi.fn();
    render(
      <DbBackupModal connections={[mysqlConn]} onClose={vi.fn()} onNotify={onNotify} />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("备份 SQL 文件路径"), {
      target: { value: "D:\\backups\\dump.sql" },
    });
    fireEvent.change(screen.getByLabelText("按表恢复表名"), {
      target: { value: "orders, users;logs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => {
      expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "mysql-1",
          filePath: "D:\\backups\\dump.sql",
          tables: ["orders", "users", "logs"],
          confirmed: true,
          confirmPhrase: null,
        }),
        expect.any(String),
        expect.any(Function),
      );
    });
    expect(oxiBridge.dbRestoreSqlBackup).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenCalledWith("恢复完成：已按表恢复 2 张表");
    // 风控预览命令与整库恢复一致（不得追加 TABLES 后缀，避免后端把后缀当路径误判等级）
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "sql",
        command: "IMPORT SQL FILE D:\\backups\\dump.sql",
        dialect: "mysql",
      }),
    );

    fireEvent.change(screen.getByLabelText("按表恢复表名"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => expect(oxiBridge.dbRestoreSqlBackup).toHaveBeenCalled());
    expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalledTimes(1);
  });

  it("L2 口令确认后透传给按表恢复接口，且不支持引擎禁用表名输入并回退整库恢复", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l2_destructive",
      summary: "包含高危 DROP 语句",
      reasons: ["DROP TABLE"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "MySQL 业务库",
      detectedActions: ["DROP"],
    });
    vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mockResolvedValue({
      executedCount: 3,
      failedCount: 0,
      totalAffectedRows: 2,
      elapsedMs: 5,
      errors: [],
      message: "已按表恢复 1 张表",
    });
    vi.mocked(oxiBridge.dbRestoreSqlBackup).mockResolvedValue({
      executedCount: 1,
      failedCount: 0,
      totalAffectedRows: 1,
      elapsedMs: 5,
      errors: [],
      message: "整库恢复完成",
    });
    const onRequestRisk = vi.fn(
      (
        _req: unknown,
        _assessment: unknown,
        run: (phrase?: string) => Promise<void>,
      ): void => {
        void run("MySQL 业务库");
      },
    );
    render(
      <DbBackupModal
        connections={[mysqlConn, sqlserverConn, oracleConn]}
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onRequestRisk={onRequestRisk}
      />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("备份 SQL 文件路径"), {
      target: { value: "/tmp/backup.sql" },
    });
    fireEvent.change(screen.getByLabelText("按表恢复表名"), {
      target: { value: "orders" },
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => {
      expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalledWith(
        expect.objectContaining({ tables: ["orders"], confirmPhrase: "MySQL 业务库" }),
        expect.any(String),
        expect.any(Function),
      );
    });
    expect(onRequestRisk).toHaveBeenCalledTimes(1);
    expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith(
      expect.objectContaining({ command: "IMPORT SQL FILE /tmp/backup.sql" }),
    );

    // SQL Server 现已支持按表恢复：表名输入保持可用
    fireEvent.change(screen.getByLabelText("恢复目标连接"), { target: { value: "mssql-1" } });
    expect(screen.getByLabelText("按表恢复表名")).not.toBeDisabled();

    // 切换到不支持按表恢复的 Oracle：表名输入禁用，且即使残留表名也只做整库恢复
    fireEvent.change(screen.getByLabelText("恢复目标连接"), { target: { value: "oracle-1" } });
    expect(screen.getByLabelText("按表恢复表名")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => expect(oxiBridge.dbRestoreSqlBackup).toHaveBeenCalled());
    expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalledTimes(1);
    expect(vi.mocked(oxiBridge.dbRestoreSqlBackup).mock.calls[0][0]).toMatchObject({
      connectionId: "oracle-1",
    });
  });
});

describe("P1-6 按表恢复进度与取消（复审非阻断项）", () => {
  it("按表恢复订阅进度并展示进度条，取消按钮调用 db_cancel_sql_io", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l0_read_only",
      summary: "只读导入评估",
      reasons: [],
      requiresConfirmation: false,
      requiredConfirmPhrase: null,
      detectedActions: ["IMPORT"],
    });
    let progressCb: ((p: { taskId: string; phase: string; current: number; total: number; currentItem: string; message: string }) => void) | undefined;
    let resolveRestore: (value: {
      executedCount: number;
      failedCount: number;
      totalAffectedRows: number;
      elapsedMs: number;
      errors: string[];
      message: string;
    }) => void = () => {};
    vi.mocked(oxiBridge.dbCancelSqlIo).mockResolvedValue(true);
    vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mockImplementation((_input, _taskId, onProgress) => {
      progressCb = onProgress as typeof progressCb;
      return new Promise((resolve) => {
        resolveRestore = resolve;
      });
    });
    render(
      <DbBackupModal connections={[mysqlConn]} onClose={vi.fn()} onNotify={vi.fn()} />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("备份 SQL 文件路径"), {
      target: { value: "/tmp/backup.sql" },
    });
    fireEvent.change(screen.getByLabelText("按表恢复表名"), {
      target: { value: "orders" },
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalled());

    const [inputArg, taskIdArg] = vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mock.calls[0];
    expect(taskIdArg).toEqual(expect.any(String));
    expect(inputArg.taskId).toBe(taskIdArg);
    await act(async () => {
      progressCb?.({
        taskId: taskIdArg as string,
        phase: "table_restore",
        current: 3,
        total: 9,
        currentItem: "orders",
        message: "正在筛选 orders",
      });
    });
    expect(await screen.findByRole("status")).toHaveTextContent("正在筛选 orders");
    expect(screen.getByText("3/9")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消按表恢复" }));
    await waitFor(() => expect(oxiBridge.dbCancelSqlIo).toHaveBeenCalledWith(taskIdArg));

    await act(async () => {
      resolveRestore({
        executedCount: 1,
        failedCount: 0,
        totalAffectedRows: 0,
        elapsedMs: 1,
        errors: [],
        message: "已取消",
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });
});

describe("复审2：L1/L2 风控确认路径的恢复运行态、进度与取消", () => {
  it("确认弹窗确认后恢复 restoreRunning：进度条与取消按钮可见且恢复按钮禁用防重复提交", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l2_destructive",
      summary: "高危导入含 DROP",
      reasons: ["DROP TABLE"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "MySQL 业务库",
      detectedActions: ["IMPORT", "DROP"],
    });
    let progressCb:
      | ((p: { taskId: string; phase: string; current: number; total: number; currentItem: string; message: string }) => void)
      | undefined;
    let resolveRestore: (value: {
      executedCount: number;
      failedCount: number;
      totalAffectedRows: number;
      elapsedMs: number;
      errors: string[];
      message: string;
    }) => void = () => {};
    vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mockImplementation((_input, _taskId, onProgress) => {
      progressCb = onProgress as typeof progressCb;
      return new Promise((resolve) => {
        resolveRestore = resolve;
      });
    });
    const onRequestRisk = vi.fn();
    const onNotify = vi.fn();
    render(
      <DbBackupModal
        connections={[mysqlConn]}
        onClose={vi.fn()}
        onNotify={onNotify}
        onRequestRisk={onRequestRisk}
      />,
    );
    await waitFor(() => expect(oxiBridge.dbListBackupJobs).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("备份 SQL 文件路径"), {
      target: { value: "/tmp/drop-backup.sql" },
    });
    fireEvent.change(screen.getByLabelText("按表恢复表名"), {
      target: { value: "orders" },
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复备份" }));
    await waitFor(() => expect(onRequestRisk).toHaveBeenCalledTimes(1));

    // 弹窗等待用户确认期间尚未开始恢复：交给 onRequestRisk 的 run 回调在确认后调用
    const [, , run] = onRequestRisk.mock.calls[0] as [
      unknown,
      unknown,
      (phrase?: string) => Promise<void>,
    ];
    expect(oxiBridge.dbRestoreSqlBackupTables).not.toHaveBeenCalled();
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = run("MySQL 业务库");
    });
    await waitFor(() => expect(oxiBridge.dbRestoreSqlBackupTables).toHaveBeenCalled());
    // run() 恢复运行态：按钮禁用显示「恢复中...」，取消按钮可见
    expect(screen.getByRole("button", { name: "恢复中..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消按表恢复" })).toBeInTheDocument();

    const [inputArg, taskIdArg] = vi.mocked(oxiBridge.dbRestoreSqlBackupTables).mock.calls[0];
    expect(inputArg.confirmPhrase).toBe("MySQL 业务库");
    await act(async () => {
      progressCb?.({
        taskId: taskIdArg as string,
        phase: "import",
        current: 4,
        total: 8,
        currentItem: "orders",
        message: "正在导入 orders",
      });
    });
    expect(await screen.findByRole("status")).toHaveTextContent("正在导入 orders");
    expect(screen.getByText("4/8")).toBeInTheDocument();

    await act(async () => {
      resolveRestore({
        executedCount: 3,
        failedCount: 0,
        totalAffectedRows: 2,
        elapsedMs: 5,
        errors: [],
        message: "已按表恢复 1 张表",
      });
      await pending;
    });
    await waitFor(() => {
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "恢复备份" })).not.toBeDisabled();
    expect(onNotify).toHaveBeenCalledWith("恢复完成：已按表恢复 1 张表");
  });
});
