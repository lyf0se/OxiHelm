import { describe, expect, it } from "vitest";
import { buildCmSchema } from "./cmSchema";
import { resolveTableRefFromSchema } from "./sqlIdentifierAt";
import { resolveSqlTableTarget } from "./resolveSqlTableTarget";
import type { DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";

const COLS: DbColumnMeta[] = [
  { name: "id", dataType: "int", nullable: false, isPrimaryKey: true },
];

const PG_SCHEMA: DbSchemaTree = {
  databases: [
    {
      name: "appdb",
      tables: [
        { name: "orders", tableType: "TABLE", rowEstimate: 1, comment: null },
        { name: "sales.orders", tableType: "VIEW", rowEstimate: null, comment: null },
      ],
    },
  ],
};

const MYSQL_SCHEMA: DbSchemaTree = {
  databases: [
    {
      name: "shop",
      tables: [
        { name: "orders", tableType: "TABLE", rowEstimate: 1, comment: null },
        { name: "v_orders", tableType: "VIEW", rowEstimate: null, comment: null },
      ],
    },
  ],
};

describe("resolveSqlTableTarget 限定表跳转类型解析", () => {
  it("PostgreSQL 当前库节点内 schema.table 表名映射回真实节点并保留 VIEW 类型", () => {
    expect(resolveSqlTableTarget(PG_SCHEMA, "appdb", "sales", "orders")).toEqual({
      database: "appdb",
      tableName: "sales.orders",
      tableType: "VIEW",
    });
    expect(resolveSqlTableTarget(PG_SCHEMA, "appdb", "public", "orders")).toEqual({
      database: "appdb",
      tableName: "orders",
      tableType: "TABLE",
    });
    // 未知 schema 不回退到同名顶层表（回退为原样 TABLE，不误开其它表）
    expect(resolveSqlTableTarget(PG_SCHEMA, "appdb", "other", "orders")).toEqual({
      database: "other",
      tableName: "orders",
      tableType: "TABLE",
    });
  });

  it("MySQL/库.table 与未限定表名命中对应库节点并返回真实表类型", () => {
    expect(resolveSqlTableTarget(MYSQL_SCHEMA, "shop", "shop", "v_orders")).toEqual({
      database: "shop",
      tableName: "v_orders",
      tableType: "VIEW",
    });
    expect(resolveSqlTableTarget(MYSQL_SCHEMA, "shop", null, "orders")).toEqual({
      database: "shop",
      tableName: "orders",
      tableType: "TABLE",
    });
    expect(resolveSqlTableTarget(null, "shop", "shop", "orders")).toEqual({
      database: "shop",
      tableName: "orders",
      tableType: "TABLE",
    });
  });
});

describe("PostgreSQL 树形（库节点 + schema.table 表名）下的补全命名空间", () => {
  it("为 sales/public 建立 schema 子命名空间且未知 schema 不回退顶层同名表", () => {
    const ns = buildCmSchema(
      PG_SCHEMA,
      [],
      "appdb",
      {
        appdb: {
          orders: COLS,
          "sales.orders": [{ name: "total", dataType: "numeric", nullable: true, isPrimaryKey: false }],
        },
      },
      "postgres",
    );
    expect(resolveTableRefFromSchema(ns, ["sales", "orders"])).toEqual({
      database: "sales",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["public", "orders"])).toEqual({
      database: "public",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["orders"])).toEqual({ database: null, table: "orders" });
    expect(resolveTableRefFromSchema(ns, ["other", "orders"])).toBeNull();
    const salesNs = (ns as Record<string, Record<string, Array<{ label: string }>>>).sales;
    expect(salesNs.orders.map((c) => c.label)).toEqual(["total"]);
  });
});

const MSSQL_SCHEMA: DbSchemaTree = {
  databases: [
    {
      name: "appdb",
      tables: [
        { name: "dbo.orders", tableType: "TABLE", rowEstimate: 1, comment: null },
        { name: "sales.orders", tableType: "VIEW", rowEstimate: null, comment: null },
      ],
    },
  ],
};

describe("SQL Server 限定名导航（复审回归）", () => {
  it("cmSchema 为 SQL Server 建立 sales/dbo schema 命名空间并解析限定链", () => {
    const ns = buildCmSchema(
      MSSQL_SCHEMA,
      [],
      "appdb",
      {
        appdb: {
          "dbo.orders": [{ name: "id", dataType: "int", nullable: false, isPrimaryKey: true }],
          "sales.orders": [
            { name: "total", dataType: "decimal(10,2)", nullable: true, isPrimaryKey: false },
          ],
        },
      },
      "sqlserver",
    );
    expect(resolveTableRefFromSchema(ns, ["sales", "orders"])).toEqual({
      database: "sales",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["dbo", "orders"])).toEqual({
      database: "dbo",
      table: "orders",
    });
    expect(resolveTableRefFromSchema(ns, ["other", "orders"])).toBeNull();
    const root = ns as Record<string, Record<string, Array<{ label: string }>>>;
    expect(root.sales.orders.map((c) => c.label)).toEqual(["total"]);
    expect(root.dbo.orders.map((c) => c.label)).toEqual(["id"]);
  });

  it("resolveSqlTableTarget 将 sales.orders / dbo.orders 映射回真实节点与类型", () => {
    expect(resolveSqlTableTarget(MSSQL_SCHEMA, "appdb", "sales", "orders")).toEqual({
      database: "appdb",
      tableName: "sales.orders",
      tableType: "VIEW",
    });
    expect(resolveSqlTableTarget(MSSQL_SCHEMA, "appdb", "dbo", "orders")).toEqual({
      database: "appdb",
      tableName: "dbo.orders",
      tableType: "TABLE",
    });
    // SQL Server 默认 schema 裸表名（dbo 折叠显示）场景
    const bareSchema: DbSchemaTree = {
      databases: [
        {
          name: "appdb",
          tables: [{ name: "orders", tableType: "VIEW", rowEstimate: null, comment: null }],
        },
      ],
    };
    expect(resolveSqlTableTarget(bareSchema, "appdb", "dbo", "orders")).toEqual({
      database: "appdb",
      tableName: "orders",
      tableType: "VIEW",
    });
  });
});
