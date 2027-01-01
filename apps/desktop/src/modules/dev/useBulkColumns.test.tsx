import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { useBulkColumns } from "./useBulkColumns";
import type { ConnectionSummary, DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";

const CONN: ConnectionSummary = {
  id: "mysql-bulk",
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

function col(name: string): DbColumnMeta {
  return { name, dataType: "int", nullable: false, isPrimaryKey: name === "id" };
}

function makeSchema(tableNames: string[]): DbSchemaTree {
  return {
    databases: [
      {
        name: "shop",
        tables: tableNames.map((name) => ({
          name,
          tableType: "TABLE",
          rowEstimate: 1,
          comment: null,
        })),
      },
    ],
  };
}

const LOADED = { "mysql-bulk::shop": true };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useBulkColumns 结构变更缓存失效", () => {
  it("首次加载全库列目录，对象树身份不变时不重复请求", async () => {
    const spy = vi.spyOn(oxiBridge, "dbTableColumnsBulk").mockResolvedValue({
      database: "shop",
      columnsByTable: { orders: [col("id"), col("amount")] },
    });
    const schema = makeSchema(["orders"]);
    const { result, rerender } = renderHook(
      ({ tree }: { tree: DbSchemaTree }) => useBulkColumns(CONN, "shop", LOADED, tree),
      { initialProps: { tree: schema } },
    );

    await waitFor(() => {
      expect(result.current["mysql-bulk::shop"]?.orders?.map((c) => c.name)).toEqual([
        "id",
        "amount",
      ]);
    });
    expect(spy).toHaveBeenCalledTimes(1);

    rerender({ tree: schema });
    await act(async () => {
      await Promise.resolve();
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("建表/改表/刷新后 currentSchema 替换为新对象时失效缓存并重新拉取", async () => {
    const spy = vi
      .spyOn(oxiBridge, "dbTableColumnsBulk")
      .mockResolvedValueOnce({
        database: "shop",
        columnsByTable: { orders: [col("id")] },
      })
      .mockResolvedValueOnce({
        database: "shop",
        columnsByTable: { orders: [col("id"), col("status")], items: [col("id"), col("sku")] },
      });

    const { result, rerender } = renderHook(
      ({ tree }: { tree: DbSchemaTree }) => useBulkColumns(CONN, "shop", LOADED, tree),
      { initialProps: { tree: makeSchema(["orders"]) } },
    );
    await waitFor(() => {
      expect(result.current["mysql-bulk::shop"]?.orders?.map((c) => c.name)).toEqual(["id"]);
    });

    rerender({ tree: makeSchema(["orders", "items"]) });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(2);
      expect(result.current["mysql-bulk::shop"]?.orders?.map((c) => c.name)).toEqual([
        "id",
        "status",
      ]);
      expect(result.current["mysql-bulk::shop"]?.items?.map((c) => c.name)).toEqual([
        "id",
        "sku",
      ]);
    });
  });

  it("旧代际在途请求晚到时不覆盖失效后的新列目录", async () => {
    let resolveOld: (value: { database: string; columnsByTable: Record<string, DbColumnMeta[]> }) => void =
      () => {};
    const oldPromise = new Promise<{ database: string; columnsByTable: Record<string, DbColumnMeta[]> }>(
      (resolve) => {
        resolveOld = resolve;
      },
    );
    const spy = vi
      .spyOn(oxiBridge, "dbTableColumnsBulk")
      .mockImplementationOnce(() => oldPromise)
      .mockResolvedValueOnce({
        database: "shop",
        columnsByTable: { orders: [col("id"), col("fresh")] },
      });

    const { result, rerender } = renderHook(
      ({ tree }: { tree: DbSchemaTree }) => useBulkColumns(CONN, "shop", LOADED, tree),
      { initialProps: { tree: makeSchema(["orders"]) } },
    );
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });

    rerender({ tree: makeSchema(["orders", "items"]) });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(2);
      expect(result.current["mysql-bulk::shop"]?.orders?.map((c) => c.name)).toEqual([
        "id",
        "fresh",
      ]);
    });

    await act(async () => {
      resolveOld({ database: "shop", columnsByTable: { orders: [col("stale")] } });
      await oldPromise;
    });
    expect(result.current["mysql-bulk::shop"]?.orders?.map((c) => c.name)).toEqual(["id", "fresh"]);
  });
});
