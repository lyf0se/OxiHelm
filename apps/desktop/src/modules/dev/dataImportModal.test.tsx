import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataImportModal, buildAutoColumnMappings } from "./DataImportModal";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

vi.mock("../../lib/bridge", () => ({
  oxiBridge: {
    pickOpenFile: vi.fn(),
    dbTableStructure: vi.fn(),
    dbPreviewDataFile: vi.fn(),
    assessCommandRisk: vi.fn(),
    dbImportDataFile: vi.fn(),
    dbCancelSqlIo: vi.fn(),
  },
}));

const sampleConn: ConnectionSummary = {
  id: "sqlite-1",
  name: "本地 SQLite",
  kind: "sqlite",
  env: "dev",
  host: "D:\\demo.db",
  port: 0,
  username: null,
  database: "main",
  color: "#00618A",
  notes: null,
  hasSecret: false,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

const sampleStructure: DbTableStructure = {
  database: "main",
  table: "users",
  columns: [
    {
      name: "id",
      dataType: "INTEGER",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: null,
      extra: null,
      comment: null,
    },
    {
      name: "user_name",
      dataType: "TEXT",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
    {
      name: "score",
      dataType: "REAL",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
  ],
  indexes: [],
  foreignKeys: [],
  ddl: null,
};

describe("M2.3 DataImportModal CSV/JSON 向导式数据导入", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("buildAutoColumnMappings 支持忽略大小写与去下划线智能匹配", () => {
    const mapped = buildAutoColumnMappings(
      ["ID", "userName", "extra_col", "score"],
      sampleStructure.columns,
    );
    expect(mapped).toEqual([
      { sourceColumn: "ID", targetColumn: "id", emptyAsNull: true },
      { sourceColumn: "userName", targetColumn: "user_name", emptyAsNull: true },
      { sourceColumn: "extra_col", targetColumn: "", emptyAsNull: true },
      { sourceColumn: "score", targetColumn: "score", emptyAsNull: true },
    ]);
  });

  it("完整走通三步向导：预览文件 -> 列映射与冲突策略 -> 风控确认与失败行报告回显", async () => {
    vi.mocked(oxiBridge.dbPreviewDataFile).mockResolvedValue({
      filePath: "D:\\users.csv",
      format: "csv",
      delimiter: ",",
      hasHeader: true,
      fileSizeBytes: 512,
      encoding: "UTF-8",
      estimatedTotalRows: 3,
      columns: [
        { name: "id", inferredType: "integer", sampleValues: ["1", "2"] },
        { name: "userName", inferredType: "text", sampleValues: ["Alice", "Bob"] },
        { name: "unused", inferredType: "text", sampleValues: ["x"] },
      ],
      rows: [
        ["1", "Alice", "x"],
        ["2", "Bob", "y"],
      ],
    });
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l1_write_change",
      summary: "包含数据新增操作",
      reasons: ["INSERT 写入目标表"],
      requiresConfirmation: true,
      requiredConfirmPhrase: null,
      detectedActions: ["INSERT"],
    });
    vi.mocked(oxiBridge.dbImportDataFile).mockResolvedValue({
      importedRows: 2,
      skippedRows: 0,
      failedRows: 1,
      batchesExecuted: 2,
      elapsedMs: 18,
      errors: ["第 3 行：NOT NULL constraint failed: users.user_name"],
      message: "导入完成：成功 2 行，跳过 0 行，失败 1 行（18 ms）",
    });

    const onRequestRisk = vi.fn((_req, _assessment, run) => {
      void run();
    });
    const onSuccess = vi.fn();

    render(
      <DataImportModal
        connection={sampleConn}
        database="main"
        tableName="users"
        initialStructure={sampleStructure}
        onClose={vi.fn()}
        onRequestRisk={onRequestRisk}
        onSuccess={onSuccess}
      />,
    );

    // Step 1: 填路径并预览
    fireEvent.change(screen.getByLabelText(/本地数据文件路径/), {
      target: { value: "D:\\users.csv" },
    });
    fireEvent.click(screen.getByRole("button", { name: "解析预览" }));

    await waitFor(() => {
      expect(screen.getByText(/预计总行数: 3/)).toBeInTheDocument();
      expect(screen.getByText("Alice")).toBeInTheDocument();
    });

    // 进入 Step 2：调整冲突策略与遇错继续
    fireEvent.click(screen.getByRole("button", { name: /下一步：列映射/ }));
    expect(screen.getByDisplayValue("id (INTEGER, PK, NOT NULL)")).toBeInTheDocument();
    expect(screen.getByDisplayValue("user_name (TEXT, NOT NULL)")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("冲突处理策略"), { target: { value: "skip" } });
    fireEvent.click(screen.getByLabelText(/遇错继续/));

    // 进入 Step 3：提交触发风控并回显失败行报告
    fireEvent.click(screen.getByRole("button", { name: /下一步：确认导入/ }));
    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));

    await waitFor(() => {
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
      expect(oxiBridge.dbImportDataFile).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "sqlite-1",
          table: "users",
          filePath: "D:\\users.csv",
          conflictMode: "skip",
          continueOnError: true,
          confirmed: true,
          mappings: [
            { sourceColumn: "id", targetColumn: "id", emptyAsNull: true },
            { sourceColumn: "userName", targetColumn: "user_name", emptyAsNull: true },
          ],
        }),
        expect.any(String),
        expect.any(Function),
      );
      expect(screen.getByText(/第 3 行：NOT NULL constraint failed/)).toBeInTheDocument();
      expect(onSuccess).toHaveBeenCalledWith(expect.stringContaining("成功 2 行"));
    });
  });
});

