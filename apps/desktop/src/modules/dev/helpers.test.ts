import { describe, expect, it } from "vitest";
import {
  buildTableSelectSql,
  findTableTriggers,
  MAX_TABLE_PAGE_SIZE,
  simpleFormatSql,
} from "./helpers";
import { formatSqlWithLexer, tokenizeSqlForFormat } from "./sqlFormatLexer";
import type { DbObjectNode } from "../../types/oxihelm";

function trigger(name: string, parentTable?: string | null, definition?: string | null): DbObjectNode {
  return {
    name,
    objectType: "TRIGGER",
    parentTable,
    definition,
    comment: null,
  };
}

describe("simpleFormatSql 词法格式化器", () => {
  it("顶层子句换行缩进并对关键字统一大小写", () => {
    const out = simpleFormatSql(
      "select id, name from users where id = 1 and name = 'x' order by id desc limit 10",
      "upper",
      2,
    );
    expect(out).toBe(
      [
        "SELECT",
        "  id,",
        "  name",
        "FROM",
        "  users",
        "WHERE",
        "  id = 1 AND name = 'x'",
        "ORDER BY",
        "  id DESC",
        "LIMIT 10",
      ].join("\n"),
    );
  });

  it("字符串字面量、注释与引号标识符中的关键字和逗号保持原样", () => {
    const raw =
      "select `from`, \"where, x\" from t where note = 'a, FROM b' and c = 'it\\'s WHERE' -- FROM 注释\n and d = $$select, from$$";
    const out = simpleFormatSql(raw, "lower", 2);
    expect(out).toContain("'a, FROM b'");
    expect(out).toContain("'it\\'s WHERE'");
    expect(out).toContain("-- FROM 注释");
    expect(out).toContain("$$select, from$$");
    expect(out).toContain("`from`");
    expect(out).toContain('"where, x"');
    expect(out).toMatch(/^select\n {2}`from`,\n {2}"where, x"\nfrom\n {2}t\nwhere\n/);
  });

  it("括号内逗号不换行，顶层逗号分行；函数调用与 IN 列表空格合理", () => {
    const out = simpleFormatSql(
      "SELECT count(*), coalesce(a, b) FROM t WHERE a IN (1, 2) AND b = f(x, y)",
      "upper",
      2,
    );
    expect(out).toContain("  count(*),");
    expect(out).toContain("  coalesce(a, b)");
    expect(out).toContain("a IN (1, 2) AND b = f(x, y)");
    expect(out.split("\n").filter((l) => l.includes("count(*)")).length).toBe(1);
  });

  it("JOIN / UPDATE SET / 多语句格式化", () => {
    const joinOut = simpleFormatSql(
      "select a.id from a left join b on a.id = b.a_id inner join c on c.id = b.c_id",
    );
    expect(joinOut).toContain("LEFT JOIN b ON a.id = b.a_id");
    expect(joinOut).toContain("INNER JOIN c ON c.id = b.c_id");

    const updateOut = simpleFormatSql("update t set a = 1, b = 2 where id = 3", "upper", 2);
    expect(updateOut).toBe("UPDATE t\nSET\n  a = 1,\n  b = 2\nWHERE\n  id = 3");

    const multi = simpleFormatSql("select 1; select 2;", "lower", 2);
    expect(multi).toBe("select\n  1;\nselect\n  2;");
  });

  it("preserve 模式不改写关键字大小写，空输入返回空串，格式化幂等", () => {
    const raw = "Select a From t Where x = 'From'";
    expect(simpleFormatSql(raw, "preserve")).toContain("Select");
    expect(simpleFormatSql(raw, "preserve")).toContain("From");
    expect(simpleFormatSql("   \n\t ", "upper")).toBe("");
    const once = formatSqlWithLexer(raw, "upper", 2);
    expect(formatSqlWithLexer(once, "upper", 2)).toBe(once);
  });

  it("SQL Server 方括号标识符与 PostgreSQL 类型转换不被打断", () => {
    const mssql = simpleFormatSql("select [Order], [From] from [dbo].[Orders]", "lower", 2);
    expect(mssql).toContain("[Order],");
    expect(mssql).toContain("[From]");
    expect(mssql).toContain("[dbo].[Orders]");
    const cast = simpleFormatSql("select x::int from t", "upper", 2);
    expect(cast).toContain("x::int");
  });

  it("词法切分不产生关键字误伤：未闭合字符串与块注释整体保留", () => {
    const tokens = tokenizeSqlForFormat("select 'unterminated FROM where");
    expect(tokens.some((t) => t.kind === "string" && t.text.includes("FROM where"))).toBe(true);
    const block = tokenizeSqlForFormat("select /* a /* nested */ still FROM */ 1");
    expect(block.some((t) => t.kind === "blockComment" && t.text === "/* a /* nested */ still FROM */")).toBe(true);
  });
});

