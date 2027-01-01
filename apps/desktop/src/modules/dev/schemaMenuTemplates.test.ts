import { describe, expect, it } from "vitest";
import {
  buildDeleteTemplate,
  buildObjectTemplate,
  buildQualifiedObjectName,
  buildUpdateTemplate,
} from "./schemaMenuTemplates";

describe("对象树 SQL 模板生成", () => {
  it("UPDATE / DELETE 模板按方言引用完整表名并带安全条件占位", () => {
    const update = buildUpdateTemplate("mysql", "shop", "orders");
    expect(update).toContain("UPDATE `shop`.`orders`");
    expect(update).toContain("SET col1 = 'val1'");
    expect(update).toContain("WHERE 1 = 0");
    const del = buildDeleteTemplate("sqlserver", "shop", "orders");
    expect(del).toContain("DELETE FROM [orders]");
    expect(del).toContain("WHERE 1 = 0");
  });

  it("按对象类型与引擎生成调用/管理模板", () => {
    expect(buildObjectTemplate("mysql", "shop", { name: "fn_a", objectType: "FUNCTION" })).toBe(
      "SELECT fn_a();",
    );
    expect(buildObjectTemplate("postgres", "public", { name: "sp_x", objectType: "PROCEDURE" })).toBe(
      "CALL sp_x();",
    );
    expect(buildObjectTemplate("oracle", "shop", { name: "seq_no", objectType: "SEQUENCE" })).toBe(
      "SELECT seq_no.NEXTVAL FROM dual;",
    );
    expect(buildObjectTemplate("sqlserver", "shop", { name: "seq_no", objectType: "SEQUENCE" })).toBe(
      "SELECT NEXT VALUE FOR [seq_no];",
    );
    expect(buildObjectTemplate("postgres", "public", { name: "seq_no", objectType: "SEQUENCE" })).toBe(
      "SELECT nextval('seq_no');",
    );
    expect(buildObjectTemplate("mysql", "shop", { name: "trg_a", objectType: "TRIGGER" })).toBe(
      "DROP TRIGGER `shop`.`trg_a`;",
    );
    // PostgreSQL 触发器必须带 ON schema.table（优先 parentTable，其次定义文本解析）
    expect(
      buildObjectTemplate("postgres", "shop", {
        name: "sales.trg_orders",
        objectType: "TRIGGER",
        parentTable: "sales.orders",
      }),
    ).toBe('DROP TRIGGER "sales"."trg_orders" ON "sales"."orders";');
    expect(
      buildObjectTemplate("postgres", "shop", {
        name: "trg_orders",
        objectType: "TRIGGER",
        parentTable: "public.orders",
      }),
    ).toBe('DROP TRIGGER "trg_orders" ON "public"."orders";');
    expect(
      buildObjectTemplate("postgres", "shop", {
        name: "trg_orders",
        objectType: "TRIGGER",
        parentTable: null,
        definition:
          "CREATE TRIGGER trg_orders AFTER INSERT ON sales.orders FOR EACH ROW EXECUTE FUNCTION audit()",
      }),
    ).toBe('DROP TRIGGER "trg_orders" ON "sales"."orders";');
    expect(buildObjectTemplate("mysql", "shop", { name: "ev_a", objectType: "EVENT" })).toBe(
      "ALTER EVENT `shop`.`ev_a` DISABLE;",
    );
    expect(buildQualifiedObjectName("shop", "orders")).toBe("shop.orders");
  });
});
