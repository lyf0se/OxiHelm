import { Activity, Code2, GitCompare, Network, PlugZap, Plus, RefreshCw, Square, Table2, X } from "lucide-react";
import { formatCompactServerVersion } from "./helpers";
import type { DevTab } from "./helpers";
import type { ConnectionSummary, DbSchemaTree, DbTestResult } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/**
 * SQL 工作台顶部多标签栏与连接上下文（服务器版本、当前库、测试连接）。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface SqlTabBarProps {
  setActiveDbByConn: Dispatch<SetStateAction<Record<string, string>>>;
  setActiveTabByConn: Dispatch<SetStateAction<Record<string, string>>>;
  connection: ConnectionSummary;
  currentSchema: DbSchemaTree | null;
  currentTabs: DevTab[];
  activeTab: DevTab | null;
  activeDatabase: string;
  testInfo: DbTestResult | null;
  testing: boolean;
  openConnection: (conn: ConnectionSummary) => Promise<void>;
  handleNewQueryTab: (prefillSql?: string) => void;
  handleCloseTab: (id: string) => void;
  /** 当前连接下正在执行查询的标签 ID 列表（多标签并行执行状态指示）。 */
  runningTabIds?: string[];
  /** 停止指定标签正在执行的查询（仅取消该标签的 query_id）。 */
  onCancelTabQuery?: (tabId: string) => void;
  onOpenSessionMonitor?: () => void;
  onOpenErDiagram?: () => void;
  onOpenSchemaDiff?: () => void;
}

export function SqlTabBar({
  setActiveDbByConn,
  setActiveTabByConn,
  connection,
  currentSchema,
  currentTabs,
  activeTab,
  activeDatabase,
  testInfo,
  testing,
  openConnection,
  handleNewQueryTab,
  handleCloseTab,
  runningTabIds = [],
  onCancelTabQuery,
  onOpenSessionMonitor,
  onOpenErDiagram,
  onOpenSchemaDiff,
}: SqlTabBarProps) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-elevated/40 px-2">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pt-1.5">
        {currentTabs.map((tab) => {
          const active = tab.id === activeTab?.id;
          const tabRunning = tab.kind === "query" && runningTabIds.includes(tab.id);
          return (
            <div
              key={tab.id}
              data-running-tab={tabRunning ? tab.id : undefined}
              onClick={() =>
                setActiveTabByConn((prev) => ({ ...prev, [connection.id]: tab.id }))
              }
              className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-3 py-1.5 text-xs transition ${
                active
                  ? "border-slate-800 bg-panel font-semibold text-accent"
                  : "border-transparent text-slate-500 hover:bg-panel/60 hover:text-slate-200"
              }`}
            >
              {tab.kind === "table" ? (
                <Table2 className="h-3 w-3 shrink-0 text-accent" />
              ) : tabRunning ? (
                <RefreshCw className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />
              ) : (
                <Code2 className="h-3 w-3 shrink-0" />
              )}
              <span className="max-w-36 truncate font-mono">{tab.title}</span>
              {tabRunning && onCancelTabQuery && (
                <button
                  type="button"
                  aria-label={`停止标签 ${tab.title} 的查询`}
                  title={`停止「${tab.title}」正在执行的查询（不影响其它标签）`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCancelTabQuery(tab.id);
                  }}
                  className="rounded p-0.5 text-red-400 hover:bg-red-500/20"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </button>
              )}
              {currentTabs.length > 1 && (
                <button
                  type="button"
                  aria-label={`关闭标签 ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCloseTab(tab.id);
                  }}
                  className="rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          );
        })}
        <button
          type="button"
          title="新建查询标签"
          onClick={() => handleNewQueryTab()}
          className="mb-1 ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-panel hover:text-accent"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 py-1 pr-1 text-2xs">
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          title={testInfo?.ok ? "已连接" : "未连接"}
          style={{
            backgroundColor: testInfo?.ok ? "#10B981" : "#94A3B8",
          }}
        />
        <span className="hidden max-w-28 truncate font-semibold text-slate-200 md:inline">
          {connection.name}
        </span>
        {testInfo?.ok && (
          <span
            title={testInfo.serverVersion}
            className="max-w-28 shrink-0 truncate rounded bg-accent-soft px-1.5 py-0.5 font-mono text-2xs font-semibold text-accent"
          >
            {formatCompactServerVersion(testInfo.serverVersion)}
          </span>
        )}
        {(connection.kind === "mysql" ||
          connection.kind === "mariadb" ||
          connection.kind === "postgres" ||
          connection.kind === "clickhouse" ||
          connection.kind === "sqlserver") &&
          (currentSchema && currentSchema.databases.length > 0 ? (
            <select
              value={activeDatabase}
              onChange={(e) =>
                setActiveDbByConn((prev) => ({
                  ...prev,
                  [connection.id]: e.target.value,
                }))
              }
              aria-label="选择当前数据库"
              className="max-w-36 truncate rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            >
              <option value="">默认库</option>
              {currentSchema.databases.map((d) => (
                <option key={d.name} value={d.name}>
                  {d.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={activeDatabase}
              onChange={(e) =>
                setActiveDbByConn((prev) => ({
                  ...prev,
                  [connection.id]: e.target.value,
                }))
              }
              placeholder="当前库名"
              className="w-24 rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            />
          ))}
        {onOpenErDiagram && (
          <button
            type="button"
            title="打开当前数据库的可视化 ER 关系图（SVG）"
            onClick={onOpenErDiagram}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
          >
            <Network className="h-3 w-3 text-accent" />
            <span>ER 图</span>
          </button>
        )}
        {onOpenSchemaDiff && (
          <button
            type="button"
            title="跨库 Schema Diff 结构对比并一键生成迁移 SQL"
            onClick={onOpenSchemaDiff}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
          >
            <GitCompare className="h-3 w-3 text-accent" />
            <span>结构对比</span>
          </button>
        )}
        {onOpenSessionMonitor &&
          (connection.kind === "mysql" ||
            connection.kind === "mariadb" ||
            connection.kind === "postgres" ||
            connection.kind === "clickhouse" ||
            connection.kind === "sqlserver") && (
            <button
              type="button"
              title="打开数据库活跃会话监控与慢查询管理抽屉"
              onClick={onOpenSessionMonitor}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
            >
              <Activity className="h-3 w-3 text-accent" />
              <span>会话监控</span>
            </button>
          )}
        <button
          type="button"
          disabled={testing}
          onClick={() => void openConnection(connection)}
          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
        >
          <PlugZap className="h-3 w-3" />
          {testing ? "探测中..." : "测试连接"}
        </button>
      </div>
    </div>
  );
}