describe("findTableTriggers 严格表归属匹配", () => {
  const buildSchemas = (objects: DbObjectNode[]) => ({
    "c1": { databases: [{ name: "shop", objects }] },
  });

  it("parentTable 精确匹配表名或限定名末段，不做子串匹配", () => {
    const objects = [
      trigger("trg_orders_ok", "orders"),
      trigger("trg_orders_db", "shop.orders"),
      trigger("trg_orders_schema", "public.orders"),
      trigger("trg_orders_quoted", "`shop`.`orders`"),
      trigger("trg_audit", "orders_audit"),
      trigger("trg_other", "public.orders_audit"),
    ];
    const found = findTableTriggers(buildSchemas(objects), "c1", "shop", "orders");
    expect(found.map((o) => o.name)).toEqual([
      "trg_orders_ok",
      "trg_orders_db",
      "trg_orders_schema",
      "trg_orders_quoted",
    ]);
  });

  it("parentTable 存在但与目标表不符时不再回退 definition 子串", () => {
    const objects = [trigger("trg_mismatch", "orders_audit", "CREATE TRIGGER trg_mismatch ON orders ...")];
    expect(findTableTriggers(buildSchemas(objects), "c1", "shop", "orders")).toEqual([]);
  });

  it("parentTable 缺失时按词边界解析定义中的 ON [schema.]table", () => {
    const objects = [
      trigger("trg_def_ok", null, "CREATE TRIGGER trg_def_ok AFTER INSERT ON orders FOR EACH ROW ..."),
      trigger("trg_def_quoted", null, "CREATE TRIGGER trg_def_quoted AFTER UPDATE ON `shop`.`orders` FOR EACH ROW"),
      trigger("trg_def_bracket", null, "CREATE TRIGGER [trg_def_bracket] ON [dbo].[orders] AFTER DELETE AS ..."),
      trigger("trg_def_prefix", null, "CREATE TRIGGER trg_def_prefix AFTER INSERT ON orders_audit FOR EACH ROW"),
      trigger("trg_def_missing", null, "CREATE TRIGGER trg_def_missing AFTER INSERT ON public.orders_archive"),
      trigger("trg_def_none", null, null),
    ];
    const found = findTableTriggers(buildSchemas(objects), "c1", "shop", "orders");
    expect(found.map((o) => o.name)).toEqual(["trg_def_ok", "trg_def_quoted", "trg_def_bracket"]);
  });

  it("仅返回 TRIGGER 对象，未知连接/库返回空数组", () => {
    const objects: DbObjectNode[] = [
      { name: "fn_orders", objectType: "FUNCTION", parentTable: "orders" },
      ...[],
    ];
    expect(findTableTriggers(buildSchemas(objects), "c1", "shop", "orders")).toEqual([]);
    expect(findTableTriggers({}, "c1", "shop", "orders")).toEqual([]);
    expect(
      findTableTriggers({ c1: { databases: [{ name: "other" }] } }, "c1", "shop", "orders"),
    ).toEqual([]);
  });
});

describe("buildTableSelectSql 分页上限放宽", () => {
  it("允许到 2000 行并钳制越界值（MySQL 与 SQL Server）", () => {
    expect(MAX_TABLE_PAGE_SIZE).toBe(2000);
    expect(buildTableSelectSql("mysql", "shop", "orders", "", "", 1, 2000)).toContain("LIMIT 2000");
    expect(buildTableSelectSql("mysql", "shop", "orders", "", "", 1, 9999)).toContain("LIMIT 2000");
    expect(buildTableSelectSql("sqlserver", "shop", "orders", "", "", 1, 2000)).toContain("TOP 2000");
    expect(buildTableSelectSql("mysql", "shop", "orders", "", "", 2, 1000)).toContain(
      "LIMIT 1000 OFFSET 1000",
    );
  });

  it("Oracle 分页使用 OFFSET/FETCH 行限制子句且不生成 LIMIT", () => {
    const first = buildTableSelectSql("oracle", "shop", "orders", "id > 1", "id desc", 1, 100);
    expect(first).toBe(
      'SELECT * FROM "orders" WHERE id > 1 ORDER BY id desc OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY;',
    );
    expect(first).not.toContain("LIMIT");
    const second = buildTableSelectSql("oracle", "shop", "orders", "", "", 3, 50);
    expect(second).toContain("OFFSET 100 ROWS FETCH NEXT 50 ROWS ONLY");
    expect(second).not.toContain("LIMIT");
    const clamped = buildTableSelectSql("oracle", "shop", "orders", "", "", 1, 9999);
    expect(clamped).toContain("OFFSET 0 ROWS FETCH NEXT 2000 ROWS ONLY");
    expect(clamped).not.toContain("LIMIT");
  });
});
