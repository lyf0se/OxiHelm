import { describe, expect, it } from "vitest";
import { buildDraftRowsFromClone, buildDraftRowsFromMatrix } from "./bulkRowDrafts";
import type { DraftRowsContext } from "./bulkRowDrafts";
import type { DbColumnMeta } from "../../types/oxihelm";

const COLS: DbColumnMeta[] = [
  { name: "id", dataType: "bigint", nullable: false, isPrimaryKey: true },
  { name: "name", dataType: "varchar(64)", nullable: false, isPrimaryKey: false },
  { name: "note", dataType: "text", nullable: true, isPrimaryKey: false },
  { name: "avatar", dataType: "blob", nullable: true, isPrimaryKey: false },
];

function ctx(): DraftRowsContext {
  let seq = 0;
  return {
    kind: "mysql",
    columns: COLS.map((c) => c.name),
    colMetaMap: new Map(COLS.map((c) => [c.name, c])),
    nextTempId: () => `row-${seq++}`,
  };
}

describe("bulkRowDrafts 批量新增草稿行", () => {
  it("TSV 矩阵从 startColIndex 起横向对齐，空行跳过，越界列忽略，二进制列保留空草稿", () => {
    const drafts = buildDraftRowsFromMatrix(
      ctx(),
      [
        ["Alice", "hi", "bin", "extra"],
        ["", "", "", ""],
        ["Bob"],
      ],
      1,
    );
    expect(drafts.map((d) => d.tempId)).toEqual(["row-0", "row-1"]);
    expect(drafts[0].fields.id).toEqual({ value: "", isNull: false, useDefault: false });
    expect(drafts[0].fields.name).toEqual({ value: "Alice", isNull: false, useDefault: false });
    expect(drafts[0].fields.note).toEqual({ value: "hi", isNull: false, useDefault: false });
    expect(drafts[0].fields.avatar).toEqual({ value: "", isNull: true, useDefault: false });

    expect(drafts[1].fields.name).toEqual({ value: "Bob", isNull: false, useDefault: false });
    expect(drafts[1].fields.note).toEqual({ value: "", isNull: true, useDefault: false });
  });

  it("克隆行保留 NULL 为 NULL，可空列回填文本，不可空列上的缺失值保持默认草稿，二进制列跳过", () => {
    const drafts = buildDraftRowsFromClone(ctx(), [
      [7, null, "memo", "0xdead"],
      ["8", "Carol", null, null],
    ]);
    expect(drafts).toHaveLength(2);
    expect(drafts[0].fields.id).toEqual({ value: "7", isNull: false, useDefault: false });
    // name 为 NOT NULL 列，克隆时原值为 NULL 则保留空草稿而不是强写 NULL
    expect(drafts[0].fields.name).toEqual({ value: "", isNull: false, useDefault: false });
    expect(drafts[0].fields.note).toEqual({ value: "memo", isNull: false, useDefault: false });
    expect(drafts[0].fields.avatar).toEqual({ value: "", isNull: true, useDefault: false });

    expect(drafts[1].fields.id).toEqual({ value: "8", isNull: false, useDefault: false });
    expect(drafts[1].fields.name).toEqual({ value: "Carol", isNull: false, useDefault: false });
    expect(drafts[1].fields.note).toEqual({ value: "", isNull: true, useDefault: false });
  });

  it("克隆对象单元格时序列化为 JSON 文本", () => {
    const drafts = buildDraftRowsFromClone(ctx(), [[1, "Dan", { a: 1 }, null]]);
    expect(drafts[0].fields.note).toEqual({ value: '{"a":1}', isNull: false, useDefault: false });
  });
});
