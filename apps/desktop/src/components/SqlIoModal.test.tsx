import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SqlIoModal } from "./SqlIoModal";
import { oxiBridge } from "../lib/bridge";
import type { ConnectionKind, ConnectionSummary } from "../types/oxihelm";

vi.mock("../lib/bridge", () => ({
  oxiBridge: {
    assessCommandRisk: vi.fn(),
    dbImportSql: vi.fn(),
    dbCancelSqlIo: vi.fn(),
  },
}));

function makeConnection(kind: ConnectionKind, name: string): ConnectionSummary {
  return {
    id: `${kind}-prod`,
    name,
    kind,
    env: "prod",
    host: "127.0.0.1",
    port: kind === "mariadb" || kind === "mysql" ? 3306 : 5432,
    username: "dba",
    database: "app",
    color: null,
    notes: null,
    hasSecret: true,
    createdAt: "2026-12-31T00:00:00Z",
    updatedAt: "2026-12-31T00:00:00Z",
  };
}

describe("SqlIoModal 导入风控预评估上下文透传", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["mariadb", "MariaDB 生产库"],
    ["mysql", "MySQL 开发库"],
  ] as const)("IMPORT SQL FILE 预评估携带真实连接 dialect=%s 与生产环境上下文", async (kind, name) => {
    const assessment = {
      level: "l2_destructive" as const,
      summary: "高危破坏性操作（红线拦截）",
      reasons: ["SQL 文件包含高危破坏性语句"],
      requiresConfirmation: true,
      requiredConfirmPhrase: name,
      detectedActions: ["DROP"],
    };
    vi.mocked(oxiBridge.assessCommandRisk).mockResolvedValue(assessment);
    const onRequestRisk = vi.fn();

    render(
      <SqlIoModal
        mode="import"
        connection={makeConnection(kind, name)}
        database="app"
        availableTables={[]}
        onClose={vi.fn()}
        onRequestRisk={onRequestRisk}
        onSuccess={vi.fn()}
      />,
    );

    const sqlPath = "D:\\tmp\\import_drop.sql";
    fireEvent.change(screen.getByPlaceholderText("选择或粘贴本地 .sql 路径"), {
      target: { value: sqlPath },
    });
    fireEvent.click(screen.getByRole("button", { name: /开始导入/ }));

    await waitFor(() => {
      expect(oxiBridge.assessCommandRisk).toHaveBeenCalledWith({
        domain: "sql",
        command: `IMPORT SQL FILE ${sqlPath}`,
        env: "prod",
        targetName: name,
        dialect: kind,
      });
    });
    expect(onRequestRisk).toHaveBeenCalledTimes(1);
    expect(onRequestRisk.mock.calls[0][0].dialect).toBe(kind);
    expect(onRequestRisk.mock.calls[0][1]).toEqual(assessment);
  });
});
