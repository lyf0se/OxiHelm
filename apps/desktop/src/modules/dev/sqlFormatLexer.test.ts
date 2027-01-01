import { describe, expect, it } from "vitest";
import { formatSqlWithLexer, tokenizeSqlForFormat } from "./sqlFormatLexer";

describe("P1-4 修复：SQL 格式化不篡改合法语法 token", () => {
  it("保留 PG 位置参数、命名参数、MySQL 变量、科学计数、JSON 操作符与转义方括号标识符", () => {
    const raw =
      "SELECT $1, :name, @x, @@version, 1e-3, 1E+10, data ?| array['a'], [a]]b] FROM t WHERE x::int = $2";
    const out = formatSqlWithLexer(raw, "upper", 2);
    for (const token of [
      "$1",
      ":name",
      "@x",
      "@@version",
      "1e-3",
      "1E+10",
      "?|",
      "[a]]b]",
      "x::int",
      "$2",
    ]) {
      expect(out).toContain(token);
    }
    // token 内部不得被插入空格
    expect(out).not.toMatch(/\$\s+1/);
    expect(out).not.toMatch(/:\s+name/);
    expect(out).not.toMatch(/@\s+x/);
    expect(out).not.toContain("1e -3");
    expect(out).not.toContain("1e- 3");
    expect(out).not.toMatch(/\?\s+\|/);
    expect(out).not.toContain("[a]] b]");
  });

  it("JSON/包含类多字符操作符与十六进制/小数/指数数字作为完整 token 保留", () => {
    const raw =
      "SELECT a @> b, c <@ d, e #- '{x}', f #> '{a}', g #>> '{a,b}', h -> 'k', i ->> 'k', j ?& array['1'], k <=> l, m !~* 'x', 0xFF, .5, 12.34e-5 FROM t";
    const out = formatSqlWithLexer(raw, "upper", 2);
    for (const token of [
      "@>",
      "<@",
      "#-",
      "#>",
      "#>>",
      "->",
      "->>",
      "?&",
      "<=>",
      "!~*",
      "0xFF",
      ".5",
      "12.34e-5",
    ]) {
      expect(out).toContain(token);
    }
    expect(out).not.toMatch(/@\s+>/);
    expect(out).not.toMatch(/<\s+@/);
    expect(out).not.toMatch(/0x\s+FF/);
    expect(out).not.toContain("12.34e -5");
    expect(out).not.toContain("12.34e- 5");
  });

  it("字符串字面量、注释与美元引号中的伪 token 原样保留", () => {
    const raw =
      "SELECT '$1 :name @x 1e-3 ?| [a]]b]' AS s, $$ $1 :name $$ AS d /* :name $1 */ -- @x 1e-3\nFROM t";
    const out = formatSqlWithLexer(raw, "upper", 2);
    expect(out).toContain("'$1 :name @x 1e-3 ?| [a]]b]'");
    expect(out).toContain("$$ $1 :name $$");
    expect(out).toContain("/* :name $1 */");
    expect(out).toContain("-- @x 1e-3");
  });

  it("词法 token 文本与幂等性：格式化两次结果稳定且不拆 token", () => {
    const raw =
      "select $1, :name, @x, @@version, 1e-3, 1E+10, data ?| array['a'], [a]]b] from t where x::int = $2 and y::text = 'a'";
    const once = formatSqlWithLexer(raw, "lower", 2);
    expect(formatSqlWithLexer(once, "lower", 2)).toBe(once);
    expect(once).toMatch(/^select\n {2}\$1,\n {2}:name,\n {2}@x,\n {2}@@version,\n {2}1e-3,\n {2}1E\+10,\n {2}data \?\| array \['a'\],\n {2}\[a\]\]b\]\nfrom\n {2}t\nwhere\n {2}x::int = \$2 and y::text = 'a'$/);

    const kinds = tokenizeSqlForFormat("SELECT $1, :name, @x, @@version, 1e-3, [a]]b], data ?| x").map(
      (t) => `${t.kind}:${t.text}`,
    );
    expect(kinds).toContain("param:$1");
    expect(kinds).toContain("param::name");
    expect(kinds).toContain("param:@x");
    expect(kinds).toContain("param:@@version");
    expect(kinds).toContain("number:1e-3");
    expect(kinds).toContain("quotedIdent:[a]]b]");
    expect(kinds).toContain("operator:?|");
  });
});

describe("复审回归：@@ / :1 / 0b101 词法边界", () => {
  it("PostgreSQL @@ 操作符与变量形式区分保留，Oracle :1 与 MySQL 0b101 不被拆开", () => {
    const raw = "SELECT a @@ b, @@version, :1, :name, 0b101, 0x1F, a @> b FROM t";
    const formatted = formatSqlWithLexer(raw, "upper", 2);
    expect(formatted).toContain("a @@ b");
    expect(formatted).not.toMatch(/@\s+@/);
    expect(formatted).toContain("@@version");
    expect(formatted).toContain(":1");
    expect(formatted).not.toMatch(/:\s+1/);
    expect(formatted).toContain(":name");
    expect(formatted).toContain("0b101");
    expect(formatted).not.toMatch(/0\s+b101/);
    expect(formatted).toContain("0x1F");
    expect(formatted).toContain("a @> b");
    const tokens = tokenizeSqlForFormat(raw);
    expect(tokens.some((t) => t.kind === "operator" && t.text === "@@")).toBe(true);
    expect(tokens.some((t) => t.kind === "param" && t.text === ":1")).toBe(true);
    expect(tokens.some((t) => t.kind === "param" && t.text === ":name")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "0b101")).toBe(true);
    expect(tokens.some((t) => t.kind === "param" && t.text === "@@version")).toBe(true);
    expect(formatSqlWithLexer(formatted, "upper", 2)).toBe(formatted);
  });
});
