import { useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderOpen, Plus, Trash2 } from "lucide-react";
import { ConnectionSidebarCard } from "./ConnectionSidebarCard";
import { MAX_GROUP_DEPTH, MAX_GROUP_NAME_LEN } from "./connectionSidebarModel";
import type { ConnectionCardContext } from "./ConnectionSidebarCard";
import type { SidebarGroupNode } from "./connectionSidebarModel";

export interface ConnectionGroupSectionProps {
  node: SidebarGroupNode;
  ctx: ConnectionCardContext;
  collapsedGroupIds: string[];
  onToggleCollapse: (groupId: string) => void;
  onAddGroup: (name: string, parentId: string | null) => boolean;
  onDeleteGroup: (groupId: string) => void;
  /** 搜索过滤中：强制展开分组并展示命中的连接。 */
  searchActive?: boolean;
}

/** 递归渲染嵌套连接分组：折叠、追加子分组、删除分组（不删除连接）与组内连接卡片。 */
export function ConnectionGroupSection({
  node,
  ctx,
  collapsedGroupIds,
  onToggleCollapse,
  onAddGroup,
  onDeleteGroup,
  searchActive = false,
}: ConnectionGroupSectionProps) {
  const [addingChild, setAddingChild] = useState(false);
  const [childName, setChildName] = useState("");
  const [childError, setChildError] = useState<string | null>(null);
  // 搜索时强制展开命中分组，避免折叠分组内的匹配连接不可见
  const collapsed = !searchActive && collapsedGroupIds.includes(node.group.id);
  const canAddChild = node.depth + 1 < MAX_GROUP_DEPTH;
  const totalConnections =
    node.connections.length + node.children.reduce((sum, child) => sum + countConnections(child), 0);

  const submitChild = () => {
    const trimmed = childName.trim();
    if (!trimmed) {
      setChildError("分组名称不能为空");
      return;
    }
    if (!canAddChild) {
      setChildError(`已达最大嵌套层级（${MAX_GROUP_DEPTH} 层）`);
      return;
    }
    if (onAddGroup(trimmed, node.group.id)) {
      setChildName("");
      setChildError(null);
      setAddingChild(false);
    } else {
      setChildError("无法创建分组（名称重复或已达最大嵌套层级）");
    }
  };

  return (
    <div className="space-y-0.5" data-group-id={node.group.id}>
      <div
        className="group/grp flex items-center justify-between rounded-lg px-1.5 py-1 text-2xs font-medium text-slate-400 hover:bg-elevated/40"
        style={{ paddingLeft: 6 + node.depth * 12 }}
      >
        <button
          type="button"
          onClick={() => onToggleCollapse(node.group.id)}
          aria-label={collapsed ? `展开分组 ${node.group.name}` : `折叠分组 ${node.group.name}`}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
        >
          {collapsed ? <ChevronRight className="h-3 w-3 shrink-0" /> : <ChevronDown className="h-3 w-3 shrink-0" />}
          {collapsed ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-accent/80" />
          ) : (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent/80" />
          )}
          <span className="truncate">{node.group.name}</span>
          <span className="ml-1 shrink-0 font-mono tabular-nums text-slate-500">{totalConnections}</span>
        </button>
        <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover/grp:flex group-focus-within/grp:flex">
          {canAddChild && (
            <button
              type="button"
              title={`在「${node.group.name}」下新建子分组`}
              aria-label={`新建子分组 ${node.group.name}`}
              onClick={() => {
                if (collapsed) onToggleCollapse(node.group.id);
                setAddingChild((v) => !v);
                setChildError(null);
              }}
              className="rounded p-0.5 text-slate-400 hover:bg-panel hover:text-slate-100"
            >
              <Plus className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            title={`删除分组 ${node.group.name}`}
            aria-label={`删除分组 ${node.group.name}`}
            onClick={() => onDeleteGroup(node.group.id)}
            className="rounded p-0.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>

      {addingChild && (
        <form
          className="flex flex-wrap items-center gap-1 px-1.5"
          style={{ paddingLeft: 18 + (node.depth + 1) * 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            submitChild();
          }}
        >
          <input
            autoFocus
            aria-label="子分组名称"
            placeholder="子分组名称"
            maxLength={MAX_GROUP_NAME_LEN}
            value={childName}
            onChange={(e) => {
              setChildName(e.target.value);
              if (childError) setChildError(null);
            }}
            className="min-w-0 flex-1 rounded border border-slate-700 bg-elevated px-1.5 py-0.5 text-2xs text-slate-100 outline-none focus:border-accent"
          />
          <button type="submit" className="rounded bg-accent px-1.5 py-0.5 text-2xs text-accent-fg">
            确定
          </button>
          {childError && (
            <span role="alert" className="w-full text-2xs text-red-400">
              {childError}
            </span>
          )}
        </form>
      )}

      {!collapsed && (
        <div className="space-y-1">
          {node.children.map((child) => (
            <ConnectionGroupSection
              key={child.group.id}
              node={child}
              ctx={ctx}
              collapsedGroupIds={collapsedGroupIds}
              onToggleCollapse={onToggleCollapse}
              onAddGroup={onAddGroup}
              onDeleteGroup={onDeleteGroup}
              searchActive={searchActive}
            />
          ))}
          <div className="space-y-1" style={{ paddingLeft: 4 + node.depth * 8 }}>
            {node.connections.map((conn) => (
              <ConnectionSidebarCard key={conn.id} conn={conn} ctx={ctx} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function countConnections(node: SidebarGroupNode): number {
  return node.connections.length + node.children.reduce((sum, child) => sum + countConnections(child), 0);
}
