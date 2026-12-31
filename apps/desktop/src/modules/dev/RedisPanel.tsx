import {
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  FolderTree,
  Key,
  List,
  Pencil,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { ConnectionBrandIcon } from "../../components/SoftwareBrandIcon";
import { buildRedisKeyTree } from "../redisTree";
import { REDIS_DB_INDICES, REDIS_TYPE_BADGE, formatCompactServerVersion } from "./helpers";
import type { RedisTreeNode } from "../redisTree";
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
  const readOnly = isReadOnlyConnection(connection);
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
            disabled={testing}
            onClick={() => void openConnection(connection)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5" />
            {testing ? "探测中..." : "测试连接"}
          </button>
          <button
            type="button"
            disabled={scanningRedis}
            onClick={() =>
              void handleScanRedisForConn(connection, activeRedisDb, {
                refreshKeyspace: true,
              })
            }
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-300 hover:bg-elevated disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanningRedis ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>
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
                  void handleScanRedisForConn(connection, activeRedisDb, {
                    refreshKeyspace: true,
                  })
                }
                placeholder="SCAN 模式，如 user:*"
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-elevated/50 px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent focus:bg-panel"
              />
              <button
                type="button"
                disabled={scanningRedis}
                onClick={() =>
                  void handleScanRedisForConn(connection, activeRedisDb, {
                    refreshKeyspace: true,
                  })
                }
                className="rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent hover:brightness-95"
              >
                扫描
              </button>
            </div>
            <div className="flex items-center justify-between text-2xs text-slate-500">
              <span>共 {redisKeys.length} 个键</span>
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
          <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
            {redisKeys.length === 0 ? (
              <div className="space-y-2.5 p-4 text-center text-xs text-slate-500">
                {scanningRedis ? (
                  <div className="inline-flex items-center gap-1.5 text-slate-400">
                    <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
                    <span>正在扫描 db{activeRedisDb} 键空间...</span>
                  </div>
                ) : redisScanned || openConns[connection.id] ? (
                  <>
                    <div className="font-medium text-slate-300">
                      db{activeRedisDb} 当前暂无键（匹配 {redisPattern.trim() || "*"}）
                    </div>
                    {(() => {
                      const others = Object.entries(redisKeyspace)
                        .map(([idx, cnt]) => ({ idx: Number(idx), cnt }))
                        .filter((it) => it.idx !== activeRedisDb && it.cnt > 0)
                        .sort((a, b) => a.idx - b.idx);
                      if (others.length === 0) {
                        return (
                          <div className="text-2xs leading-relaxed text-slate-500">
                            整个 Redis 实例当前无数据，可在下方输入{" "}
                            <code className="rounded bg-elevated px-1 py-0.5 font-mono text-slate-300">
                              SET demo hello
                            </code>{" "}
                            写入测试键，或通过上方下拉切换 db0–db15
                          </div>
                        );
                      }
                      return (
                        <div className="space-y-1.5">
                          <div className="text-2xs text-slate-400">
                            检测到其他逻辑库有数据，点击切换：
                          </div>
                          <div className="flex flex-wrap justify-center gap-1.5">
                            {others.map((it) => (
                              <button
                                key={it.idx}
                                type="button"
                                onClick={() =>
                                  void handleSwitchRedisDb(connection, it.idx)
                                }
                                className="rounded-md border border-accent-border bg-accent-soft px-2 py-0.5 font-mono text-2xs font-medium text-accent hover:brightness-95"
                              >
                                db{it.idx} ({it.cnt})
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                ) : (
                  <div>双击连接或点击「扫描」浏览键空间</div>
                )}
              </div>
            ) : redisDisplayMode === "tree" ? (
              (() => {
                const treeNodes = buildRedisKeyTree(redisKeys);
                const renderNodes = (nodes: RedisTreeNode[], depth = 0) =>
                  nodes.map((node) => {
                    if (node.kind === "folder") {
                      const folderStateKey = `${connection.id}:${activeRedisDb}:${node.id}`;
                      const isExpanded = Boolean(expandedRedisFolders[folderStateKey]);
                      return (
                        <div key={node.id}>
                          <button
                            type="button"
                            style={{ paddingLeft: `${8 + depth * 12}px` }}
                            onClick={() =>
                              setExpandedRedisFolders((prev) => ({
                                ...prev,
                                [folderStateKey]: !prev[folderStateKey],
                              }))
                            }
                            className="flex w-full items-center justify-between gap-1.5 rounded-lg py-1.5 pr-2 text-left text-xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              {isExpanded ? (
                                <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                              ) : (
                                <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                              )}
                              {isExpanded ? (
                                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              ) : (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                              )}
                              <span className="truncate font-mono font-medium">
                                {node.label}
                              </span>
                            </span>
                            <span className="shrink-0 rounded-full bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-500">
                              {node.keyCount}
                            </span>
                          </button>
                          {isExpanded && (
                            <div className="space-y-0.5">
                              {renderNodes(node.children, depth + 1)}
                            </div>
                          )}
                        </div>
                      );
                    }
                    const item = node.entry;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        style={{ paddingLeft: `${10 + depth * 12}px` }}
                        title={item.key}
                        onClick={() => void handleSelectRedisKey(item.key)}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition ${
                          selectedRedisKey?.key === item.key
                            ? "bg-accent-soft font-medium text-accent"
                            : "text-slate-300 hover:bg-elevated"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Key className="h-3 w-3 shrink-0 opacity-70" />
                          <span className="truncate font-mono">{node.label}</span>
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                            REDIS_TYPE_BADGE[item.keyType] ?? "bg-elevated text-slate-400"
                          }`}
                        >
                          {item.keyType}
                        </span>
                      </button>
                    );
                  });
                return renderNodes(treeNodes);
              })()
            ) : (
              redisKeys.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => void handleSelectRedisKey(item.key)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    selectedRedisKey?.key === item.key
                      ? "bg-accent-soft font-medium text-accent"
                      : "text-slate-300 hover:bg-elevated"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Key className="h-3 w-3 shrink-0 opacity-70" />
                    <span className="truncate font-mono">{item.key}</span>
                  </span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                      REDIS_TYPE_BADGE[item.keyType] ?? "bg-elevated text-slate-400"
                    }`}
                  >
                    {item.keyType}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas/50">
          <div className="flex-1 overflow-auto p-4">
            {selectedRedisKey ? (
              (() => {
                const hasDecoded =
                  selectedRedisKey.decodedValue !== undefined &&
                  selectedRedisKey.decodedValue !== null;
                const hasHex = Boolean(selectedRedisKey.hexDump);
                const effectiveMode: "decoded" | "text" | "hex" =
                  redisViewMode === "decoded" && hasDecoded
                    ? "decoded"
                    : redisViewMode === "hex" && hasHex
                      ? "hex"
                      : "text";

                const formatBadge =
                  selectedRedisKey.valueFormat === "java_serialized"
                    ? {
                        label: "Java 序列化",
                        cls: "bg-purple-500/15 text-purple-300 border border-purple-500/30",
                      }
                    : selectedRedisKey.valueFormat === "json"
                      ? {
                          label: "JSON",
                          cls: "bg-sky-500/15 text-sky-400 border border-sky-500/30",
                        }
                      : selectedRedisKey.valueFormat === "binary"
                        ? {
                            label: "二进制",
                            cls: "bg-amber-500/15 text-amber-400 border border-amber-500/30",
                          }
                        : null;

                const renderDisplayText = (): string => {
                  if (effectiveMode === "hex" && selectedRedisKey.hexDump) {
                    return selectedRedisKey.hexDump;
                  }
                  if (effectiveMode === "decoded" && hasDecoded) {
                    return typeof selectedRedisKey.decodedValue === "string"
                      ? selectedRedisKey.decodedValue
                      : JSON.stringify(selectedRedisKey.decodedValue, null, 2);
                  }
                  return typeof selectedRedisKey.value === "string"
                    ? selectedRedisKey.value
                    : JSON.stringify(selectedRedisKey.value, null, 2);
                };
                const displayText = renderDisplayText();

                return (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-surface px-3.5 py-2.5 text-xs">
                      <span className="font-mono font-semibold text-slate-100">
                        {selectedRedisKey.key}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-2xs font-semibold uppercase ${
                          REDIS_TYPE_BADGE[selectedRedisKey.keyType] ??
                          "bg-elevated text-slate-400"
                        }`}
                      >
                        {selectedRedisKey.keyType}
                      </span>
                      {formatBadge && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-2xs font-semibold ${formatBadge.cls}`}
                        >
                          {formatBadge.label}
                        </span>
                      )}

                      <div className="ml-auto flex flex-wrap items-center gap-2">
                        {(hasDecoded || hasHex) && (
                          <div
                            role="group"
                            aria-label="Redis 键值视图切换"
                            className="inline-flex rounded-lg border border-slate-800 bg-elevated/70 p-0.5 text-2xs"
                          >
                            {hasDecoded && (
                              <button
                                type="button"
                                onClick={() => setRedisViewMode("decoded")}
                                className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "decoded" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
                              >
                                {selectedRedisKey.valueFormat === "json"
                                  ? "JSON 格式化"
                                  : "自动解码"}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setRedisViewMode("text")}
                              className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "text" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
                            >
                              原始文本
                            </button>
                            {hasHex && (
                              <button
                                type="button"
                                onClick={() => setRedisViewMode("hex")}
                                className={`rounded-md px-2 py-0.5 font-medium transition ${effectiveMode === "hex" ? "bg-panel font-semibold text-accent shadow-2xs" : "text-slate-400 hover:text-slate-100"}`}
                              >
                                Hex
                              </button>
                            )}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCopyText(displayText, "键值内容")}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100"
                        >
                          <Copy className="h-3 w-3" />
                          <span>复制</span>
                        </button>
                        {["string", "hash", "list", "set", "zset"].includes(
                          selectedRedisKey.keyType.toLowerCase(),
                        ) && (
                          <button
                            type="button"
                            disabled={readOnly}
                            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                            onClick={() => {
                              setRedisEditorError(null);
                              setRedisEditor({
                                mode: "edit",
                                conn: connection,
                                dbIndex: activeRedisDb,
                                detail: selectedRedisKey,
                              });
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated hover:text-slate-100"
                          >
                            <Pencil className="h-3 w-3" />
                            <span>编辑</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={readOnly}
                          title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                          onClick={() =>
                            void handleDeleteRedisKey(
                              connection,
                              activeRedisDb,
                              selectedRedisKey.key,
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-2xs text-red-400 hover:bg-red-500/20"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>删除</span>
                        </button>
                        <span className="font-mono text-2xs text-slate-500">
                          TTL：
                          {selectedRedisKey.ttlSecs === -1
                            ? "永不过期"
                            : `${selectedRedisKey.ttlSecs} s`}
                        </span>
                      </div>
                    </div>
                    <pre className="overflow-auto rounded-xl border border-slate-800 bg-panel p-4 font-mono text-xs leading-relaxed text-slate-100">
                      {displayText}
                    </pre>
                  </div>
                );
              })()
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
    </div>
  );
}
