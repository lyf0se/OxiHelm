import { fireEvent, render, screen } from "@testing-library/react";
import { MSSQL, PLSQL, StandardSQL } from "@codemirror/lang-sql";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { resolveCodeMirrorDialect, SqlCodeMirror } from "./SqlCodeMirror";
import { ClickHouseSQL } from "./sqlDialects";
import type { SqlEditorHandle } from "./SqlCodeMirror";
import { buildCmSchema } from "./cmSchema";
import { identifierChainAt, resolveTableRefFromSchema } from "./sqlIdentifierAt";
import type { DbColumnMeta, DbSchemaTree } from "../../types/oxihelm";

const schemaTree: DbSchemaTree = {
  databases: [
    {
      name: "shop",
      tables: [{ name: "orders", tableType: "TABLE", rowEstimate: 10, comment: null }],
    },
    {
      name: "analytics",
      tables: [{ name: "events", tableType: "TABLE", rowEstimate: 10, comment: null }],
    },
  ],
};

const orderCols: DbColumnMeta[] = [
  { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
  { name: "note", dataType: "varchar(64)", nullable: true, isPrimaryKey: false, comment: "订单备注" },
];

describe("P1-4 SQL 编辑器增强", () => {
  it("SQL Server / Oracle / ClickHouse 映射到对应 CodeMirror 方言", () => {
    expect(resolveCodeMirrorDialect("sqlserver")).toBe(MSSQL);
    expect(resolveCodeMirrorDialect("oracle")).toBe(PLSQL);
    expect(resolveCodeMirrorDialect("clickhouse")).toBe(ClickHouseSQL);
    expect(resolveCodeMirrorDialect("clickhouse")).not.toBe(StandardSQL);
    expect(resolveCodeMirrorDialect("mysql")).not.toBe(StandardSQL);
  });

  it("补全项保留类型 detail 并在 info 中补充主键/非空/默认值/注释", () => {
    const schema = { databases: [schemaTree.databases[0]] };
    const ns = buildCmSchema(schema, [], "shop", { shop: { orders: orderCols } }) as Record<
      string,
      Array<{ label: string; detail?: string; info?: string }>
    >;
    const cols = ns.orders;
    expect(cols).toHaveLength(2);
    expect(cols[0].detail).toBe("bigint");
    expect(cols[0].info).toContain("主键 PK");
    expect(cols[0].info).toContain("NOT NULL");
    expect(cols[1].detail).toBe("varchar(64)");
    expect(cols[1].info).toContain("注释: 订单备注");
    expect(cols[1].info).not.toContain("主键");
  });

  it("点分标识符解析：库.表、表.列与未限定表名命中 Schema，别名/列名不命中", () => {
    const ns = buildCmSchema({ databases: schemaTree.databases }, [], "shop", {
      shop: { orders: orderCols },
    });
    const sql = "SELECT orders.id, shop.orders.note, analytics.events.x FROM shop.orders WHERE o.id = 1";
    const dbTable = identifierChainAt(sql, sql.indexOf("shop.orders.note") + 2);
    expect(dbTable).toEqual(["shop", "orders", "note"]);
    expect(resolveTableRefFromSchema(ns, dbTable)).toEqual({ database: "shop", table: "orders" });

    const tableCol = identifierChainAt(sql, sql.indexOf("orders.id") + 1);
    expect(resolveTableRefFromSchema(ns, tableCol)).toEqual({ database: null, table: "orders" });

    const crossDb = identifierChainAt(sql, sql.indexOf("analytics.events"));
    expect(resolveTableRefFromSchema(ns, crossDb)).toEqual({
      database: "analytics",
      table: "events",
    });

    const alias = identifierChainAt(sql, sql.indexOf("o.id"));
    expect(resolveTableRefFromSchema(ns, alias)).toBeNull();

    const columnOnly = identifierChainAt(sql, sql.indexOf("orders.id")); // 光标在表名起点仍解析整个链
    expect(resolveTableRefFromSchema(ns, columnOnly)?.table).toBe("orders");
  });

  it("兜底编辑器支持拖拽文本插入、Ctrl+Click 跳表与错误态标记", () => {
    const onChange = vi.fn();
    const onOpenTableRef = vi.fn();
    const ns = buildCmSchema({ databases: schemaTree.databases }, [], "shop", {
      shop: { orders: orderCols },
    });
    render(
      <SqlCodeMirror
        value="SELECT * FROM "
        kind="mysql"
        schema={ns}
        dbPrefs={DEFAULT_DB_PREFS}
        onChange={onChange}
        onRunSelectionOrCurrent={vi.fn()}
        onRunAll={vi.fn()}
        onOpenTableRef={onOpenTableRef}
        errorMessage={'near "FROM": syntax error'}
      />,
    );
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(textarea.getAttribute("data-sql-error")).toBe("1");

    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    fireEvent.drop(textarea, {
      dataTransfer: { getData: () => "orders" },
    });
    expect(onChange).toHaveBeenCalledWith("SELECT * FROM orders");

    const jumpSql = "SELECT * FROM orders";
    onChange.mockClear();
    const { container } = render(
      <SqlCodeMirror
        value={jumpSql}
        kind="mysql"
        schema={ns}
        dbPrefs={DEFAULT_DB_PREFS}
        onChange={onChange}
        onRunSelectionOrCurrent={vi.fn()}
        onRunAll={vi.fn()}
        onOpenTableRef={onOpenTableRef}
      />,
    );
    const box = container.querySelector("textarea") as HTMLTextAreaElement;
    box.setSelectionRange(jumpSql.indexOf("orders") + 2, jumpSql.indexOf("orders") + 2);
    fireEvent.click(box, { ctrlKey: true });
    expect(onOpenTableRef).toHaveBeenCalledWith(null, "orders");
  });
});

describe("P1-4 修复：errorRange 全文坐标优先与选区范围句柄", () => {
  it("传入 errorRange 时优先使用全文坐标而非在 value 中重新定位；未传时保持旧行为", () => {
    const ns = buildCmSchema({ databases: schemaTree.databases }, [], "shop", {});
    render(
      <SqlCodeMirror
        value={"SELECT 1 AS a;\nSELECT * FORM broken;"}
        kind="mysql"
        schema={ns}
        dbPrefs={DEFAULT_DB_PREFS}
        onChange={vi.fn()}
        onRunSelectionOrCurrent={vi.fn()}
        onRunAll={vi.fn()}
        errorMessage={"Incorrect syntax near 'FORM'."}
        errorRange={{ from: 24, to: 28 }}
      />,
    );
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.getAttribute("data-sql-error-from")).toBe("24");
    expect(textarea.getAttribute("data-sql-error-to")).toBe("28");
  });

  it("兜底编辑器句柄暴露 getSelectionRange：无选区返回 null，有选区返回起止偏移", () => {
    const ns = buildCmSchema({ databases: schemaTree.databases }, [], "shop", {});
    const holder: { current: SqlEditorHandle | null } = { current: null };
    render(
      <SqlCodeMirror
        ref={(instance) => {
          holder.current = instance;
        }}
        value="SELECT 1; SELECT 2;"
        kind="mysql"
        schema={ns}
        dbPrefs={DEFAULT_DB_PREFS}
        onChange={vi.fn()}
        onRunSelectionOrCurrent={vi.fn()}
        onRunAll={vi.fn()}
      />,
    );
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    textarea.setSelectionRange(3, 3);
    const handle = holder.current as SqlEditorHandle | null;
    expect(handle?.getSelectionRange()).toBeNull();
    textarea.setSelectionRange(10, 18);
    expect(handle?.getSelectionRange()).toEqual({ from: 10, to: 18 });
    expect(handle?.getSelectedText()).toBe("SELECT 2");
  });
});
