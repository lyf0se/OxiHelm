import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTableDraftRowInsertion } from "./useTableDraftRowInsertion";
import type { TableViewerTab } from "./helpers";
import type { ConnectionSummary, DbColumnMeta } from "../../types/oxihelm";
import type { PendingInsertRowSpec } from "../devSqlMutation";

const CONN: ConnectionSummary = {
  id: "mysql-draft",
  name: "测试 MySQL",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop",
  color: "#00618A",
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const COLUMNS: DbColumnMeta[] = [
  { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
  { name: "name", dataType: "varchar(32)", nullable: true, isPrimaryKey: false },
];

function tableTab(overrides: Partial<TableViewerTab> = {}): TableViewerTab {
  return {
    id: "t-orders",
    kind: "table",
    title: "orders",
    database: "shop",
    tableName: "orders",
    whereClause: "",
    orderByClause: "",
    page: 1,
    pageSize: 100,
    viewMode: "data",
    result: {
      columns: ["id", "name"],
      rows: [[1, "a"]],
      affectedRows: 0,
      elapsedMs: 1,
      truncated: false,
      message: "ok",
    },
    structure: { database: "shop", table: "orders", columns: COLUMNS, ddl: null },
    loading: false,
    loadingStructure: false,
    lastSql: "",
    ...overrides,
  };
}

describe("useTableDraftRowInsertion 表网格草稿行接线", () => {
  it("批量粘贴与克隆行追加到 pendingInsertsByTab 并通知", () => {
    const setter = vi.fn();
    const onNotify = vi.fn();
    let seq = 0;
    const { result } = renderHook(() =>
      useTableDraftRowInsertion({
        connection: CONN,
        activeTab: tableTab(),
        setPendingInsertsByTab: setter,
        onNotify,
        nextTempId: () => `tmp-${seq++}`,
      }),
    );

    act(() => result.current.handleBulkPasteRows([["10", "paste"]], 0));
    const pasteUpdater = setter.mock.calls[0][0] as (
      prev: Record<string, PendingInsertRowSpec[]>,
    ) => Record<string, PendingInsertRowSpec[]>;
    const afterPaste = pasteUpdater({});
    expect(afterPaste["t-orders"]).toHaveLength(1);
    expect(afterPaste["t-orders"][0].fields.name).toEqual({
      value: "paste",
      isNull: false,
      useDefault: false,
    });
    expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("1 行待提交草稿"));

    act(() => result.current.handleCloneRows([[1, "clone"]], 0));
    const cloneUpdater = setter.mock.calls[1][0] as (
      prev: Record<string, PendingInsertRowSpec[]>,
    ) => Record<string, PendingInsertRowSpec[]>;
    const afterClone = cloneUpdater(afterPaste);
    expect(afterClone["t-orders"]).toHaveLength(2);
    expect(afterClone["t-orders"][1].fields.id).toEqual({
      value: "1",
      isNull: false,
      useDefault: false,
    });
  });

  it("只读连接、视图标签与缺少字段列表时不产生草稿行", () => {
    const setter = vi.fn();
    const onNotify = vi.fn();
    const readOnlyConn = { ...CONN, readOnly: true };
    const { result: ro } = renderHook(() =>
      useTableDraftRowInsertion({
        connection: readOnlyConn,
        activeTab: tableTab(),
        setPendingInsertsByTab: setter,
        onNotify,
        nextTempId: () => "x",
      }),
    );
    act(() => ro.current.handleBulkPasteRows([["1"]], 0));
    expect(setter).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("只读"));

    const { result: view } = renderHook(() =>
      useTableDraftRowInsertion({
        connection: CONN,
        activeTab: tableTab({ isView: true }),
        setPendingInsertsByTab: setter,
        onNotify,
        nextTempId: () => "x",
      }),
    );
    act(() => view.current.handleCloneRows([[1]], 0));
    expect(setter).not.toHaveBeenCalled();

    const { result: empty } = renderHook(() =>
      useTableDraftRowInsertion({
        connection: CONN,
        activeTab: tableTab({ result: null, structure: null }),
        setPendingInsertsByTab: setter,
        onNotify,
        nextTempId: () => "x",
      }),
    );
    act(() => empty.current.handleBulkPasteRows([["1"]], 0));
    expect(setter).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("未能获取表字段列表"));
  });
});
