import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import {
  clickTopNav,
  mocks,
  resetE2EState,
  state,
  unlockFreshApp as unlockAppWithApp,
} from "./e2eHarness";

vi.mock("../lib/bridge", async () => (await import("./e2eHarness")).bridgeMock);

/** 复用共享 harness 的解锁流程，注入本文件导入的 App 组件。 */
const unlockFreshApp = (user: ReturnType<typeof userEvent.setup>) => unlockAppWithApp(App, user);

describe("OxiHelm 全功能 UI 端到端交互测试", () => {
  beforeEach(() => {
    resetE2EState();
  });

  it("用例3：DevWorkbench 表浏览、NULL 灰标与 L2 高危口令锁闭环", async () => {
    const user = userEvent.setup();
    state.connections = [
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("本地SQLite"))[0]);
    await user.click(screen.getByRole("button", { name: "测试连接" }));

    // 校验版本徽标与对象树表名出现
    expect(await screen.findByText(/v3\.46\.0/)).toBeInTheDocument();
    const tableBtn = await screen.findByRole("button", { name: "users" });
    await user.click(tableBtn);

    // 校验返回行、NULL 灰标、字段徽标，以及表结构 / DDL 切换
    expect(await screen.findByText("mars")).toBeInTheDocument();
    expect(screen.getByText("NULL")).toBeInTheDocument();
    expect(await screen.findByText("3 字段")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "表结构" }));
    expect(await screen.findByText("PRIMARY KEY")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "DDL" }));
    expect(
      await screen.findByText("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);"),
    ).toBeInTheDocument();

    // 切回查询标签页，输入无 WHERE DELETE 触发 L2 红色弹窗并校验口令锁
    await user.click(screen.getByText("查询 1"));
    const sqlBox = await screen.findByPlaceholderText(/输入 SQL 语句/);
    await user.clear(sqlBox);
    await user.type(sqlBox, "DELETE FROM users");
    mocks.dbExecuteQuery.mockClear();
    await user.click(screen.getByRole("button", { name: "执行 SQL" }));

    const confirmBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmBtn).toBeDisabled();

    const phraseInput = screen.getByPlaceholderText("请输入 本地SQLite");
    await user.type(phraseInput, "WRONG");
    expect(confirmBtn).toBeDisabled();

    await user.clear(phraseInput);
    await user.type(phraseInput, "本地SQLite");
    expect(confirmBtn).not.toBeDisabled();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "sqlite-1",
          sql: "DELETE FROM users",
          confirmed: true,
          confirmPhrase: "本地SQLite",
        }),
        expect.any(String),
      );
    });
  });

  it("10. PostgreSQL 开发工作台与测试实验室 AI/离线自动化用例断言闭环", async () => {
    state.connections = [
      {
        id: "pg-1",
        name: "分析库PG",
        kind: "postgres",
        env: "dev",
        host: "127.0.0.1",
        port: 5432,
        username: "postgres",
        database: "analytics",
        color: "#336791",
        notes: null,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    mocks.dbExecuteQuery.mockResolvedValue({
      columns: ["id", "amt"],
      rows: [[1, "12345.60"]],
      affectedRows: 0,
      elapsedMs: 9,
      truncated: false,
      message: "查询成功，返回 1 行",
    });
    mocks.testGenerateCases.mockResolvedValue({
      source: "offline_template",
      model: null,
      notice: "已通过纯本地离线启发式引擎生成 2 条标准用例",
      cases: [
        {
          id: "tc-1",
          name: "接口 · 正向基准",
          category: "positive",
          description: "校验 200 OK",
          method: "GET",
          url: "https://httpbin.org/get",
          headers: [],
          body: null,
          assertions: [{ kind: "status_in_range", target: null, expected: "200..299" }],
        },
      ],
    });
    mocks.testRunSuite.mockResolvedValue({
      suiteName: "未命名请求 · 自动化套件",
      totalCases: 1,
      passedCases: 1,
      failedCases: 0,
      passRatePct: 100,
      totalElapsedMs: 36,
      markdownReport: "# OxiHelm API 自动化测试报告\n\n通过率：100.00%",
      results: [
        {
          caseId: "tc-1",
          caseName: "接口 · 正向基准",
          category: "positive",
          method: "GET",
          url: "https://httpbin.org/get",
          passed: true,
          status: 200,
          elapsedMs: 36,
          error: null,
          responsePreview: '{"ok":true}',
          assertionResults: [
            {
              assertion: { kind: "status_in_range", target: null, expected: "200..299" },
              passed: true,
              actual: "200",
              message: "状态码 200 落在 200..299 范围内",
            },
          ],
        },
      ],
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 开发工作台选择 PostgreSQL 连接 -> 测试连接加载表树并点击表执行查询
    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("分析库PG"))[0]);
    await user.click(await screen.findByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("users")).toBeInTheDocument();
    await user.click(screen.getByText("users"));
    expect(await screen.findByText("12345.60")).toBeInTheDocument();
    expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: 'SELECT * FROM "users" LIMIT 100;',
      }),
    );

    // 2. 测试实验室 -> 一键生成用例 -> 离线生成并执行断言
    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "生成用例" }));
    await user.click(await screen.findByRole("button", { name: "本地模板生成" }));
    expect(await screen.findByDisplayValue("接口 · 正向基准")).toBeInTheDocument();

    // DEV 只读直接执行
    await user.click(screen.getByRole("button", { name: "执行全部用例" }));
    expect(await screen.findByText("通过率 100.00%")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "复制 Markdown 报告" })).toBeInTheDocument();

    // 切换 PROD 红线再次执行 -> 必须弹出 L2 口令锁
    await user.selectOptions(screen.getByLabelText("测试套件环境"), "prod");
    await user.click(screen.getByRole("button", { name: "执行全部用例" }));
    const unlockBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(unlockBtn).toBeDisabled();
    await user.type(
      screen.getByPlaceholderText("请输入 未命名请求 · 自动化套件"),
      "未命名请求 · 自动化套件",
    );
    await user.click(unlockBtn);
    await waitFor(() =>
      expect(mocks.testRunSuite).toHaveBeenCalledWith(
        expect.objectContaining({
          env: "prod",
          confirmed: true,
          confirmPhrase: "未命名请求 · 自动化套件",
        }),
      ),
    );
  });

  it("16. 开发工作台：连接/库节点双击开关、系统库懒加载与表查看器筛选分页闭环", async () => {
    state.connections = [
      {
        id: "mysql-1",
        name: "MySQL本地",
        kind: "mysql",
        env: "dev",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        database: "itcast",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    mocks.dbSchemaTree.mockResolvedValueOnce({
      databases: [
        {
          name: "itcast",
          tables: [{ name: "ai_message", tableType: "TABLE", rowEstimate: 2, comment: null }],
        },
        {
          name: "mysql",
          tables: [],
        },
      ],
    });
    mocks.dbListDatabaseTables.mockResolvedValueOnce([
      { name: "user", tableType: "TABLE", rowEstimate: 5, comment: null },
    ]);
    mocks.dbTableStructure.mockResolvedValueOnce({
      database: "itcast",
      table: "ai_message",
      columns: [
        {
          name: "id",
          dataType: "int",
          nullable: false,
          isPrimaryKey: true,
          defaultValue: null,
          extra: "auto_increment",
          comment: null,
        },
        {
          name: "content",
          dataType: "varchar(500)",
          nullable: true,
          isPrimaryKey: false,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      ddl: "CREATE TABLE `ai_message` (`id` int PRIMARY KEY, `content` varchar(500));",
    });
    mocks.dbExecuteQuery.mockResolvedValue({
      columns: ["id", "content"],
      rows: [
        [1, "hello_1"],
        [2, "hello_2"],
      ],
      affectedRows: 0,
      elapsedMs: 6,
      truncated: false,
      message: "查询成功，返回 2 行",
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "开发");
    const aside = screen.getByRole("complementary");
    const connTitle = await within(aside).findByText("MySQL本地");
    expect(within(aside).getByText(/已连接 0/)).toBeInTheDocument();

    // 双击连接行打开连接，自动展开默认库与表分组
    await user.dblClick(connTitle);
    expect(await within(aside).findByText(/已连接 1/)).toBeInTheDocument();
    expect(await within(aside).findByText("表 1")).toBeInTheDocument();
    expect(await within(aside).findByRole("button", { name: "ai_message" })).toBeInTheDocument();

    // 双击已展开的库节点将其折叠，再次双击重新展开
    const itcastNode = within(aside).getByText("itcast");
    await user.dblClick(itcastNode);
    expect(within(aside).queryByRole("button", { name: "ai_message" })).not.toBeInTheDocument();
    await user.dblClick(itcastNode);
    expect(await within(aside).findByRole("button", { name: "ai_message" })).toBeInTheDocument();

    // 双击未预加载的系统库 mysql -> 触发懒加载并展示 user 表
    const mysqlDbNode = within(aside).getByText("mysql");
    await user.dblClick(mysqlDbNode);
    await waitFor(() => expect(mocks.dbListDatabaseTables).toHaveBeenCalledWith("mysql-1", "mysql"));
    expect(await within(aside).findByRole("button", { name: "user" })).toBeInTheDocument();

    // 点击具体表 ai_message 打开独立表查看器标签页并测试筛选条件
    await user.click(within(aside).getByRole("button", { name: "ai_message" }));
    expect(await screen.findByText("hello_1")).toBeInTheDocument();
    expect(await screen.findByText("2 字段")).toBeInTheDocument();
    expect(screen.getByLabelText("每页条数")).toBeInTheDocument();

    mocks.dbExecuteQuery.mockClear();
    await user.type(screen.getByPlaceholderText("条件，例如 id > 0"), "id > 0");
    await user.type(screen.getByPlaceholderText("id DESC"), "id DESC");
    await user.click(screen.getByRole("button", { name: "筛选" }));
    await waitFor(() =>
      expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "mysql-1",
          database: "itcast",
          sql: "SELECT * FROM `itcast`.`ai_message` WHERE id > 0 ORDER BY id DESC LIMIT 100;",
        }),
      ),
    );

    // 切换表结构与 DDL 视图
    await user.click(screen.getByRole("button", { name: "表结构" }));
    expect(await screen.findByText("auto_increment")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "DDL" }));
    expect(
      await screen.findByText("CREATE TABLE `ai_message` (`id` int PRIMARY KEY, `content` varchar(500));"),
    ).toBeInTheDocument();

    // 回归验证：关闭前序查询标签后再新建，序号必须递增且不重复（查询 2 -> 关 查询 1 -> 新建 查询 3）
    await user.click(screen.getByTitle("新建查询标签"));
    expect(await screen.findByText("查询 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭标签 查询 1" }));
    await user.click(screen.getByTitle("新建查询标签"));
    expect(await screen.findByText("查询 3")).toBeInTheDocument();
    expect(screen.getAllByText("查询 2")).toHaveLength(1);

    // 双击已打开的连接行关闭连接，库表树收起
    await user.dblClick(within(aside).getByText("MySQL本地"));
    expect(await within(aside).findByText(/已连接 0/)).toBeInTheDocument();
    expect(within(aside).queryByText("itcast")).not.toBeInTheDocument();
  });
});
