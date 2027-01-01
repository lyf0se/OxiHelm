import { describe, expect, it } from "vitest";
import { diffSqlLines, splitSqlLines, summarizeSqlDiff } from "./sqlLineDiff";

describe("sqlLineDiff 行级差异", () => {
  it("空输入与完全相同文本", () => {
    expect(diffSqlLines("", "")).toEqual([]);
    const same = diffSqlLines("ALTER TABLE t ADD c INT;", "ALTER TABLE t ADD c INT;");
    expect(same).toEqual([{ kind: "same", text: "ALTER TABLE t ADD c INT;", oldLine: 1, newLine: 1 }]);
    expect(summarizeSqlDiff(same)).toEqual({ added: 0, removed: 0 });
  });

  it("create 场景（原始为空）全部标记为新增并带新行号", () => {
    const lines = diffSqlLines("", "CREATE TABLE t (\n  id INT\n);");
    expect(lines).toEqual([
      { kind: "added", text: "CREATE TABLE t (", newLine: 1 },
      { kind: "added", text: "  id INT", newLine: 2 },
      { kind: "added", text: ");", newLine: 3 },
    ]);
    expect(summarizeSqlDiff(lines)).toEqual({ added: 3, removed: 0 });
  });

  it("单行修改输出 removed + added 并保留准确行号", () => {
    const original = "ALTER TABLE t ADD c INT;\nALTER TABLE t ADD d TEXT;";
    const next = "ALTER TABLE t ADD c BIGINT;\nALTER TABLE t ADD d TEXT;";
    const lines = diffSqlLines(original, next);
    expect(lines).toEqual([
      { kind: "removed", text: "ALTER TABLE t ADD c INT;", oldLine: 1 },
      { kind: "added", text: "ALTER TABLE t ADD c BIGINT;", newLine: 1 },
      { kind: "same", text: "ALTER TABLE t ADD d TEXT;", oldLine: 2, newLine: 2 },
    ]);
    expect(summarizeSqlDiff(lines)).toEqual({ added: 1, removed: 1 });
  });

  it("中间插入、删除与多行块变更", () => {
    const original = ["line-a", "line-b", "line-c", "line-d"].join("\n");
    const next = ["line-a", "line-b2", "line-c", "line-e", "line-f"].join("\n");
    const lines = diffSqlLines(original, next);
    expect(lines.map((l) => `${l.kind}:${l.text}`)).toEqual([
      "same:line-a",
      "removed:line-b",
      "added:line-b2",
      "same:line-c",
      "removed:line-d",
      "added:line-e",
      "added:line-f",
    ]);
    expect(lines.filter((l) => l.kind === "same").every((l) => l.oldLine !== undefined && l.newLine !== undefined)).toBe(true);
  });

  it("统一 CRLF/CR 换行并忽略结尾换行产生的空行", () => {
    expect(splitSqlLines("a\r\nb\rc\n")).toEqual(["a", "b", "c"]);
    expect(diffSqlLines("a\r\nb\r\n", "a\nb\n")).toEqual([
      { kind: "same", text: "a", oldLine: 1, newLine: 1 },
      { kind: "same", text: "b", oldLine: 2, newLine: 2 },
    ]);
  });

  it("新增语句块（DROP + ADD 外键）全部命中 added", () => {
    const original = "CREATE TABLE `orders` (\n  `id` BIGINT PRIMARY KEY\n);";
    const next = `${original}\n\nALTER TABLE \`orders\` DROP FOREIGN KEY \`fk\`;`;
    const lines = diffSqlLines(original, next);
    expect(summarizeSqlDiff(lines)).toEqual({ added: 2, removed: 0 });
    expect(lines.filter((l) => l.kind === "added").map((l) => l.text)).toEqual([
      "",
      "ALTER TABLE `orders` DROP FOREIGN KEY `fk`;",
    ]);
  });
});