describe("P1-5 DataImportModal Excel 多 Sheet 选择与写入 SQL 预览", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("多工作表切换重新预览并透传 sheet 到导入，写入 SQL 预览按当前映射与冲突策略展示", async () => {
    const sheet1Preview = {
      filePath: "D:\\book.xlsx",
      format: "xlsx" as const,
      delimiter: ",",
      hasHeader: true,
      fileSizeBytes: 2048,
      encoding: "UTF-8",
      estimatedTotalRows: 1,
      sheets: ["Sheet1", "Sheet2"],
      selectedSheet: "Sheet1",
      columns: [
        { name: "id", inferredType: "integer", sampleValues: ["1"] },
        { name: "userName", inferredType: "text", sampleValues: ["Alice"] },
      ],
      rows: [["1", "Alice"]],
    };
    const sheet2Preview = {
      ...sheet1Preview,
      selectedSheet: "Sheet2",
      rows: [["2", "Bob"]],
      columns: [
        { name: "id", inferredType: "integer", sampleValues: ["2"] },
        { name: "userName", inferredType: "text", sampleValues: ["Bob"] },
      ],
    };
    vi.mocked(oxiBridge.dbPreviewDataFile)
      .mockResolvedValueOnce(sheet1Preview)
      .mockResolvedValueOnce(sheet2Preview);
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue({
      level: "l1_write_change",
      summary: "包含数据新增操作",
      reasons: ["INSERT 写入目标表"],
      requiresConfirmation: true,
      requiredConfirmPhrase: null,
      detectedActions: ["INSERT"],
    });
    vi.mocked(oxiBridge.dbImportDataFile).mockResolvedValue({
      importedRows: 1,
      skippedRows: 0,
      failedRows: 0,
      batchesExecuted: 1,
      elapsedMs: 6,
      errors: [],
      message: "导入完成：成功 1 行（6 ms）",
    });
    const onRequestRisk = vi.fn((_req, _assessment, run) => {
      void run();
    });

    render(
      <DataImportModal
        connection={sampleConn}
        database="main"
        tableName="users"
        initialStructure={sampleStructure}
        onClose={vi.fn()}
        onRequestRisk={onRequestRisk}
        onSuccess={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText(/本地数据文件路径/), { target: { value: "D:\\book.xlsx" } });
    fireEvent.click(screen.getByRole("button", { name: "解析预览" }));
    await waitFor(() => {
      expect(screen.getByLabelText("工作表")).toHaveValue("Sheet1");
      expect(screen.getByText("Alice")).toBeInTheDocument();
    });
    expect(oxiBridge.dbPreviewDataFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ filePath: "D:\\book.xlsx", sheet: null }),
    );

    fireEvent.change(screen.getByLabelText("工作表"), { target: { value: "Sheet2" } });
    await waitFor(() => {
      expect(oxiBridge.dbPreviewDataFile).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ filePath: "D:\\book.xlsx", sheet: "Sheet2" }),
      );
      expect(screen.getByText("Bob")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /下一步：列映射/ }));
    fireEvent.click(screen.getByRole("button", { name: /下一步：确认导入/ }));
    fireEvent.click(screen.getByRole("button", { name: "预览写入 SQL" }));
    const sqlBlock = await screen.findByLabelText("写入 SQL 预览");
    expect(sqlBlock).toHaveTextContent('INSERT INTO "users" ("id", "user_name") VALUES (2, \'Bob\');');
    expect(screen.getByText(/展示前 1 条 \/ 共 1 行预览数据/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));
    await waitFor(() => {
      expect(onRequestRisk).toHaveBeenCalledTimes(1);
      expect(oxiBridge.dbImportDataFile).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: "D:\\book.xlsx", sheet: "Sheet2", table: "users" }),
        expect.any(String),
        expect.any(Function),
      );
    });
  });

  it("单一工作表（CSV 或单 Sheet）不展示工作表选择器", async () => {
    vi.mocked(oxiBridge.dbPreviewDataFile).mockResolvedValue({
      filePath: "D:\\users.csv",
      format: "csv",
      delimiter: ",",
      hasHeader: true,
      fileSizeBytes: 128,
      encoding: "UTF-8",
      sheets: [],
      columns: [{ name: "id", inferredType: "integer", sampleValues: ["1"] }],
      rows: [["1"]],
    });
    render(
      <DataImportModal
        connection={sampleConn}
        database="main"
        tableName="users"
        initialStructure={sampleStructure}
        onClose={vi.fn()}
        onRequestRisk={vi.fn()}
        onSuccess={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/本地数据文件路径/), { target: { value: "D:\\users.csv" } });
    fireEvent.click(screen.getByRole("button", { name: "解析预览" }));
    await waitFor(() => expect(screen.getByText(/编码: UTF-8/)).toBeInTheDocument());
    expect(screen.queryByLabelText("工作表")).not.toBeInTheDocument();
  });
});
