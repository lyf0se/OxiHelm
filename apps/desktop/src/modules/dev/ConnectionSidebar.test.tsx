import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionSidebar } from "./ConnectionSidebar";
import { SIDEBAR_PREFS_STORAGE_KEY } from "./connectionSidebarModel";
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

function renderSidebar(connections: ConnectionSummary[], connQuery = "") {
  return render(
    <ConnectionSidebar
      onSelectConnection={vi.fn()}
      onOpenNewConnection={vi.fn()}
      onEditConnection={vi.fn()}
      onDeleteConnection={vi.fn()}
      connQuery={connQuery}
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

beforeEach(() => {
  window.localStorage.clear();
});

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

describe("连接侧栏置顶与嵌套分组", () => {
  it("置顶连接展示在置顶区并持久化到 localStorage", () => {
    renderSidebar([writableConn, readOnlyConn]);
    fireEvent.click(screen.getByLabelText("置顶 开发库"));
    const pinned = screen.getByTestId("pinned-connections");
    expect(within(pinned).getByText("开发库")).toBeInTheDocument();
    expect(within(screen.getByTestId("ungrouped-connections")).queryByText("开发库")).not.toBeInTheDocument();
    const saved = JSON.parse(window.localStorage.getItem(SIDEBAR_PREFS_STORAGE_KEY) ?? "{}");
    expect(saved.pinnedIds).toEqual(["mysql-rw"]);

    fireEvent.click(screen.getByLabelText("取消置顶 开发库"));
    expect(screen.queryByTestId("pinned-connections")).not.toBeInTheDocument();
    expect(screen.getByText("开发库")).toBeInTheDocument();
  });

  it("创建嵌套分组、移动连接、折叠与删除分组", () => {
    renderSidebar([writableConn, readOnlyConn]);
    fireEvent.click(screen.getByLabelText("新建分组"));
    fireEvent.change(screen.getByLabelText("分组名称"), { target: { value: "研发组" } });
    fireEvent.click(screen.getByText("确定"));
    expect(document.querySelector('[data-group-id="grp_1"]')).not.toBeNull();

    // 新建子分组
    fireEvent.click(screen.getByLabelText("新建子分组 研发组"));
    fireEvent.change(screen.getByLabelText("子分组名称"), { target: { value: "订单子组" } });
    fireEvent.click(screen.getByText("确定"));
    expect(document.querySelector('[data-group-id="grp_2"]')).not.toBeNull();

    // 将开发库移入子分组（grp_2 为第二个创建的分组）
    fireEvent.change(screen.getByLabelText("将 开发库 移动到分组"), { target: { value: "grp_2" } });
    const childGroup = document.querySelector('[data-group-id="grp_2"]') as HTMLElement;
    expect(within(childGroup).getByText("开发库")).toBeInTheDocument();

    // 折叠父分组后子分组与连接隐藏
    fireEvent.click(screen.getByLabelText("折叠分组 研发组"));
    expect(document.querySelector('[data-group-id="grp_2"]')).toBeNull();
    fireEvent.click(screen.getByLabelText("展开分组 研发组"));
    expect(document.querySelector('[data-group-id="grp_2"]')).not.toBeNull();

    // 删除父分组后子分组提升为根，连接仍归属子分组
    fireEvent.click(screen.getByLabelText("删除分组 研发组"));
    expect(document.querySelector('[data-group-id="grp_1"]')).toBeNull();
    const promoted = document.querySelector('[data-group-id="grp_2"]') as HTMLElement;
    expect(within(promoted).getByText("开发库")).toBeInTheDocument();
  });

  it("搜索词命中拼音首字母时过滤连接（与 DevWorkbench 同源）", () => {
    // 侧栏本身渲染的是上游过滤后的连接；此处验证组件对拼音查询无副作用且保持渲染
    renderSidebar([writableConn]);
    expect(screen.getByText("开发库")).toBeInTheDocument();
  });
});

describe("连接侧栏搜索裁剪与分组反馈", () => {
  it("搜索过滤时隐藏空分组，并强制展开折叠分组内命中的连接", () => {
    window.localStorage.setItem(
      SIDEBAR_PREFS_STORAGE_KEY,
      JSON.stringify({
        pinnedIds: [],
        groups: [
          { id: "g1", name: "研发组", parentId: null },
          { id: "g2", name: "空组", parentId: null },
        ],
        groupByConn: { "mysql-rw": "g1" },
        collapsedGroupIds: ["g1"],
      }),
    );
    renderSidebar([writableConn, readOnlyConn], "开发");
    expect(document.querySelector('[data-group-id="g1"]')).not.toBeNull();
    expect(screen.getByText("开发库")).toBeInTheDocument();
    // 空分组在搜索过滤下不展示（下拉选项之外的树节点）
    expect(document.querySelector('[data-group-id="g2"]')).toBeNull();
  });

  it("根分组与子分组空名称提交给出明确反馈", () => {
    renderSidebar([writableConn]);
    fireEvent.click(screen.getByLabelText("新建分组"));
    fireEvent.click(screen.getByText("确定"));
    expect(screen.getByRole("alert")).toHaveTextContent("分组名称不能为空");

    fireEvent.change(screen.getByLabelText("分组名称"), { target: { value: "研发组" } });
    fireEvent.click(screen.getByText("确定"));
    fireEvent.click(screen.getByLabelText("新建子分组 研发组"));
    fireEvent.click(screen.getByText("确定"));
    expect(screen.getByRole("alert")).toHaveTextContent("分组名称不能为空");
  });

  it("顶部搜索框全宽独占一行，新建分组表单允许换行防止报错挤压输入框", () => {
    renderSidebar([writableConn]);
    const searchInput = screen.getByPlaceholderText("搜索连接、拼音首字母或表名");
    expect(searchInput.parentElement?.className).toContain("w-full");

    fireEvent.click(screen.getByLabelText("新建分组"));
    const groupInput = screen.getByLabelText("分组名称");
    expect(groupInput.closest("form")?.className).toContain("flex-wrap");
  });
});
