import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { oxiBridge } from "../../lib/bridge";
import {
  ExplainPlanPanel,
  buildExplainAiPrompt,
  extractSqlSuggestionsFromAiReply,
} from "./ExplainPlanPanel";
import type { ExplainPanelState } from "./ExplainPlanPanel";
import {
  SessionMonitorDrawer,
  buildKillSessionPreviewSql,
  filterAndSortSessions,
} from "./SessionMonitorDrawer";
import { SqlResultPanel } from "./SqlResultPanel";
import type {
  ConnectionSummary,
  DbActiveSession,
  DbExplainResult,
  DbTableStructure,
} from "../../types/oxihelm";

const sampleExplain: DbExplainResult = {
  engine: "mysql",
  executedSql: "EXPLAIN FORMAT=JSON SELECT * FROM orders WHERE status = 'pending'",
  elapsedMs: 14,
  totalCost: 18450.25,
  estimatedRows: 52000,
  hasFullTableScan: true,
  hasHighRows: true,
  warnings: [
    "全表扫描（access_type = ALL）：表 `orders` 未使用索引过滤",
    "触发文件排序（Using filesort）",
  ],
  involvedTables: ["orders"],
  rawPlan: '{"query_block":{"select_id":1}}',
  nodes: [
    {
      id: "node-1",
      title: "Query Block #1",
      operation: "QUERY_BLOCK",
      possibleKeys: [],
      extra: [],
      isFullTableScan: false,
      isHighRows: false,
      warnings: [],
      estimatedCost: 18450.25,
      children: [
        {
          id: "node-2",
          title: "全表扫描 · orders",
          operation: "ALL",
          tableName: "orders",
          accessType: "ALL",
          indexName: null,
          possibleKeys: ["idx_created_at"],
          estimatedRows: 52000,
          estimatedCost: 17200,
          filteredPct: 10,
          filterCondition: "(`orders`.`status` = 'pending')",
          extra: ["Using filesort"],
          isFullTableScan: true,
          isHighRows: true,
          warnings: ["全表扫描（access_type = ALL）：表 `orders` 未使用索引过滤"],
          children: [],
        },
      ],
    },
  ],
};

