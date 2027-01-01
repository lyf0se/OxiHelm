import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { SqlEditorPanel } from "./SqlEditorPanel";
import { SqlResultPanel } from "./SqlResultPanel";
import { setMultiResultWorkspaceOpen } from "./multiResultWorkspace";
import { multiResultToEntries, summarizeSqlText } from "./nativeMultiResults";
import type { SqlResultEntry } from "./SqlResultPanel";
import type { DbMultiQueryResult } from "../../types/multiQuery";
import type { ConnectionSummary } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    assessCommandRisk: vi.fn(),
    dbExecuteMultiResult: vi.fn(),
    dbExecuteInTransaction: vi.fn(),
    dbBeginTransaction: vi.fn(),
    dbCommitTransaction: vi.fn(),
    dbRollbackTransaction: vi.fn(),
    dbCancelQuery: vi.fn(async () => true),
    pickSaveFile: vi.fn(),
    dbExportExcel: vi.fn(),
  },
}));

const L0 = {
  level: "l0_read_only" as const,
  summary: "只读安全操作",
  reasons: [],
  requiresConfirmation: false,
  requiredConfirmPhrase: null,
  detectedActions: ["SELECT"],
};

const CONN: ConnectionSummary = {
  id: "pg-native",
  name: "dev_pg",
  kind: "postgres",
  env: "dev",
  host: "127.0.0.1",
  port: 5432,
  username: "postgres",
  database: "app",
  color: null,
  notes: null,
  hasSecret: false,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

function multiResult(manyRows: number): DbMultiQueryResult {
  return {
    results: [
      { columns: ["name"], rows: Array.from({ length: manyRows }, (_, i) => [`row-${i}`]), affectedRows: 0 },
      { columns: ["total"], rows: [[2]], affectedRows: 0 },
    ],
    elapsedMs: 7,
    message: "原生执行完成",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setMultiResultWorkspaceOpen(false);
});

afterEach(() => {
  setMultiResultWorkspaceOpen(false);
});

describe("P1-4 原生多结果统一标签页渲染", () => {
  it("summarizeSqlText 压缩空白并截断，multiResultToEntries 保留全部结果集与摘要", () => {
    expect(summarizeSqlText("  SELECT *\nFROM   users  WHERE id = 1 ")).toBe(
      "SELECT * FROM users WHERE id = 1",
    );
    expect(summarizeSqlText("SELECT 1, 2, 3, 4, 5, 6, 7, 8, 9", 10)).toBe("SELECT 1, …");

    const entries = multiResultToEntries(multiResult(60), {
      source: "tx",
      sql: "SELECT name FROM users; SELECT 2 AS total;",
      seq: 3,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0].id).toBe("native-tx-3-0");
    expect(entries[0].source).toBe("tx");
    expect(entries[0].summary).toContain("事务内结果 1");
    expect(entries[0].result.rows).toHaveLength(60);
    expect(entries[0].result.message).toContain("结果集 1");
    expect(entries[1].result.columns).toEqual(["total"]);
  });

  it("SqlResultPanel 将原生多结果并入统一多结果标签页（完整虚拟滚动渲染，不重复渲染内部表格）", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L0);
    vi.mocked(oxiBridge.dbExecuteMultiResult).mockResolvedValue(multiResult(60));
    setMultiResultWorkspaceOpen(true);

    render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={[]}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
        connectionId="pg-native"
        database="app"
        connectionEnv="dev"
        connectionName="dev_pg"
        connectionKind="postgres"
        onNotify={vi.fn()}
      />,
    );

    const workspace = document.querySelector("[data-multi-workspace]") as HTMLElement;
    expect(workspace).not.toBeNull();
    fireEvent.change(within(workspace).getByLabelText("多结果或事务 SQL"), {
      target: { value: "SELECT name FROM users; SELECT 2 AS total;" },
    });
    fireEvent.click(within(workspace).getByRole("button", { name: "原生多结果执行" }));

    const tablist = await screen.findByRole("tablist", { name: "多结果集切换" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0].textContent).toContain("结果 1");
    expect(tabs[0].textContent).toContain("原生多结果 1");
    expect(tabs[0].textContent).toContain("60 行");
    expect(tabs[1].textContent).toContain("结果 2");
    expect(tabs[1].textContent).toContain("1 行");
    // 结果只在统一结果区渲染，事务面板内不再重复渲染结果表格
    expect(workspace.querySelectorAll("table")).toHaveLength(0);
    expect(screen.getByText("row-0")).toBeInTheDocument();

    fireEvent.click(tabs[1]);
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: /total/ })).toBeInTheDocument();
    });
    expect(screen.getByText("2")).toBeInTheDocument();

    fireEvent.click(tabs[0]);
    await waitFor(() => {
      expect(screen.getByText("row-0")).toBeInTheDocument();
    });
  });

  it("工具栏「事务 / 多结果」按钮与结果区共享展开状态，收起时保留事务面板挂载", async () => {
    const editorRef = createRef<HTMLDivElement>();
    render(
      <div>
        <SqlEditorPanel
          onNotify={vi.fn()}
          runningSql={false}
          aiConverting={false}
          sqlEditorRef={{ current: null }}
          editorHeight={160}
          editorBoxRef={editorRef}
          dbPrefs={DEFAULT_DB_PREFS}
          cmSchema={{}}
          setSqlHistoryOpen={vi.fn()}
          setSqlHistoryQuery={vi.fn()}
          sqlHistoryList={[]}
          snippetsCount={0}
          onOpenSnippets={vi.fn()}
          setSqlIoModal={vi.fn()}
          activeQueryIdRef={{ current: null }}
          connection={CONN}
          activeDatabase="app"
          sqlText=""
          updateActiveSql={vi.fn()}
          handleRunSql={vi.fn(async () => {})}
          handleAiConvertSql={vi.fn(async () => {})}
        />
        <SqlResultPanel
          dbPrefs={DEFAULT_DB_PREFS}
          results={[]}
          activeResultIndex={0}
          onSelectResultIndex={vi.fn()}
          connectionId="pg-native"
          database="app"
          connectionEnv="dev"
          connectionName="dev_pg"
          connectionKind="postgres"
          onNotify={vi.fn()}
        />
      </div>,
    );

    const toggle = screen.getByRole("button", { name: "事务 / 多结果" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector("[data-multi-workspace]")).toBeNull();

    act(() => {
      fireEvent.click(toggle);
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector("[data-multi-workspace]")).not.toBeNull();

    act(() => {
      fireEvent.click(toggle);
    });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector("[data-multi-workspace]")).toBeNull();
  });

  it("新的常规查询结果到达时清空旧的原生多结果标签，split 多结果与原生多结果合并编号", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L0);
    vi.mocked(oxiBridge.dbExecuteMultiResult).mockResolvedValue(multiResult(2));
    setMultiResultWorkspaceOpen(true);
    const splitEntry: SqlResultEntry = {
      id: "split-1",
      sql: "SELECT 1 AS a",
      result: {
        columns: ["a"],
        rows: [[1]],
        affectedRows: 0,
        elapsedMs: 2,
        truncated: false,
        message: "返回 1 行",
      },
    };
    const baseProps = {
      dbPrefs: DEFAULT_DB_PREFS,
      activeResultIndex: 0,
      onSelectResultIndex: vi.fn(),
      connectionId: "pg-native",
      database: "app" as const,
      connectionEnv: "dev" as const,
      connectionName: "dev_pg",
      connectionKind: "postgres" as const,
      onNotify: vi.fn(),
    };
    const view = render(<SqlResultPanel {...baseProps} results={[splitEntry]} />);

    const workspace = document.querySelector("[data-multi-workspace]") as HTMLElement;
    fireEvent.change(within(workspace).getByLabelText("多结果或事务 SQL"), {
      target: { value: "SELECT name FROM users; SELECT 2 AS total;" },
    });
    fireEvent.click(within(workspace).getByRole("button", { name: "原生多结果执行" }));
    const tablist = await screen.findByRole("tablist", { name: "多结果集切换" });
    const mergedTabs = within(tablist).getAllByRole("tab");
    expect(mergedTabs).toHaveLength(3);
    expect(mergedTabs[0].textContent).toContain("结果 1");
    expect(mergedTabs[0].textContent).toContain("SELECT 1 AS a");
    expect(mergedTabs[2].textContent).toContain("结果 3");
    expect(mergedTabs[2].textContent).toContain("原生多结果 2");

    // 新的常规查询结果到达（结果集 ID 变化）→ 清空原生多结果，只剩新的 2 条 split 结果
    const freshEntries: SqlResultEntry[] = [
      splitEntry,
      {
        ...splitEntry,
        id: "split-2",
        sql: "SELECT 2 AS b",
        result: { ...splitEntry.result, rows: [[2]], message: "返回 1 行" },
      },
    ];
    view.rerender(<SqlResultPanel {...baseProps} results={freshEntries} />);
    await waitFor(() => {
      expect(within(screen.getByRole("tablist", { name: "多结果集切换" })).getAllByRole("tab")).toHaveLength(2);
    });
    expect(screen.queryAllByRole("tab").some((tab) => tab.textContent?.includes("原生多结果"))).toBe(false);
  });

  it("原生多结果按 resultScopeKey 隔离：切换标签不串入其它标签的原生结果，切回仍保留自己的标签", async () => {
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(L0);
    vi.mocked(oxiBridge.dbExecuteMultiResult).mockResolvedValue(multiResult(2));
    setMultiResultWorkspaceOpen(true);
    const baseProps = {
      dbPrefs: DEFAULT_DB_PREFS,
      activeResultIndex: 0,
      onSelectResultIndex: vi.fn(),
      connectionId: "pg-native",
      database: "app" as const,
      connectionEnv: "dev" as const,
      connectionName: "dev_pg",
      connectionKind: "postgres" as const,
      onNotify: vi.fn(),
    };
    const view = render(<SqlResultPanel {...baseProps} results={[]} resultScopeKey="pg-native::q-1" />);
    const workspace = document.querySelector("[data-multi-workspace]") as HTMLElement;
    fireEvent.change(within(workspace).getByLabelText("多结果或事务 SQL"), {
      target: { value: "SELECT name FROM users; SELECT 2 AS total;" },
    });
    fireEvent.click(within(workspace).getByRole("button", { name: "原生多结果执行" }));
    expect(await screen.findByRole("tablist", { name: "多结果集切换" })).toBeInTheDocument();

    // 切到标签 q-2（尚无结果）：不得显示标签 q-1 的原生多结果
    view.rerender(<SqlResultPanel {...baseProps} results={[]} resultScopeKey="pg-native::q-2" />);
    await waitFor(() => {
      expect(screen.queryByRole("tablist", { name: "多结果集切换" })).not.toBeInTheDocument();
    });
    expect(screen.queryAllByRole("tab").some((tab) => tab.textContent?.includes("原生多结果"))).toBe(false);

    // 切回标签 q-1 且其结果签名未变：仍保留自己的原生多结果标签
    view.rerender(<SqlResultPanel {...baseProps} results={[]} resultScopeKey="pg-native::q-1" />);
    expect(await screen.findByRole("tablist", { name: "多结果集切换" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab").some((tab) => tab.textContent?.includes("原生多结果"))).toBe(true);
  });
});
