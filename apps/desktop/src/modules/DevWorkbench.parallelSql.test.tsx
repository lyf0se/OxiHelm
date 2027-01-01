import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DevWorkbench } from "./DevWorkbench";
import { oxiBridge } from "../lib/bridge";
import type { ConnectionSummary, DbQueryResult } from "../types/oxihelm";

const PG_CONN: ConnectionSummary = {
  id: "pg-parallel-test",
  name: "本地 Postgres",
  kind: "postgres",
  env: "dev",
  host: "127.0.0.1",
  port: 5432,
  username: "postgres",
  database: "app",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-25T00:00:00Z",
  updatedAt: "2026-12-25T00:00:00Z",
};

const L0 = {
  level: "l0_read_only" as const,
  summary: "只读查询",
  reasons: [],
  requiresConfirmation: false,
  requiredConfirmPhrase: null,
  detectedActions: ["SELECT"],
};

function makeResult(value: string): DbQueryResult {
  return {
    columns: ["v"],
    rows: [[value]],
    affectedRows: 0,
    elapsedMs: 3,
    truncated: false,
    message: "查询成功，返回 1 行",
  };
}

interface QueryCall {
  sql: string;
  queryId: string | undefined;
}

function setupWorkbench() {
  vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
    ok: true,
    serverVersion: "PostgreSQL 18.6",
    elapsedMs: 3,
    message: "ok",
  });
  vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
    databases: [{ name: "app", tables: [] }],
  });
  vi.spyOn(oxiBridge, "assessCommandRisk").mockResolvedValue(L0);
  vi.spyOn(oxiBridge, "dbCancelQuery").mockResolvedValue(true);
  const onNotify = vi.fn();
  render(
    <DevWorkbench
      connections={[PG_CONN]}
      selectedConnId={PG_CONN.id}
      openRequest={{ connId: PG_CONN.id, tick: 1 }}
      onSelectConnection={() => {}}
      onOpenNewConnection={() => {}}
      onEditConnection={() => {}}
      onDeleteConnection={() => {}}
      onNotify={onNotify}
    />,
  );
  return onNotify;
}

async function findEditor(): Promise<HTMLTextAreaElement> {
  return (await screen.findByPlaceholderText(/输入 SQL 语句/)) as HTMLTextAreaElement;
}

