import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { oxiBridge } from "../../lib/bridge";
import { SqlResultPanel } from "./SqlResultPanel";
import type { SqlResultEntry } from "./SqlResultPanel";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    pickSaveFile: vi.fn(),
    dbExportExcel: vi.fn(),
  },
}));

const entry: SqlResultEntry = {
  id: "r-1",
  sql: "SELECT id FROM big_table",
  result: {
    columns: ["id"],
    rows: [[1], [2]],
    affectedRows: 0,
    elapsedMs: 4,
    truncated: false,
    message: "查询成功，返回 2 行",
  },
};

function renderPanel(onNotify = vi.fn()) {
  render(
    <SqlResultPanel
      dbPrefs={DEFAULT_DB_PREFS}
      results={[entry]}
      activeResultIndex={0}
      onSelectResultIndex={vi.fn()}
      connectionId="conn-1"
      database="main"
      connectionEnv="dev"
      connectionName="dev_sqlite"
      connectionKind="sqlite"
      onNotify={onNotify}
    />,
  );
  return { onNotify };
}

describe("P0-4 SqlResultPanel Excel 导出入口与显式报错", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("无 EXPLAIN 条件时导出按钮仍在常驻结果工具栏可见，并走全量导出通道", async () => {
    vi.mocked(oxiBridge.pickSaveFile).mockResolvedValue("C:/tmp/out.xlsx");
    vi.mocked(oxiBridge.dbExportExcel).mockResolvedValue({
      filePath: "C:/tmp/out.xlsx",
      rowCount: 5000,
      truncated: false,
      elapsedMs: 12,
      message: "已导出 5000 行到 Excel（12 ms）",
    });
    const { onNotify } = renderPanel();

    // 无 explainState / onChangeView 时按钮仍可见
    const exportBtn = screen.getByRole("button", { name: "导出 Excel" });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(oxiBridge.dbExportExcel).toHaveBeenCalledWith({
        connectionId: "conn-1",
        database: "main",
        sql: "SELECT id FROM big_table",
        filePath: "C:/tmp/out.xlsx",
        maxRows: null,
      });
    });
    expect(onNotify).toHaveBeenCalledWith("已导出 5000 行到 Excel（12 ms）");
  });

  it("导出失败时显示明确错误提示与 toast 通知", async () => {
    vi.mocked(oxiBridge.pickSaveFile).mockResolvedValue("C:/tmp/out.xlsx");
    vi.mocked(oxiBridge.dbExportExcel).mockRejectedValue(new Error("磁盘空间不足"));
    const { onNotify } = renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "导出 Excel" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("导出 Excel 失败：磁盘空间不足");
    expect(onNotify).toHaveBeenCalledWith("导出 Excel 失败：磁盘空间不足");
  });

  it("达到 max_rows 上限被截断时展示 truncation 状态提示", async () => {
    vi.mocked(oxiBridge.pickSaveFile).mockResolvedValue("C:/tmp/out.xlsx");
    vi.mocked(oxiBridge.dbExportExcel).mockResolvedValue({
      filePath: "C:/tmp/out.xlsx",
      rowCount: 1000,
      truncated: true,
      elapsedMs: 20,
      message: "已导出 1000 行到 Excel（达到上限 1000 行，后续行已截断；20 ms）",
    });
    const { onNotify } = renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "导出 Excel" }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("后续行已截断");
    expect(onNotify).toHaveBeenCalledWith(
      "已导出 1000 行到 Excel（达到上限 1000 行，后续行已截断；20 ms）",
    );
  });
});

describe("P1-4 修复：原生多结果/事务结果不重跑 SQL 导出 Excel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("原生多结果条目的导出 Excel 按钮禁用并给出说明，不触发导出调用", () => {
    const nativeEntry: SqlResultEntry = {
      ...entry,
      id: "native-multi-1-0",
      source: "multi",
      sql: "SELECT 1; SELECT 2;",
    };
    render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={[nativeEntry]}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
        connectionId="conn-1"
        database="main"
        connectionEnv="dev"
        connectionName="dev_sqlite"
        connectionKind="sqlite"
        onNotify={vi.fn()}
      />,
    );
    const exportBtn = screen.getByRole("button", { name: "导出 Excel" });
    expect(exportBtn).toBeDisabled();
    expect(exportBtn.getAttribute("title")).toContain("暂不支持 Excel 导出");
    fireEvent.click(exportBtn);
    expect(oxiBridge.pickSaveFile).not.toHaveBeenCalled();
    expect(oxiBridge.dbExportExcel).not.toHaveBeenCalled();
  });

  it("事务内结果条目同样禁用 Excel 导出，但 CSV 等基于当前结果集的导出仍可用", () => {
    const txEntry: SqlResultEntry = {
      ...entry,
      id: "native-tx-2-0",
      source: "tx",
      sql: "INSERT INTO t VALUES (1)",
    };
    render(
      <SqlResultPanel
        dbPrefs={DEFAULT_DB_PREFS}
        results={[txEntry]}
        activeResultIndex={0}
        onSelectResultIndex={vi.fn()}
        connectionId="conn-1"
        database="main"
        connectionEnv="dev"
        connectionName="dev_sqlite"
        connectionKind="sqlite"
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "导出 Excel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "CSV" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "JSON" })).not.toBeDisabled();
  });
});
