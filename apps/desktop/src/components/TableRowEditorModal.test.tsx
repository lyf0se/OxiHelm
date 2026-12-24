import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TableRowEditorModal } from "./TableRowEditorModal";
import type { ConnectionSummary, DbColumnMeta, DbTableStructure } from "../types/oxihelm";

afterEach(() => {
  cleanup();
});

const PG_CONN: ConnectionSummary = {
  id: "conn-pg",
  name: "本地 Postgres",
  kind: "postgres",
  env: "dev",
  host: "127.0.0.1",
  port: 5432,
  username: "postgres",
  database: "app",
  color: null,
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-25T00:00:00Z",
  updatedAt: "2026-12-25T00:00:00Z",
};

const COLUMNS: DbColumnMeta[] = [
  {
    name: "id",
    dataType: "bigint",
    nullable: false,
    isPrimaryKey: true,
    defaultValue: "nextval('users_id_seq'::regclass)",
    extra: null,
    comment: "主键",
  },
  {
    name: "username",
    dataType: "varchar(64)",
    nullable: false,
    isPrimaryKey: false,
    defaultValue: null,
    extra: null,
    comment: "登录名",
  },
  {
    name: "active",
    dataType: "boolean",
    nullable: false,
    isPrimaryKey: false,
    defaultValue: "true",
    extra: null,
    comment: null,
  },
  {
    name: "bio",
    dataType: "text",
    nullable: true,
    isPrimaryKey: false,
    defaultValue: null,
    extra: null,
    comment: "个人简介",
  },
];

const STRUCTURE: DbTableStructure = {
  database: "app",
  table: "users",
  columns: COLUMNS,
  ddl: null,
};

function makeMetaMap(cols: DbColumnMeta[]) {
  const m = new Map<string, DbColumnMeta>();
  cols.forEach((c) => m.set(c.name, c));
  return m;
}

describe("TableRowEditorModal 表数据新增与修改弹窗", () => {
  it("新增模式自动跳过有默认值的列、支持直接输入解除 NULL 并提交准确 INSERT SQL", () => {
    const onSubmit = vi.fn();
    render(
      <TableRowEditorModal
        mode="insert"
        connection={PG_CONN}
        database="app"
        tableName="users"
        columns={COLUMNS.map((c) => c.name)}
        colMetaMap={makeMetaMap(COLUMNS)}
        structure={STRUCTURE}
        submitting={false}
        error={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        onCopySql={() => {}}
      />,
    );

    expect(screen.getByText("新增数据记录")).toBeTruthy();
    expect(screen.getByText("必填")).toBeTruthy();

    // 输入 username 与 bio（bio 初始为 NULL，键入内容后应自动解除 NULL）
    fireEvent.change(screen.getByLabelText("字段 username"), {
      target: { value: "alice" },
    });
    fireEvent.change(screen.getByLabelText("字段 bio"), {
      target: { value: "hello world" },
    });

    const expectedSql = `INSERT INTO "users" ("username", "bio") VALUES ('alice', 'hello world');`;
    expect(screen.getByText(expectedSql)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "提交新增" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(expectedSql);
  });

  it("修改模式仅更新实际改动的列、支持撤销修改并在无修改时禁用提交", () => {
    const onSubmit = vi.fn();
    render(
      <TableRowEditorModal
        mode="edit"
        connection={PG_CONN}
        database="app"
        tableName="users"
        columns={COLUMNS.map((c) => c.name)}
        colMetaMap={makeMetaMap(COLUMNS)}
        originalRow={[101, "bob", true, null]}
        originalColumns={COLUMNS.map((c) => c.name)}
        structure={STRUCTURE}
        focusColumn="username"
        submitting={false}
        error={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        onCopySql={() => {}}
      />,
    );

    const submitBtn = screen.getByRole("button", { name: "保存修改" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // 仅修改 username 与 active=false
    fireEvent.change(screen.getByLabelText("字段 username"), {
      target: { value: "bob_v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "false" }));

    expect(screen.getByText("已修改 2 项")).toBeTruthy();
    const expectedSql = `UPDATE "users" SET "username" = 'bob_v2', "active" = FALSE WHERE "id" = 101;`;
    expect(screen.getByText(expectedSql)).toBeTruthy();

    // 撤销 username 的改动后，应仅剩 active 一项
    const revertBtns = screen.getAllByTitle("还原该字段原值");
    fireEvent.click(revertBtns[0]);
    const revertedSql = `UPDATE "users" SET "active" = FALSE WHERE "id" = 101;`;
    expect(screen.getByText(revertedSql)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存修改（1 项）" }));
    expect(onSubmit).toHaveBeenCalledWith(revertedSql);
  });

  it("无主键表在修改模式显示风险提示并按全列生成 WHERE", () => {
    const noPkCols = COLUMNS.map((c) => ({ ...c, isPrimaryKey: false }));
    const onSubmit = vi.fn();

    render(
      <TableRowEditorModal
        mode="edit"
        connection={PG_CONN}
        database="app"
        tableName="users_log"
        columns={noPkCols.map((c) => c.name)}
        colMetaMap={makeMetaMap(noPkCols)}
        originalRow={[7, "carol", true, null]}
        originalColumns={noPkCols.map((c) => c.name)}
        structure={{ database: "app", table: "users_log", columns: noPkCols, ddl: null }}
        submitting={false}
        error={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        onCopySql={() => {}}
      />,
    );

    expect(screen.getByText(/未检测到主键/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("字段 bio"), {
      target: { value: "updated" },
    });

    const expectedSql = `UPDATE "users_log" SET "bio" = 'updated' WHERE "id" = 7 AND "username" = 'carol' AND "active" = TRUE AND "bio" IS NULL;`;
    expect(screen.getByText(expectedSql)).toBeTruthy();
  });
});
