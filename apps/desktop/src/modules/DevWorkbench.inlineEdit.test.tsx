import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DevWorkbench } from "./DevWorkbench";
import { oxiBridge } from "../lib/bridge";
import type { ConnectionSummary, DbQueryResult, DbTableStructure } from "../types/oxihelm";

const PG_CONN: ConnectionSummary = {
  id: "pg-inline-test",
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

const USERS_STRUCT: DbTableStructure = {
  database: "app",
  table: "users",
  columns: [
    {
      name: "id",
      dataType: "bigint",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: "nextval('users_id_seq'::regclass)",
      extra: null,
      comment: null,
    },
    {
      name: "name",
      dataType: "varchar(64)",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
    {
      name: "score",
      dataType: "integer",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
  ],
  ddl: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DevWorkbench 行内新增行与双击单元格直接编辑提交", () => {
  let executedSqls: string[];

  beforeEach(() => {
    executedSqls = [];
    vi.spyOn(oxiBridge, "dbTestConnection").mockResolvedValue({
      ok: true,
      serverVersion: "PostgreSQL 18.6",
      elapsedMs: 3,
      message: "ok",
    });
    vi.spyOn(oxiBridge, "dbSchemaTree").mockResolvedValue({
      databases: [
        {
          name: "app",
          tables: [{ name: "users", tableType: "TABLE", rowEstimate: 2, comment: null }],
        },
      ],
    });
    vi.spyOn(oxiBridge, "dbTableStructure").mockResolvedValue(USERS_STRUCT);
    vi.spyOn(oxiBridge, "assessCommandRisk").mockImplementation(async (req) => {
      const upper = req.command.trim().toUpperCase();
      const isRead = upper.startsWith("SELECT");
      return {
        level: isRead ? "l0_read_only" : "l1_write_change",
        summary: isRead ? "只读查询" : "写入变更需确认",
        reasons: isRead ? [] : ["数据写入变更"],
        requiresConfirmation: !isRead,
        requiredConfirmPhrase: null,
        detectedActions: isRead ? ["SELECT"] : ["WRITE"],
      };
    });
    vi.spyOn(oxiBridge, "dbExecuteQuery").mockImplementation(async (input) => {
      executedSqls.push(input.sql);
      if (input.sql.trim().toUpperCase().startsWith("SELECT")) {
        const res: DbQueryResult = {
          columns: ["id", "name", "score"],
          rows: [
            [1, "alice", 100],
            [2, "bob", 85],
          ],
          affectedRows: 0,
          elapsedMs: 4,
          truncated: false,
          message: "ok",
        };
        return res;
      }
      return {
        columns: [],
        rows: [],
        affectedRows: 1,
        elapsedMs: 2,
        truncated: false,
        message: "ok",
      };
    });
    vi.spyOn(oxiBridge, "dbExecuteBatchTx").mockImplementation(async (input) => {
      for (const s of input.statements) {
        executedSqls.push(s);
      }
      return {
        executedCount: input.statements.length,
        totalAffectedRows: input.statements.length,
        elapsedMs: 3,
        message: `原子事务提交成功：共执行 ${input.statements.length} 条语句，影响 ${input.statements.length} 行`,
      };
    });
  });

  async function openUsersTable() {
    const onNotify = vi.fn();
    render(
      <DevWorkbench
        connections={[PG_CONN]}
        selectedConnId={PG_CONN.id}
        openRequest={{ connId: PG_CONN.id, tick: 1 }}
        onSelectConnection={() => {}}
        onOpenNewConnection={() => {}}
        onEditConnection={() => {}}
        onDeleteConnection={() => {}}
        onNotify={onNotify}
      />,
    );

    const tableBtn = await screen.findByRole("button", { name: /users/ });
    fireEvent.click(tableBtn);
    await screen.findByText("alice");
    return { onNotify };
  }

  it("双击单元格在原地直接编辑、不弹窗，修改后点击提交变更经风控确认落库", async () => {
    const { onNotify } = await openUsersTable();

    // 双击 alice 单元格，直接进入行内 input，而非打开弹窗
    fireEvent.doubleClick(screen.getByText("alice"));
    expect(screen.queryByRole("dialog")).toBeNull();

    const input = screen.getByLabelText("行内编辑 name") as HTMLInputElement;
    expect(input.value).toBe("alice");

    fireEvent.change(input, { target: { value: "alice_new" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // 待提交变更条自动显示，且支持查看 SQL 预览
    expect(screen.getByText(/修改 1 处（共 1 行）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /预览 SQL/ }));
    expect(
      screen.getByText(`UPDATE "users" SET "name" = 'alice_new' WHERE "id" = 1;`),
    ).toBeTruthy();

    // 点击提交变更 → 弹出风控确认 → 确认后执行 UPDATE 并自动刷新
    fireEvent.click(screen.getByRole("button", { name: /提交变更/ }));
    const confirmBtn = await screen.findByRole("button", { name: /确认执行/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(executedSqls).toContain(
        `UPDATE "users" SET "name" = 'alice_new' WHERE "id" = 1;`,
      );
    });
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("提交成功"));
  });

  it("点击新增行在表顶部直接插入行内可录入草稿行，支持 Tab 切列与统一提交", async () => {
    await openUsersTable();

    // 点击「新增行」，不弹窗，直接在网格顶部出现 NEW 行且自动聚焦首个必填字段 name
    fireEvent.click(screen.getByRole("button", { name: /新增行/ }));
    expect(await screen.findByText("NEW")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    const nameInput = (await screen.findByLabelText("新增录入 name")) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "charlie" } });
    // Tab 直接跳到 score 列
    fireEvent.keyDown(nameInput, { key: "Tab" });

    const scoreInput = (await screen.findByLabelText("新增录入 score")) as HTMLInputElement;
    fireEvent.change(scoreInput, { target: { value: "96" } });

    // 未按 Enter 直接点击提交变更也能自动折入当前正在输入的 score 值
    fireEvent.click(screen.getByRole("button", { name: /提交变更/ }));
    const confirmBtn = await screen.findByRole("button", { name: /确认执行/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(executedSqls).toContain(
        `INSERT INTO "users" ("name", "score") VALUES ('charlie', 96);`,
      );
    });
  });

  it("表格不展示多余的操作列，支持单击选中后点顶部删除与右键菜单删除", async () => {
    await openUsersTable();

    // 不存在「操作」表头列
    expect(screen.queryByText("操作")).toBeNull();

    // 初始未选中时顶部删除按钮禁用
    const deleteBtn = screen.getByRole("button", { name: "删除" }) as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(true);

    // 单击 bob 所在行后，删除按钮激活，点击并确认后执行 DELETE
    fireEvent.click(screen.getByText("bob"));
    expect(deleteBtn.disabled).toBe(false);
    fireEvent.click(deleteBtn);

    const confirmBtn = await screen.findByRole("button", { name: /确认执行/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(executedSqls).toContain(`DELETE FROM "users" WHERE "id" = 2;`);
    });

    // 右键 alice 所在行可弹出上下文菜单并直接删除
    fireEvent.contextMenu(screen.getByText("alice"));
    const menuDelete = await screen.findByRole("menuitem", { name: "删除此行" });
    fireEvent.click(menuDelete);

    const confirmBtn2 = await screen.findByRole("button", { name: /确认执行/ });
    fireEvent.click(confirmBtn2);

    await waitFor(() => {
      expect(executedSqls).toContain(`DELETE FROM "users" WHERE "id" = 1;`);
    });
  });

  it("支持表头当前页列值快速筛选且不影响原行定位删除", async () => {
    await openUsersTable();

    fireEvent.click(screen.getByRole("button", { name: "筛选列 name" }));
    fireEvent.click(screen.getByRole("button", { name: /bob/ }));

    const table = screen.getByRole("table");
    expect(within(table).queryByText("alice")).toBeNull();
    expect(within(table).getByText("bob")).toBeTruthy();

    // 在筛选态选中 bob 并删除，依然精准命中原行 id = 2
    fireEvent.click(within(table).getByText("bob"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(await screen.findByRole("button", { name: /确认执行/ }));

    await waitFor(() => {
      expect(executedSqls).toContain(`DELETE FROM "users" WHERE "id" = 2;`);
    });
  });
});
