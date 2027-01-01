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

    // 标签 1 随后完成：清理其运行指示，结果按既有逻辑写回连接结果区
    await act(async () => {
      resolveTab1(makeResult("tab1"));
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "停止标签 查询 1 的查询" })).not.toBeInTheDocument();
      expect(screen.getByText("tab1")).toBeInTheDocument();
    });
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
