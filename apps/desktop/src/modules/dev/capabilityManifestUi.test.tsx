import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { setMultiResultWorkspaceOpen } from "./multiResultWorkspace";
import { SqlEditorPanel } from "./SqlEditorPanel";
import { SqlTabBar } from "./SqlTabBar";
import type { ConnectionSummary } from "../../types/oxihelm";

function conn(kind: ConnectionSummary["kind"]): ConnectionSummary {
  return {
    id: `conn-${kind}`,
    name: `测试 ${kind}`,
    kind,
    env: "dev",
    host: "127.0.0.1",
    port: 0,
    username: null,
    database: kind === "sqlite" ? "main" : "app",
    color: null,
    notes: null,
    hasSecret: false,
    createdAt: "2026-12-31T00:00:00Z",
    updatedAt: "2026-12-31T00:00:00Z",
  };
}

function renderEditor(kind: ConnectionSummary["kind"]) {
  setMultiResultWorkspaceOpen(false);
  const editorRef = createRef<HTMLDivElement>();
  return render(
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
      connection={conn(kind)}
      activeDatabase="app"
      sqlText="SELECT 1"
      updateActiveSql={vi.fn()}
      handleRunSql={vi.fn(async () => {})}
      handleExplainSql={vi.fn(async () => {})}
      handleAiConvertSql={vi.fn(async () => {})}
    />,
  );
}

describe("驱动能力清单生产 UI 消费（P2 Manifest 单一真相）", () => {
  it("SQL 编辑器按引擎能力展示 EXPLAIN / 事务多结果入口", () => {
    for (const kind of ["postgres", "clickhouse", "mysql", "sqlite"] as const) {
      const { unmount } = renderEditor(kind);
      expect(screen.getByRole("button", { name: "执行计划" })).toBeInTheDocument();
      unmount();
    }
    // Oracle / SQL Server 不支持 EXPLAIN；SQL Server/Oracle 无多结果与手动事务工作区
    for (const kind of ["oracle", "sqlserver"] as const) {
      const { unmount } = renderEditor(kind);
      expect(screen.queryByRole("button", { name: "执行计划" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "事务 / 多结果" })).not.toBeInTheDocument();
      unmount();
    }
    const ch = renderEditor("clickhouse");
    expect(screen.queryByRole("button", { name: "事务 / 多结果" })).not.toBeInTheDocument();
    ch.unmount();
    const pg = renderEditor("postgres");
    expect(screen.getByRole("button", { name: "事务 / 多结果" })).toBeInTheDocument();
    pg.unmount();
  });

  it("标签栏对 Oracle 展示数据库选择器并按能力显示会话监控", () => {
    const makeBar = (kind: ConnectionSummary["kind"], database: string) =>
      render(
        <SqlTabBar
          setActiveDbByConn={vi.fn()}
          setActiveTabByConn={vi.fn()}
          connection={conn(kind)}
          currentSchema={{
            databases: [{ name: database, tables: [], objects: [] }],
          }}
          currentTabs={[]}
          activeTab={null}
          activeDatabase={database}
          testInfo={null}
          testing={false}
          openConnection={vi.fn(async () => {})}
          handleNewQueryTab={vi.fn()}
          handleCloseTab={vi.fn()}
          onOpenSessionMonitor={vi.fn()}
        />,
      );
    const oracle = makeBar("oracle", "SCOTT");
    expect(screen.getByLabelText("选择当前数据库")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "会话监控" })).not.toBeInTheDocument();
    oracle.unmount();
    const pg = makeBar("postgres", "app");
    expect(screen.getByLabelText("选择当前数据库")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "会话监控" })).toBeInTheDocument();
    pg.unmount();
    // SQLite 固定 main：不展示数据库选择器
    const sqlite = makeBar("sqlite", "main");
    expect(screen.queryByLabelText("选择当前数据库")).not.toBeInTheDocument();
    sqlite.unmount();
  });
});
