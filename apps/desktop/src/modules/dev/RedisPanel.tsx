import { useState } from "react";
import {
  ArrowLeftRight,
  Clock,
  FolderTree,
  List,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  TerminalSquare,
  X,
} from "lucide-react";
import { ConnectionBrandIcon } from "../../components/SoftwareBrandIcon";
import { REDIS_DB_INDICES, formatCompactServerVersion } from "./helpers";
import { RedisAdminOverlays } from "./redisAdminOverlays";
import { RedisDataIoModal } from "./RedisDataIoModal";
import { RedisKeyDetailView } from "./redisKeyDetailView";
import { RedisKeyListView } from "./redisKeyListView";
import { useRedisPanelAdmin } from "./useRedisPanelAdmin";
import type {
  ConnectionSummary,
  DbTestResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyEntry,
} from "../../types/oxihelm";
import type { ImeGate } from "../../lib/ime";
import type { RedisEditorState, RedisValueViewMode } from "./types";
import type { Dispatch, SetStateAction, RefObject } from "react";
import { isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";

/**
 * Redis 工作台：键空间扫描、分组树/列表、键值详情与命令终端。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface RedisPanelProps {
  openConns: Record<string, boolean>;
  redisPattern: string;
  setRedisPattern: Dispatch<SetStateAction<string>>;
  scanningRedis: boolean;
  redisViewMode: RedisValueViewMode;
  setRedisViewMode: Dispatch<SetStateAction<RedisValueViewMode>>;
  redisCmd: string;
  setRedisCmd: Dispatch<SetStateAction<string>>;
  runningRedisCmd: boolean;
  redisDisplayMode: "tree" | "flat";
  setRedisDisplayMode: Dispatch<SetStateAction<"tree" | "flat">>;
  expandedRedisFolders: Record<string, boolean>;
  setExpandedRedisFolders: Dispatch<SetStateAction<Record<string, boolean>>>;
  setRedisEditor: Dispatch<SetStateAction<RedisEditorState | null>>;
  setRedisEditorError: Dispatch<SetStateAction<string | null>>;
  imeGateRef: RefObject<ImeGate>;
  connection: ConnectionSummary;
  testInfo: DbTestResult | null;
  testing: boolean;
  activeRedisDb: number;
  redisKeys: RedisKeyEntry[];
  redisScanned: boolean;
  redisKeyspace: Record<number, number>;
  selectedRedisKey: RedisKeyDetail | null;
  redisCmdResult: RedisCommandResult | null;
  handleScanRedisForConn: (
    conn: ConnectionSummary,
    dbOverride?: number,
    opts?: { silentNotify?: boolean; refreshKeyspace?: boolean },
  ) => Promise<RedisKeyEntry[]>;
  handleSwitchRedisDb: (conn: ConnectionSummary, nextDb: number) => Promise<void>;
  openConnection: (conn: ConnectionSummary) => Promise<void>;
  handleCopyText: (text: string, label: string) => Promise<void>;
  handleRunRedisCmd: (overrideCmd?: string) => Promise<void>;
  handleSelectRedisKey: (key: string) => Promise<void>;
  handleDeleteRedisKey: (conn: ConnectionSummary, dbIndex: number, key: string) => Promise<void>;
}

export function RedisPanel({
  openConns,
  redisPattern,
  setRedisPattern,
  scanningRedis,
  redisViewMode,
  setRedisViewMode,
  redisCmd,
  setRedisCmd,
  runningRedisCmd,
  redisDisplayMode,
  setRedisDisplayMode,
  expandedRedisFolders,
  setExpandedRedisFolders,
  setRedisEditor,
  setRedisEditorError,
  imeGateRef,
  connection,
  testInfo,
  testing,
  activeRedisDb,
  redisKeys,
  redisScanned,
  redisKeyspace,
  selectedRedisKey,
  redisCmdResult,
  handleScanRedisForConn,
  handleSwitchRedisDb,
  openConnection,
  handleCopyText,
  handleRunRedisCmd,
  handleSelectRedisKey,
  handleDeleteRedisKey,
}: RedisPanelProps) {
  const [dataIoOpen, setDataIoOpen] = useState(false);
  const readOnly = isReadOnlyConnection(connection);
  const admin = useRedisPanelAdmin({
    connection,
    activeRedisDb,
    redisPattern,
    redisKeys,
    selectedRedisKey,
    readOnly,
    onRefreshKeyDetail: handleSelectRedisKey,
  });
  const selectedDetail = admin.visibleSelectedKey;
  const scanning = scanningRedis || admin.cursorScanning;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <ConnectionBrandIcon kind={connection.kind} size="xs" accentColor={connection.color} />
          <span className="truncate text-xs font-bold text-slate-100">
            {connection.name}
          </span>
          <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs font-medium uppercase text-slate-400">
            REDIS
          </span>
          {testInfo?.ok && (
            <span
              title={testInfo.serverVersion}
              className="max-w-36 shrink-0 truncate rounded-full border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-2xs font-semibold text-accent"
            >
              {formatCompactServerVersion(testInfo.serverVersion)} · {testInfo.elapsedMs} ms
            </span>
          )}
          <select
            aria-label="选择 Redis 逻辑库"
            value={activeRedisDb}
            onChange={(e) => void handleSwitchRedisDb(connection, Number(e.target.value))}
            className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
          >
            {REDIS_DB_INDICES.map((idx) => {
              const cnt = redisKeyspace[idx];
              return (
                <option key={idx} value={idx}>
                  db{idx}
                  {typeof cnt === "number" ? ` (${cnt})` : ""}
                </option>
              );
            })}
          </select>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onClick={() => {
              setRedisEditorError(null);
              setRedisEditor({
                mode: "create",
                conn: connection,
                dbIndex: activeRedisDb,
                detail: null,
              });
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增键</span>
          </button>
          <button
            type="button"
            onClick={() => setDataIoOpen(true)}
            title="跨逻辑库/跨实例迁移、DUMP 备份与 RESTORE 还原"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            <span>备份/迁移</span>
          </button>
          <button
            type="button"
            onClick={admin.openSlowlog}
            title="查看 Redis SLOWLOG GET 慢日志（只读）"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs font-medium text-slate-200 hover:bg-elevated"
          >
            <Clock className="h-3.5 w-3.5" />
            <span>慢日志</span>
          </button>
          <button
            type="button"
            disabled={testing}
            onClick={() => void openConnection(connection)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5" />
            {testing ? "探测中..." : "测试连接"}
          </button>
          <button
            type="button"
            disabled={scanning}
            onClick={() => void admin.handleScanClick()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>
      {(admin.error || admin.notice) && (
        <div
          role={admin.error ? "alert" : "status"}
          className={`flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1 text-2xs ${admin.error ? "border-red-500/30 bg-red-500/10 text-red-300" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"}`}
        >
          <span className="min-w-0 flex-1 truncate">{admin.error ?? admin.notice}</span>
          <button
            type="button"
            aria-label="关闭 Redis 提示"
            onClick={admin.dismissFeedback}
            className="rounded p-0.5 hover:bg-elevated"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-panel">
          <div className="space-y-1.5 border-b border-slate-800 p-2.5">
            <div className="flex gap-1.5">
              <input
                type="text"
                value={redisPattern}
                onChange={(e) => setRedisPattern(e.target.value)}
                onCompositionStart={() => imeGateRef.current.onCompositionStart()}
                onCompositionEnd={() => imeGateRef.current.onCompositionEnd()}
                onKeyDown={(e) =>
                  e.key === "Enter" &&
                  !imeGateRef.current.isComposingOrRecent(e) &&
                  void admin.handleScanClick()
                }
                placeholder="SCAN 模式，如 user:*"
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
              />
              <button
                type="button"
                disabled={scanning}
                onClick={() => void admin.handleScanClick()}
                className="rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent hover:brightness-95"
              >
                扫描
              </button>
            </div>
            <div className="flex items-center justify-between text-2xs text-slate-500">
              <span>共 {admin.displayKeys.length} 个键</span>
              <div
                role="group"
                aria-label="Redis 键列表视图切换"
                className="inline-flex rounded-md border border-slate-800 bg-elevated/60 p-0.5"
              >
                <button
                  type="button"
                  title="按冒号命名空间分组展示"
                  onClick={() => setRedisDisplayMode("tree")}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium transition ${
                    redisDisplayMode === "tree"
                      ? "bg-panel text-accent shadow-2xs"
                      : "text-slate-400 hover:text-slate-100"
                  }`}
                >
                  <FolderTree className="h-3 w-3" />
                  <span>分组树</span>
                </button>
                <button
                  type="button"
                  title="平铺列表展示"
                  onClick={() => setRedisDisplayMode("flat")}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium transition ${
                    redisDisplayMode === "flat"
                      ? "bg-panel text-accent shadow-2xs"
                      : "text-slate-400 hover:text-slate-100"
                  }`}
                >
                  <List className="h-3 w-3" />
                  <span>列表</span>
                </button>
              </div>
            </div>
          </div>
          <RedisKeyListView
            activeRedisDb={activeRedisDb}
            keys={admin.displayKeys}
            scanning={scanning}
            scanned={redisScanned || admin.cursorScanned}
            connected={Boolean(openConns[connection.id])}
            redisPattern={redisPattern}
            displayMode={redisDisplayMode}
            expandedFolders={expandedRedisFolders}
            setExpandedFolders={setExpandedRedisFolders}
            selectedKeyName={selectedDetail?.key ?? null}
            onSelectKey={(key) => void handleSelectRedisKey(key)}
            keyspace={redisKeyspace}
            onSwitchDb={(db) => void handleSwitchRedisDb(connection, db)}
            selectedKeys={admin.selectedKeySet}
            onToggleSelect={admin.toggleKeySelected}
            onToggleAll={admin.toggleAllKeys}
            readOnly={readOnly}
            onDeleteSelected={admin.handleDeleteSelected}
            batchDeleting={admin.batchDeleting}
            hasMore={admin.hasMore}
            loadingMore={admin.loadingMore}
            onLoadMore={() => void admin.handleLoadMore()}
            folderScope={`${connection.id}:${activeRedisDb}`}
          />
        </div>

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas/50">
          <div className="flex-1 overflow-auto p-4">
            {selectedDetail ? (
              <RedisKeyDetailView
                detail={selectedDetail}
                viewMode={redisViewMode}
                setViewMode={setRedisViewMode}
                readOnly={readOnly}
                onCopyText={handleCopyText}
                onEdit={() => {
                  setRedisEditorError(null);
                  setRedisEditor({
                    mode: "edit",
                    conn: connection,
                    dbIndex: activeRedisDb,
                    detail: selectedDetail,
                  });
                }}
                onDelete={() =>
                  void handleDeleteRedisKey(connection, activeRedisDb, selectedDetail.key)
                }
                ttlEditing={admin.ttlEditing}
                ttlInput={admin.ttlInput}
                onTtlInputChange={admin.setTtlInput}
                ttlPermanent={admin.ttlPermanent}
                onTtlPermanentChange={admin.setTtlPermanent}
                ttlBusy={admin.ttlBusy}
                ttlError={admin.ttlError}
                onStartTtlEdit={admin.startTtlEdit}
                onCancelTtlEdit={admin.cancelTtlEdit}
                onSubmitTtlEdit={admin.submitTtlEdit}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-xs text-slate-500">
                <div>
                  在左侧选择一个键查看详情，或在下方输入 Redis 命令（当前库：
                  <span className="font-mono font-semibold text-slate-300">
                    db{activeRedisDb}
                  </span>
                  ）
                </div>
                <div className="flex flex-wrap justify-center gap-1.5">
                  {["INFO keyspace", "DBSIZE", "INFO memory", "INFO server"].map((cmd) => (
                    <button
                      key={cmd}
                      type="button"
                      disabled={runningRedisCmd}
                      onClick={() => void handleRunRedisCmd(cmd)}
                      className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1 font-mono text-2xs text-slate-300 transition hover:border-accent-border hover:text-accent disabled:opacity-50"
                    >
                      {cmd}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="shrink-0 border-t border-slate-800 bg-panel p-3">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <TerminalSquare className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-accent" />
                <input
                  type="text"
                  value={redisCmd}
                  onChange={(e) => setRedisCmd(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void handleRunRedisCmd()}
                  placeholder="输入 Redis 命令，如 GET user:1 或 SET k v EX 60"
                  className="w-full rounded-lg border border-slate-700 bg-code py-1.5 pl-8 pr-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
              </div>
              <button
                type="button"
                disabled={runningRedisCmd}
                onClick={() => void handleRunRedisCmd()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {runningRedisCmd ? "执行中..." : "执行"}
              </button>
            </div>
            {redisCmdResult && (
              <pre className="mt-2 max-h-36 overflow-auto rounded-xl border border-slate-800 bg-code p-2.5 font-mono text-2xs text-accent">
                {`[${redisCmdResult.elapsedMs} ms]\n${
                  typeof redisCmdResult.output === "string"
                    ? redisCmdResult.output
                    : JSON.stringify(redisCmdResult.output, null, 2)
                }`}
              </pre>
            )}
          </div>
        </div>
      </div>
      <RedisAdminOverlays admin={admin} />
      {dataIoOpen && (
        <RedisDataIoModal
          connection={connection}
          activeDb={activeRedisDb}
          onClose={() => setDataIoOpen(false)}
          onDone={() =>
            void handleScanRedisForConn(connection, activeRedisDb, { silentNotify: true })
          }
        />
      )}
    </div>
  );
}
