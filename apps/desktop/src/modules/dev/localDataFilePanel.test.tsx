import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { oxiBridge } from "../../lib/bridge";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import {
  LocalDataFilePanel,
  isSupportedLocalDataFile,
} from "./LocalDataFilePanel";
import type { LocalDataFileTab } from "./LocalDataFilePanel";

function PanelHarness({
  initialTabs,
  onCloseTab,
}: {
  initialTabs: LocalDataFileTab[];
  onCloseTab: (sid: string) => void;
}) {
  const [tabs, setTabs] = useState(initialTabs);
  const [activeId, setActiveId] = useState(initialTabs[0]?.session.sessionId ?? "");
  return (
    <LocalDataFilePanel
      tabs={tabs}
      activeSessionId={activeId}
      dbPrefs={DEFAULT_DB_PREFS}
      onSelectTab={setActiveId}
      onCloseTab={onCloseTab}
      onUpdateTab={(sid, updater) =>
        setTabs((prev) => prev.map((t) => (t.session.sessionId === sid ? updater(t) : t)))
      }
      onPickLocalFile={vi.fn().mockResolvedValue(undefined)}
      onNotify={vi.fn()}
    />
  );
}

const parquetTab: LocalDataFileTab = {
  session: {
    sessionId: "local-pq-1",
    filePath: "D:/data/sales_2026.parquet",
    fileName: "sales_2026.parquet",
    format: "parquet",
    fileSizeBytes: 24576,
    tableName: "sales_2026",
    availableTables: ["sales_2026", "data"],
    columns: [
      { name: "city", sqlType: "TEXT" },
      { name: "revenue", sqlType: "REAL" },
    ],
    rowCount: 2,
    truncated: false,
    defaultSql: 'SELECT * FROM "sales_2026" LIMIT 100;',
    preview: {
      columns: ["city", "revenue"],
      rows: [
        ["Shanghai", 400.5],
        ["Beijing", 180.0],
      ],
      affectedRows: 0,
      elapsedMs: 3,
      truncated: false,
      message: "查询成功，返回 2 行",
    },
    elapsedMs: 12,
    message: "已装载 2 行",
  },
  sql: 'SELECT * FROM "sales_2026" LIMIT 100;',
  result: {
    columns: ["city", "revenue"],
    rows: [
      ["Shanghai", 400.5],
      ["Beijing", 180.0],
    ],
    affectedRows: 0,
    elapsedMs: 3,
    truncated: false,
    message: "查询成功，返回 2 行",
  },
  running: false,
  error: null,
};

describe("M3.3 本地 CSV / JSON / Parquet 文件即拖即查", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("精准识别支持的文件扩展名并拒绝无关二进制类型", () => {
    expect(isSupportedLocalDataFile("C:/demo/orders.csv")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/events.ndjson")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/sales.parquet")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/local.sqlite")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/archive.db")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/报表.xlsx")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/legacy.xls")).toBe(true);
    expect(isSupportedLocalDataFile("C:/demo/photo.png")).toBe(false);
    expect(isSupportedLocalDataFile("C:/demo/app.exe")).toBe(false);
  });

  it("LocalDataFilePanel 支持预览、快捷过滤、SQL 聚合查询与关闭会话释放", async () => {
    const querySpy = vi.spyOn(oxiBridge, "dbQueryLocalDataFile").mockResolvedValue({
      columns: ["total_rows"],
      rows: [[2]],
      affectedRows: 0,
      elapsedMs: 2,
      truncated: false,
      message: "查询成功，返回 1 行",
    });
    const onCloseTab = vi.fn();

    render(<PanelHarness initialTabs={[parquetTab]} onCloseTab={onCloseTab} />);

    expect(screen.getByText("sales_2026.parquet")).toBeInTheDocument();
    expect(screen.getByText("Shanghai")).toBeInTheDocument();
    expect(screen.getByText("Beijing")).toBeInTheDocument();

    // 前端即时关键词过滤
    fireEvent.change(screen.getByLabelText("筛选当前预览结果"), {
      target: { value: "Shanghai" },
    });
    expect(screen.getByText("Shanghai")).toBeInTheDocument();
    expect(screen.queryByText("Beijing")).not.toBeInTheDocument();

    // 清空过滤后点击快捷「统计行数」执行本地 SQL
    fireEvent.change(screen.getByLabelText("筛选当前预览结果"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "统计行数" }));
    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledWith({
        sessionId: "local-pq-1",
        sql: 'SELECT COUNT(*) AS total_rows FROM "sales_2026";',
      });
      expect(screen.getByText("total_rows")).toBeInTheDocument();
    });

    // 关闭标签触发释放回调
    fireEvent.click(screen.getByLabelText("关闭本地文件 sales_2026.parquet"));
    expect(onCloseTab).toHaveBeenCalledWith("local-pq-1");
  });
});
