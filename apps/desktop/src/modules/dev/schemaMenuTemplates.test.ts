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
    expect(buildObjectTemplate("mysql", "shop", { name: "ev_a", objectType: "EVENT" })).toBe(
      "ALTER EVENT `shop`.`ev_a` DISABLE;",
    );
    expect(buildQualifiedObjectName("shop", "orders")).toBe("shop.orders");
  });
});