function createSecondQueryTab() {
  fireEvent.click(screen.getByTitle("新建查询标签"));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("P1-4 多标签并行执行 SQL", () => {
  let calls: QueryCall[];

  beforeEach(() => {
    calls = [];
  });

  it("标签 1 运行中可切到标签 2 并行执行；各自完成互不阻塞并清理运行态", async () => {
    let resolveTab1: (value: DbQueryResult) => void = () => {};
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input, queryId) => {
      calls.push({ sql: input.sql, queryId: queryId ?? undefined });
      if (input.sql.includes("tab1")) {
        return new Promise<DbQueryResult>((resolve) => {
          resolveTab1 = resolve;
        });
      }
      return Promise.resolve(makeResult("tab2"));
    });
    const onNotify = setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    // 标签 1：执行慢查询（挂起）
    fireEvent.change(editor, { target: { value: "SELECT 'tab1' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].sql).toContain("tab1");
    expect(await screen.findByRole("button", { name: "停止标签 查询 1 的查询" })).toBeInTheDocument();
    // 当前标签运行中：执行按钮反映运行态并禁用重复执行
    expect(screen.getByRole("button", { name: "执行中..." })).toBeDisabled();

    // 新建标签 2 并并行执行（不受标签 1 阻塞）
    createSecondQueryTab();
    const editor2 = await findEditor();
    expect(screen.getByRole("button", { name: "执行 SQL" })).not.toBeDisabled();
    expect(editor2.value).toBe("");
    fireEvent.change(editor2, { target: { value: "SELECT 'tab2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].sql).toContain("tab2");
    expect(calls[1].queryId).toBeTruthy();
    expect(calls[0].queryId).not.toBe(calls[1].queryId);

    // 标签 2 完成并写回结果，标签 1 仍在运行
    expect(await screen.findByText("tab2")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 2 的查询" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "停止标签 查询 1 的查询" })).toBeInTheDocument();

    // 标签 1 随后完成：清理其运行指示，但结果只写回标签 1 自己的作用域，不覆盖当前活动的标签 2
    await act(async () => {
      resolveTab1(makeResult("tab1"));
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 1 的查询" })).not.toBeInTheDocument();
    });
    expect(screen.getByText("tab2")).toBeInTheDocument();
    expect(screen.queryByText("tab1")).not.toBeInTheDocument();

    // 切回标签 1：看到标签 1 自己的结果
    fireEvent.click(screen.getByText("查询 1"));
    expect(await screen.findByText("tab1")).toBeInTheDocument();
    expect(screen.queryByText("tab2")).not.toBeInTheDocument();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("查询成功，返回 1 行"));
  });

  it("停止按钮只取消对应标签的 query_id，不影响其它标签", async () => {
    const rejecters: Record<string, (reason: Error) => void> = {};
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input, queryId) => {
      calls.push({ sql: input.sql, queryId: queryId ?? undefined });
      const key = input.sql.includes("tab1") ? "tab1" : "tab2";
      return new Promise<DbQueryResult>((_resolve, reject) => {
        rejecters[key] = reject;
      });
    });
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    fireEvent.change(editor, { target: { value: "SELECT 'tab1' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(1));

    createSecondQueryTab();
    const editor2 = await findEditor();
    fireEvent.change(editor2, { target: { value: "SELECT 'tab2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(2));

    // 标签栏停止按钮：仅取消标签 1 的查询
    fireEvent.click(screen.getByRole("button", { name: "停止标签 查询 1 的查询" }));
    await waitFor(() => {
      expect(oxiBridge.dbCancelQuery).toHaveBeenCalledTimes(1);
    });
    expect(oxiBridge.dbCancelQuery).toHaveBeenCalledWith(calls[0].queryId);
    expect(screen.queryByRole("button", { name: "停止标签 查询 1 的查询" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止标签 查询 2 的查询" })).toBeInTheDocument();
    // 当前活动标签是查询 2：工具栏停止按钮取消的是查询 2 的 query_id
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => {
      expect(oxiBridge.dbCancelQuery).toHaveBeenCalledTimes(2);
    });
    expect(oxiBridge.dbCancelQuery).toHaveBeenLastCalledWith(calls[1].queryId);

    // 收尾：让挂起的请求失败，触发运行态清理
    await act(async () => {
      rejecters.tab1?.(new Error("query canceled"));
      rejecters.tab2?.(new Error("query canceled"));
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 2 的查询" })).not.toBeInTheDocument();
    });
  });

  it("关闭正在运行的查询标签会取消其查询并清理运行态，不影响同连接其它标签", async () => {
    const rejecters: Record<string, (reason: Error) => void> = {};
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input, queryId) => {
      calls.push({ sql: input.sql, queryId: queryId ?? undefined });
      const key = input.sql.includes("tab1") ? "tab1" : "tab2";
      return new Promise<DbQueryResult>((_resolve, reject) => {
        rejecters[key] = reject;
      });
    });
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    fireEvent.change(editor, { target: { value: "SELECT 'tab1' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    createSecondQueryTab();
    const editor2 = await findEditor();
    fireEvent.change(editor2, { target: { value: "SELECT 'tab2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "关闭标签 查询 1" }));
    await waitFor(() => {
      expect(oxiBridge.dbCancelQuery).toHaveBeenCalledWith(calls[0].queryId);
    });
    expect(oxiBridge.dbCancelQuery).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "停止标签 查询 2 的查询" })).toBeInTheDocument();
    expect(screen.queryByText("查询 1")).not.toBeInTheDocument();

    await act(async () => {
      rejecters.tab1?.(new Error("query canceled"));
      rejecters.tab2?.(new Error("query canceled"));
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 2 的查询" })).not.toBeInTheDocument();
    });
  });
});

describe("P1-4 修复：并行标签结果分仓与多语句错误位置映射", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("各标签结果与活动结果索引独立：先完成的旧标签晚到不覆盖新标签，切换标签各看各的结果", async () => {
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input) => {
      if (input.sql.includes("t1a")) return Promise.resolve(makeResult("r-t1a"));
      if (input.sql.includes("t1b")) return Promise.resolve(makeResult("r-t1b"));
      if (input.sql.includes("t2")) return Promise.resolve(makeResult("r-t2"));
      return Promise.resolve(makeResult("other"));
    });
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    // 标签 1 执行两条语句：多结果标签显示结果 1 / 结果 2，并切到最后一个结果
    fireEvent.change(editor, {
      target: { value: "SELECT 't1a' AS a; SELECT 't1b' AS b;" },
    });
    fireEvent.click(screen.getByRole("button", { name: /执行全部 \(2\)/ }));
    expect(await screen.findByText("r-t1b")).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "多结果集切换" })).toBeInTheDocument();

    // 标签 2 执行单条查询：只展示标签 2 自己的结果
    createSecondQueryTab();
    const editor2 = await findEditor();
    fireEvent.change(editor2, { target: { value: "SELECT 't2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    expect(await screen.findByText("r-t2")).toBeInTheDocument();
    expect(screen.queryByText("r-t1b")).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "多结果集切换" })).not.toBeInTheDocument();

    // 切回标签 1：仍保留自己的多结果与先前选中的活动结果索引（结果 2 → r-t1b）
    fireEvent.click(screen.getByText("查询 1"));
    expect(await screen.findByText("r-t1b")).toBeInTheDocument();
    expect(screen.queryByText("r-t2")).not.toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "多结果集切换" })).toBeInTheDocument();

    // 再切回标签 2：仍是标签 2 自己的结果
    fireEvent.click(screen.getByText("查询 2"));
    expect(await screen.findByText("r-t2")).toBeInTheDocument();
    expect(screen.queryByText("r-t1b")).not.toBeInTheDocument();
  });

  it("执行全部时第 2 条语句报错：错误高亮偏移按被执行语句基址映射到编辑器全文，切到其它标签不串用", async () => {
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input) => {
      if (input.sql.includes("FORM")) {
        return Promise.reject(new Error("Incorrect syntax near 'FORM'."));
      }
      return Promise.resolve(makeResult("ok"));
    });
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    const fullSql = "SELECT 1 AS a;\nSELECT * FORM broken;";
    fireEvent.change(editor, { target: { value: fullSql } });
    fireEvent.click(screen.getByRole("button", { name: /执行全部 \(2\)/ }));
    expect(await screen.findByText(/第 2 条语句失败/)).toBeInTheDocument();

    const formIndex = fullSql.indexOf("FORM");
    const activeEditor = await findEditor();
    expect(activeEditor.getAttribute("data-sql-error-from")).toBe(String(formIndex));
    expect(activeEditor.getAttribute("data-sql-error-to")).toBe(String(formIndex + 4));

    // 切到新标签：旧标签的错误高亮范围不串到新标签编辑器
    createSecondQueryTab();
    const secondEditor = await findEditor();
    expect(secondEditor.getAttribute("data-sql-error-from")).toBeNull();
  });

  it("选中第 2 条语句单独执行报错：按选区起点映射错误偏移", async () => {
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockRejectedValue(
      new Error("Incorrect syntax near 'FORM'."),
    );
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    const fullSql = "SELECT 1 AS a;\nSELECT * FORM broken;";
    const selStart = fullSql.indexOf("SELECT * FORM");
    const selEnd = fullSql.indexOf(";", selStart);
    fireEvent.change(editor, { target: { value: fullSql } });
    editor.setSelectionRange(selStart, selEnd);
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    expect(await screen.findByText(/Incorrect syntax near 'FORM'/)).toBeInTheDocument();
    expect(vi.mocked(oxiBridge.dbExecuteQuery).mock.calls[0][0].sql).toBe("SELECT * FORM broken");
    const formIndex = fullSql.indexOf("FORM");
    expect(editor.getAttribute("data-sql-error-from")).toBe(String(formIndex));
    expect(editor.getAttribute("data-sql-error-to")).toBe(String(formIndex + 4));
  });
});

describe("复审回归：陈旧执行令牌与错误态标签作用域", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("停止后同标签立即重跑：旧响应成功/失败晚到均不覆盖新结果、不写错误横幅与历史", async () => {
    const pending: Record<string, { resolve: (v: DbQueryResult) => void; reject: (e: Error) => void }> = {};
    const calls: string[] = [];
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input) => {
      calls.push(input.sql);
      if (input.sql.includes("old")) {
        return new Promise<DbQueryResult>((resolve, reject) => {
          pending[input.sql.includes("old2") ? "old2" : "old1"] = { resolve, reject };
        });
      }
      if (input.sql.includes("new2")) return Promise.resolve(makeResult("new2-result"));
      return Promise.resolve(makeResult("new1-result"));
    });
    const onNotify = setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    // 场景 A：旧请求挂起 → 停止 → 立即重跑新查询成功 → 旧请求成功晚到
    fireEvent.change(editor, { target: { value: "SELECT 'old1' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls.some((s) => s.includes("old1"))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "停止标签 查询 1 的查询" }));
    await waitFor(() => expect(oxiBridge.dbCancelQuery).toHaveBeenCalledTimes(1));

    fireEvent.change(editor, { target: { value: "SELECT 'new1' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    expect(await screen.findByText("new1-result")).toBeInTheDocument();
    await act(async () => {
      pending.old1?.resolve(makeResult("old1-result"));
      await Promise.resolve();
    });
    expect(screen.getByText("new1-result")).toBeInTheDocument();
    expect(screen.queryByText("old1-result")).not.toBeInTheDocument();

    // 场景 B：旧请求挂起 → 停止 → 立即重跑新查询成功 → 旧请求失败晚到
    fireEvent.change(editor, { target: { value: "SELECT 'old2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    await waitFor(() => expect(calls.some((s) => s.includes("old2"))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "停止标签 查询 1 的查询" }));
    await waitFor(() => expect(oxiBridge.dbCancelQuery).toHaveBeenCalledTimes(2));

    fireEvent.change(editor, { target: { value: "SELECT 'new2' AS v" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    expect(await screen.findByText("new2-result")).toBeInTheDocument();
    await act(async () => {
      pending.old2?.reject(new Error("stale failure from old run"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 1 的查询" })).not.toBeInTheDocument();
    });
    expect(screen.getByText("new2-result")).toBeInTheDocument();
    expect(screen.queryByText(/stale failure from old run/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "AI 诊断修复" })).not.toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("stale failure"));
  });

  it("SQL 错误横幅与 AI 诊断入口仅作用于报错标签：切换标签隐藏，切回报错标签恢复", async () => {
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation((input) => {
      if (input.sql.includes("boom")) return Promise.reject(new Error("syntax boom"));
      return Promise.resolve(makeResult("ok-result"));
    });
    setupWorkbench();
    const editor = await findEditor();
    await waitFor(() => expect(oxiBridge.dbTestConnection).toHaveBeenCalled());

    fireEvent.change(editor, { target: { value: "SELECT boom" } });
    fireEvent.click(screen.getByRole("button", { name: "执行 SQL" }));
    expect(await screen.findByText(/syntax boom/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "AI 诊断修复" })).toBeInTheDocument();

    // 新建标签 2：标签 1 的错误横幅、AI 诊断入口与编辑器错误高亮均不串到标签 2
    createSecondQueryTab();
    const editor2 = await findEditor();
    expect(screen.queryByText(/syntax boom/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "AI 诊断修复" })).not.toBeInTheDocument();
    expect(editor2.getAttribute("data-sql-error-from")).toBeNull();
    expect(editor2.getAttribute("data-sql-error-to")).toBeNull();

    // 切回报错标签 1：错误横幅与 AI 诊断入口恢复
    fireEvent.click(screen.getByText("查询 1"));
    expect(await screen.findByText(/syntax boom/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "AI 诊断修复" })).toBeInTheDocument();
  });
});
