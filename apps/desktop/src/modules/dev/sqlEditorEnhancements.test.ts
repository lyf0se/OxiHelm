import { describe, expect, it } from "vitest";
import { ClickHouseSQL } from "./sqlDialects";
import { extractSqlParams, formatSqlParamLiteral, substituteSqlParams } from "./sqlParams";
import { findUnusedCteColumns } from "./sqlCteColumns";

describe("ClickHouse 方言", () => {
  it("定义 ClickHouse 专属关键字、类型与函数", () => {
    const keywords = (ClickHouseSQL.spec.keywords ?? "").toLowerCase();
    expect(keywords).toContain("prewhere");
    expect(keywords).toContain("settings");
    expect(keywords).toContain("final");
    expect(ClickHouseSQL.spec.types?.toLowerCase()).toContain("uint64");
    expect(ClickHouseSQL.spec.types?.toLowerCase()).toContain("datetime64");
    expect(ClickHouseSQL.spec.builtin?.toLowerCase()).toContain("uniqexact");
    expect(ClickHouseSQL.spec.builtin?.toLowerCase()).toContain("arrayjoin");
    expect(ClickHouseSQL.spec.hashComments).toBe(true);
    // 保留标准 SQL 关键字
    expect(keywords).toContain("select");
  });
});

describe("参数化 SQL", () => {
  it("提取命名参数并跳过字符串、注释、类型转换与赋值", () => {
    const sql =
      "SELECT id, :name, 'a:b', \"c:d\", `e:f`, $$g:h$$, x::int, y FROM t -- :ignored\nWHERE role = :role AND note <> ':not' /* :hidden */ AND k = :name";
    expect(extractSqlParams(sql)).toEqual(["name", "role"]);
    expect(extractSqlParams("SELECT 1")).toEqual([]);
    expect(extractSqlParams("SELECT :a, :b_2, :a")).toEqual(["a", "b_2"]);
  });

  it("按方言转义字面量并支持 NULL", () => {
    expect(formatSqlParamLiteral("O'Brien")).toBe("'O''Brien'");
    expect(formatSqlParamLiteral("C:\\tmp", "mysql")).toBe("'C:\\\\tmp'");
    expect(formatSqlParamLiteral("C:\\tmp", "postgres")).toBe("'C:\\tmp'");
    expect(formatSqlParamLiteral("x\\'y", "mariadb")).toBe("'x\\\\''y'");
    expect(formatSqlParamLiteral(null)).toBe("NULL");
  });

  it("替换已提供参数并保留未提供参数原样", () => {
    const sql = "SELECT * FROM users WHERE name = :name AND age > :age AND deleted_at IS :deleted";
    const out = substituteSqlParams(
      sql,
      { name: "O'Brien", age: "18", deleted: null },
      "postgres",
    );
    expect(out).toBe("SELECT * FROM users WHERE name = 'O''Brien' AND age > '18' AND deleted_at IS NULL");
    expect(substituteSqlParams(sql, { name: "x" }, "mysql")).toContain(":age");
    expect(substituteSqlParams(sql, { name: "x" }, "mysql")).toContain("'x'");
  });
});

describe("CTE 未使用列淡化", () => {
  it("标出续查询未限定引用的 CTE 列范围", () => {
    const sql = "WITH recent AS (SELECT id, name, email FROM users) SELECT r.id FROM recent r";
    const unused = findUnusedCteColumns(sql);
    expect(unused.map((u) => u.column)).toEqual(["name", "email"]);
    for (const u of unused) {
      expect(sql.slice(u.from, u.to)).toBe(u.column);
      expect(u.cte).toBe("recent");
    }
  });

  it("支持显式列清单与 AS 别名、忽略字符串中的伪 CTE", () => {
    const sql = "WITH c(a, b, c) AS (SELECT 1, 2, 3), d AS (SELECT x AS keep_me, y AS drop_me FROM t) SELECT c.a, d.keep_me FROM c, d";
    const unused = findUnusedCteColumns(sql);
    expect(unused.map((u) => `${u.cte}.${u.column}`)).toEqual(["c.b", "c.c", "d.drop_me"]);
    for (const u of unused) {
      expect(sql.slice(u.from, u.to)).toBe(u.column);
    }
    expect(findUnusedCteColumns("SELECT 'WITH c(a) AS (SELECT 1) SELECT c.a FROM c'")).toEqual([]);
  });

  it("外层使用通配或没有任何限定列引用时不淡化（保守策略）", () => {
    expect(findUnusedCteColumns("WITH c(a, b) AS (SELECT 1, 2) SELECT * FROM c")).toEqual([]);
    expect(findUnusedCteColumns("WITH c(a, b) AS (SELECT 1, 2) SELECT c.* FROM c")).toEqual([]);
    expect(findUnusedCteColumns("WITH c(a, b) AS (SELECT 1, 2) SELECT a FROM c")).toEqual([]);
    expect(findUnusedCteColumns("WITH c(a, b) AS (SELECT 1, 2) SELECT 1")).toEqual([]);
    expect(findUnusedCteColumns("SELECT 1")).toEqual([]);
  });

  it("多 CTE 链中仅对存在限定引用的 CTE 生效", () => {
    const sql =
      "WITH a(x, y) AS (SELECT 1, 2), b AS (SELECT x FROM a) SELECT b.x FROM b";
    const unused = findUnusedCteColumns(sql);
    // a 仅在 b 中被非限定引用 → 跳过；b 仅 x 被外层引用且无其它列
    expect(unused).toEqual([]);
    const sql2 =
      "WITH a(x, y, z) AS (SELECT 1, 2, 3), b AS (SELECT a.x FROM a) SELECT b.x FROM b";
    const unused2 = findUnusedCteColumns(sql2);
    expect(unused2.map((u) => `${u.cte}.${u.column}`)).toEqual(["a.y", "a.z"]);
  });
});
