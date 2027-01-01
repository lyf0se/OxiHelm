import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Key,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { buildRedisKeyTree } from "../redisTree";
import { REDIS_TYPE_BADGE } from "./helpers";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import type { RedisTreeNode } from "../redisTree";
import type { RedisKeyEntry } from "../../types/oxihelm";
import type { Dispatch, SetStateAction } from "react";

/** Redis 键列表视图（空态 / 分组树 / 平铺列表 + 多选批量删除 + 游标加载更多）。 */
export interface RedisKeyListViewProps {
  activeRedisDb: number;
  keys: RedisKeyEntry[];
  scanning: boolean;
  scanned: boolean;
  connected: boolean;
  redisPattern: string;
  displayMode: "tree" | "flat";
  expandedFolders: Record<string, boolean>;
  setExpandedFolders: Dispatch<SetStateAction<Record<string, boolean>>>;
  selectedKeyName: string | null;
  onSelectKey: (key: string) => void;
  keyspace: Record<number, number>;
  onSwitchDb: (db: number) => void;
  selectedKeys: Set<string>;
  onToggleSelect: (key: string) => void;
  onToggleAll: (keys: RedisKeyEntry[]) => void;
  readOnly: boolean;
  onDeleteSelected: () => void;
  batchDeleting: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  folderScope: string;
}

export function RedisKeyListView({
  activeRedisDb,
  keys,
  scanning,
  scanned,
  connected,
  redisPattern,
  displayMode,
  expandedFolders,
  setExpandedFolders,
  selectedKeyName,
  onSelectKey,
  keyspace,
  onSwitchDb,
  selectedKeys,
  onToggleSelect,
  onToggleAll,
  readOnly,
  onDeleteSelected,
  batchDeleting,
  hasMore,
  loadingMore,
  onLoadMore,
  folderScope,
}: RedisKeyListViewProps) {
  if (keys.length === 0) {
    return (
      <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
        <div className="space-y-2.5 p-4 text-center text-xs text-slate-500">
          {scanning ? (
            <div className="inline-flex items-center gap-1.5 text-slate-400">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>正在扫描 db{activeRedisDb} 键空间...</span>
            </div>
          ) : hasMore ? (
            <div className="space-y-2">
              <div className="font-medium text-slate-300">
                本页未匹配到键（匹配 {redisPattern.trim() || "*"}），仍可继续扫描下一页
              </div>
              <button
                type="button"
                disabled={loadingMore}
                onClick={onLoadMore}
                className="mx-auto block rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-2xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
              >
                {loadingMore ? "加载中..." : "加载更多"}
              </button>
            </div>
          ) : scanned || connected ? (
            <>
              <div className="font-medium text-slate-300">
                db{activeRedisDb} 当前暂无键（匹配 {redisPattern.trim() || "*"}）
              </div>
              {(() => {
                const others = Object.entries(keyspace)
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
                    <div className="text-2xs text-slate-400">检测到其他逻辑库有数据，点击切换：</div>
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {others.map((it) => (
                        <button
                          key={it.idx}
                          type="button"
                          onClick={() => onSwitchDb(it.idx)}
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
      </div>
    );
  }

  const allSelected = keys.every((entry) => selectedKeys.has(entry.key));
  const typeBadgeClass = (keyType: string) =>
    REDIS_TYPE_BADGE[keyType] ?? "bg-elevated text-slate-400";

  const renderKeyButton = (item: RedisKeyEntry) => (
    <div key={item.key} className="flex items-center gap-1">
      <input
        type="checkbox"
        aria-label={`选择键 ${item.key}`}
        checked={selectedKeys.has(item.key)}
        onChange={() => onToggleSelect(item.key)}
        className="ml-1 h-3 w-3 shrink-0 accent-[var(--color-accent)]"
      />
      <button
        type="button"
        title={item.key}
        onClick={() => onSelectKey(item.key)}
        className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition ${
          selectedKeyName === item.key
            ? "bg-accent-soft font-medium text-accent"
            : "text-slate-300 hover:bg-elevated"
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Key className="h-3 w-3 shrink-0 opacity-70" />
          <span className="truncate font-mono">{item.key}</span>
        </span>
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${typeBadgeClass(item.keyType)}`}
        >
          {item.keyType}
        </span>
      </button>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/70 px-2 py-1 text-2xs text-slate-400">
        <label className="inline-flex cursor-pointer select-none items-center gap-1">
          <input
            type="checkbox"
            aria-label="全选键"
            checked={allSelected}
            onChange={() => onToggleAll(keys)}
            className="h-3 w-3 accent-[var(--color-accent)]"
          />
          <span>全选</span>
        </label>
        <button
          type="button"
          disabled={readOnly || selectedKeys.size === 0 || batchDeleting}
          title={
            readOnly
              ? READ_ONLY_TOOLTIP
              : selectedKeys.size === 0
                ? "勾选左侧复选框选择要删除的键"
                : `批量删除已选中的 ${selectedKeys.size} 个键`
          }
          onClick={onDeleteSelected}
          className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 font-medium text-red-400 hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Trash2 className="h-3 w-3" />
          <span>{batchDeleting ? "删除中..." : `删除所选 (${selectedKeys.size})`}</span>
        </button>
      </div>
      <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {displayMode === "tree"
          ? (() => {
              const treeNodes = buildRedisKeyTree(keys);
              const renderNodes = (nodes: RedisTreeNode[], depth = 0) =>
                nodes.map((node) => {
                  if (node.kind === "folder") {
                    const folderStateKey = `${folderScope}:${node.id}`;
                    const isExpanded = Boolean(expandedFolders[folderStateKey]);
                    return (
                      <div key={node.id}>
                        <button
                          type="button"
                          style={{ paddingLeft: `${8 + depth * 12}px` }}
                          onClick={() =>
                            setExpandedFolders((prev) => ({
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
                            <span className="truncate font-mono font-medium">{node.label}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-500">
                            {node.keyCount}
                          </span>
                        </button>
                        {isExpanded && (
                          <div className="space-y-0.5">{renderNodes(node.children, depth + 1)}</div>
                        )}
                      </div>
                    );
                  }
                  const item = node.entry;
                  return (
                    <div key={item.key} className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        aria-label={`选择键 ${item.key}`}
                        checked={selectedKeys.has(item.key)}
                        onChange={() => onToggleSelect(item.key)}
                        className="ml-1 h-3 w-3 shrink-0 accent-[var(--color-accent)]"
                      />
                      <button
                        type="button"
                        title={item.key}
                        onClick={() => onSelectKey(item.key)}
                        style={{ marginLeft: `${4 + depth * 12}px` }}
                        className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition ${
                          selectedKeyName === item.key
                            ? "bg-accent-soft font-medium text-accent"
                            : "text-slate-300 hover:bg-elevated"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Key className="h-3 w-3 shrink-0 opacity-70" />
                          <span className="truncate font-mono">{node.label}</span>
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${typeBadgeClass(item.keyType)}`}
                        >
                          {item.keyType}
                        </span>
                      </button>
                    </div>
                  );
                });
              return renderNodes(treeNodes);
            })()
          : keys.map((item) => renderKeyButton(item))}
        {hasMore && (
          <div className="pt-1.5">
            <button
              type="button"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="w-full rounded-lg border border-slate-700 bg-panel px-2 py-1.5 text-2xs font-medium text-slate-300 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
            >
              {loadingMore ? "加载中..." : "加载更多"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
