import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectionSidebar } from "./ConnectionSidebar";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionSummary } from "../../types/oxihelm";

const DB_PREFS: DbPreferences = {
  showTableComments: false,
  showColumnTypes: true,
  aiSqlConfirmSelect: false,
  aiSqlConfirmInsert: true,
  aiSqlConfirmUpdate: true,
  aiSqlConfirmDelete: true,
  redisAutoReadOnly: false,
  fontSize: 13,
  showLineNumbers: true,
  highlightCurrentLine: true,
  wordWrap: false,
  autoComplete: true,
  formatKeywordCase: "upper",
  indentSpaces: 2,
};

const readOnlyConn: ConnectionSummary = {
  id: "pg-ro",
  name: "生产分析库",
  kind: "postgres",
  env: "prod",
  host: "10.20.0.8",
  port: 5432,
  username: "analyst",
  database: "analytics",
  color: "#336791",
  notes: null,
  readOnly: true,
  sslMode: "verify_ca",
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const writableConn: ConnectionSummary = {
  id: "mysql-rw",
  name: "开发库",
  kind: "mysql",
  env: "dev",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  database: "shop",
  color: "#00618A",
  notes: null,
  readOnly: false,
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

function renderSidebar(connections: ConnectionSummary[]) {
  return render(
    <ConnectionSidebar
      onSelectConnection={vi.fn()}
      onOpenNewConnection={vi.fn()}
      onEditConnection={vi.fn()}
      onDeleteConnection={vi.fn()}
      connQuery=""
      setConnQuery={vi.fn()}
      testInfoMap={{}}
      openConns={{}}
      connectingConns={{}}
      schemasByConn={{}}
      loadedDbs={{}}
      loadingDbs={{}}
      expandedDbs={{}}
      expandedGroups={{}}
      activeDbByConn={{}}
      setActiveDbByConn={vi.fn()}
      sidebarWidth={280}
      sidebarAsideRef={{ current: null }}
      dbPrefs={DB_PREFS}
      redisKeysByConn={{}}
      redisDbByConn={{}}
      redisKeyspaceByConn={{}}
      dbConnections={connections}
      connection={null}
      connectedCount={0}
      activeTab={null}
      testing={false}
      loadSchemaForConn={vi.fn().mockResolvedValue(undefined)}
      handleSwitchRedisDb={vi.fn().mockResolvedValue(undefined)}
      toggleConnection={vi.fn()}
      toggleDatabase={vi.fn().mockResolvedValue(undefined)}
      toggleGroup={vi.fn()}
      openTableViewer={vi.fn()}
      setSchemaContextMenu={vi.fn()}
    />,
  );
}

describe("P0-5 连接侧栏只读徽标", () => {
  it("仅为 readOnly 为 true 的连接显示「只读」小徽标", () => {
    renderSidebar([readOnlyConn, writableConn]);

    const badges = screen.getAllByText("只读");
    expect(badges).toHaveLength(1);
    expect(badges[0].closest(".group")).toHaveTextContent("生产分析库");
    expect(screen.getByText("PROD").closest(".group")).toHaveTextContent("生产分析库");
    expect(screen.getByText("开发库").closest(".group")).not.toHaveTextContent("只读");
  });

  it("未设置 readOnly 字段的旧连接不显示只读徽标", () => {
    const legacyConn: ConnectionSummary = { ...writableConn, id: "legacy", name: "旧版连接" };
    delete legacyConn.readOnly;
    renderSidebar([legacyConn]);

    expect(screen.queryByText("只读")).not.toBeInTheDocument();
    expect(screen.getByText("旧版连接")).toBeInTheDocument();
  });
});