const mysqlConn: ConnectionSummary = {
  id: "conn-mysql-1",
  name: "prod_orders_mysql",
  kind: "mysql",
  env: "prod",
  host: "10.0.0.10",
  port: 3306,
  username: "root",
  database: "shop",
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const sqliteConn: ConnectionSummary = {
  id: "conn-sqlite-1",
  name: "local_sqlite",
  kind: "sqlite",
  env: "dev",
  host: "/tmp/demo.db",
  port: 0,
  hasSecret: false,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const sampleSessions: DbActiveSession[] = [
  {
    sessionId: "101",
    user: "app_ro",
    host: "10.0.0.21:54312",
    database: "shop",
    command: "Query",
    state: "Sending data",
    durationSecs: 28,
    query: "SELECT * FROM orders WHERE status = 'pending' ORDER BY created_at DESC",
    isCurrent: false,
    isSlow: true,
  },
  {
    sessionId: "102",
    user: "root",
    host: "127.0.0.1:50120",
    database: "shop",
    command: "Query",
    state: "executing",
    durationSecs: 0,
    query: "SHOW FULL PROCESSLIST",
    isCurrent: true,
    isSlow: false,
  },
  {
    sessionId: "103",
    user: "worker",
    host: "10.0.0.35:41200",
    database: "shop",
    command: "Sleep",
    state: "",
    durationSecs: 120,
    query: null,
    isCurrent: false,
    isSlow: false,
  },
];

describe("M2.4 查询性能诊断（EXPLAIN 可视化 + AI 索引建议 + 活跃会话监控）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("纯函数：正确提取 AI 回复中的建索引与改写 SQL 并组装含索引元数据的 Prompt", () => {
    const suggestions = extractSqlSuggestionsFromAiReply(
      "建议增加复合索引：\n```sql\nCREATE INDEX idx_orders_status_created ON orders(status, created_at);\n```\n并改写查询：\n```sql\nSELECT id, status FROM orders WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50;\n```",
      [
        {
          domain: "sql",
          command: "CREATE INDEX idx_orders_status_created ON orders(status, created_at);",
          assessment: {
            level: "l1_write_change",
            summary: "数据变更操作（需二次确认）",
            reasons: ["包含 DDL 对象创建操作（CREATE）"],
            requiresConfirmation: true,
            detectedActions: ["CREATE"],
          },
        },
      ],
    );
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0].title).toBe("索引优化语句");
    expect(suggestions[1].title).toBe("改写查询语句");

    const structure: DbTableStructure = {
      database: "shop",
      table: "orders",
      columns: [
        { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
        { name: "status", dataType: "varchar(32)", nullable: false, isPrimaryKey: false },
      ],
      indexes: [
        { name: "PRIMARY", columns: ["id"], isUnique: true, isPrimary: true, indexType: "BTREE" },
      ],
      foreignKeys: [],
      ddl: null,
    };

    const { prompt, extraContext } = buildExplainAiPrompt({
      engine: "mysql",
      sourceSql: "SELECT * FROM orders WHERE status = 'pending'",
      explain: sampleExplain,
      structures: [structure],
    });
    expect(prompt).toContain("EXPLAIN");
    expect(prompt).toContain("全表扫描");
    expect(extraContext).toContain("shop.orders");
    expect(extraContext).toContain("PRIMARY (id)");
  });

  it("ExplainPlanPanel 渲染层级树、标红全表扫描、切换原始输出并联动 AI 优化建议", () => {
    const onRequestAi = vi.fn().mockResolvedValue(undefined);
    const onApplySql = vi.fn();
    const onOpenNewTab = vi.fn();
    const state: ExplainPanelState = {
      loading: false,
      sourceSql: "SELECT * FROM orders WHERE status = 'pending'",
      result: sampleExplain,
      error: null,
      aiLoading: false,
      aiReply: "建议添加复合索引消除全表扫描与 Using filesort。",
      aiSuggestions: [
        {
          title: "索引优化语句",
          sql: "CREATE INDEX idx_orders_status ON orders(status);",
        },
      ],
      aiError: null,
      inspectedTables: ["orders"],
    };

    render(
      <ExplainPlanPanel
        state={state}
        onRequestAiOptimize={onRequestAi}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onApplySqlToEditor={onApplySql}
        onOpenSqlInNewTab={onOpenNewTab}
      />,
    );

    expect(screen.getByText("检测到全表扫描")).toBeInTheDocument();
    expect(screen.getByText("全表扫描 · orders")).toBeInTheDocument();
    expect(screen.getByText("高估行数")).toBeInTheDocument();
    expect(screen.getByText("52,000")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /AI 优化建议/ }));
    expect(onRequestAi).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "填入当前编辑器" }));
    expect(onApplySql).toHaveBeenCalledWith("CREATE INDEX idx_orders_status ON orders(status);");

    fireEvent.click(screen.getByRole("button", { name: /新标签打开/ }));
    expect(onOpenNewTab).toHaveBeenCalledWith("CREATE INDEX idx_orders_status ON orders(status);");

    // 切换原始输出视图
    fireEvent.click(screen.getByRole("button", { name: /原始输出/ }));
    expect(screen.getByText(/query_block/)).toBeInTheDocument();
  });

  it("SqlResultPanel 支持在查询结果与执行计划视图之间切换", () => {
    const onChangeView = vi.fn();
    render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={[]}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
        activeView="explain"
        onChangeView={onChangeView}
        explainState={{
          loading: false,
          sourceSql: "SELECT * FROM orders",
          result: sampleExplain,
          error: null,
          aiLoading: false,
          aiReply: null,
          aiSuggestions: [],
          aiError: null,
          inspectedTables: [],
        }}
      />,
    );

    expect(screen.getByRole("tablist", { name: "结果区视图切换" })).toBeInTheDocument();
    expect(screen.getByText("检测到全表扫描")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /查询结果/ }));
    expect(onChangeView).toHaveBeenCalledWith("results");
  });

  it("SessionMonitorDrawer 支持慢查询筛选、排序，且 Kill 会话强制经风控确认后执行", async () => {
    // 1. 纯函数校验
    expect(buildKillSessionPreviewSql("mysql", "101", true)).toBe("KILL QUERY 101");
    expect(buildKillSessionPreviewSql("mysql", "101", false)).toBe("KILL 101");
    expect(buildKillSessionPreviewSql("postgres", "9876", true)).toBe(
      "SELECT pg_cancel_backend(9876)",
    );
    expect(buildKillSessionPreviewSql("postgres", "9876", false)).toBe(
      "SELECT pg_terminate_backend(9876)",
    );

    const slowFiltered = filterAndSortSessions(sampleSessions, {
      keyword: "",
      slowOnly: true,
      hideIdle: false,
      slowThresholdSecs: 5,
      sortBy: "duration",
    });
    expect(slowFiltered.map((s) => s.sessionId)).toEqual(["101"]);

    // PG 常驻后台进程（如 autovacuum launcher）不应被误判为慢查询或排在用户查询前
    const pgSessions: DbActiveSession[] = [
      {
        sessionId: "20",
        user: "",
        host: "local",
        database: null,
        command: "autovacuum launcher",
        state: " (Activity:AutovacuumMain)",
        durationSecs: 86400,
        query: null,
        isCurrent: false,
        isSlow: false,
      },
      {
        sessionId: "55",
        user: "postgres",
        host: "127.0.0.1:54321",
        database: "postgres",
        command: "client backend",
        state: "active",
        durationSecs: 3,
        query: "SELECT 1",
        isCurrent: false,
        isSlow: false,
      },
    ];
    const sortedPg = filterAndSortSessions(pgSessions, {
      keyword: "",
      slowOnly: false,
      hideIdle: false,
      slowThresholdSecs: 5,
      sortBy: "duration",
    });
    expect(sortedPg.map((s) => s.sessionId)).toEqual(["55", "20"]);
    const slowPg = filterAndSortSessions(pgSessions, {
      keyword: "",
      slowOnly: true,
      hideIdle: false,
      slowThresholdSecs: 5,
      sortBy: "duration",
    });
    expect(slowPg).toHaveLength(0);

    // 2. 组件交互 + 风控闭环校验
    vi.spyOn(oxiBridge, "dbListSessions").mockResolvedValue({
      engine: "mysql",
      sessions: sampleSessions,
      elapsedMs: 9,
      message: "已获取 3 个 MySQL 会话",
    });
    const assessSpy = vi.spyOn(oxiBridge, "assessCommandRisk").mockResolvedValue({
      level: "l2_destructive",
      summary: "高危破坏性操作（红线拦截）",
      reasons: ["生产环境（PROD）红线保护已激活"],
      requiresConfirmation: true,
      requiredConfirmPhrase: "prod_orders_mysql",
      detectedActions: ["KILL_SESSION"],
    });
    const killSpy = vi.spyOn(oxiBridge, "dbKillSession").mockResolvedValue({
      sessionId: "101",
      queryOnly: false,
      executedSql: "KILL 101",
      elapsedMs: 5,
      message: "已对 MySQL 会话 #101 下发断开会话指令",
    });

    const onRequestRisk = vi.fn();
    const onExplainQuery = vi.fn();
    const onClose = vi.fn();

    render(
      <SessionMonitorDrawer
        connection={mysqlConn}
        activeDatabase="shop"
        onClose={onClose}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRequestRisk={onRequestRisk}
        onExplainSessionQuery={onExplainQuery}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("#101")).toBeInTheDocument();
    });
    expect(screen.getByText("当前连接")).toBeInTheDocument();
    expect(screen.getByText("慢查询")).toBeInTheDocument();

    // 勾选「仅看慢查询」后，Sleep 会话 #103 应被过滤
    fireEvent.click(screen.getByLabelText("仅看慢查询"));
    expect(screen.queryByText("#103")).not.toBeInTheDocument();
    expect(screen.getByText("#101")).toBeInTheDocument();

    // 点击「断开会话」必须先走风控评估与 onRequestRisk，不可直接调用 dbKillSession
    fireEvent.click(screen.getByRole("button", { name: /断开会话/ }));
    await waitFor(() => {
      expect(assessSpy).toHaveBeenCalledWith({
        domain: "sql",
        command: "KILL 101",
        env: "prod",
        targetName: "prod_orders_mysql",
      });
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
    });
    expect(killSpy).not.toHaveBeenCalled();

    // 模拟用户输入高危确认口令放行后才真正执行 dbKillSession
    const runFn = onRequestRisk.mock.calls[0][2] as (phrase?: string) => Promise<void>;
    await runFn("prod_orders_mysql");
    expect(killSpy).toHaveBeenCalledWith({
      connectionId: "conn-mysql-1",
      sessionId: "101",
      queryOnly: false,
      confirmed: true,
      confirmPhrase: "prod_orders_mysql",
    });

    // 一键 EXPLAIN 慢查询
    fireEvent.click(screen.getByRole("button", { name: /EXPLAIN/ }));
    expect(onExplainQuery).toHaveBeenCalledWith(
      "SELECT * FROM orders WHERE status = 'pending' ORDER BY created_at DESC",
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("SessionMonitorDrawer 对 SQLite 连接给出清晰不支持提示", () => {
    render(
      <SessionMonitorDrawer
        connection={sqliteConn}
        activeDatabase="main"
        onClose={vi.fn()}
        onNotify={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onRequestRisk={vi.fn()}
      />,
    );
    expect(screen.getByText(/不支持服务端活跃会话监控/)).toBeInTheDocument();
  });
});
