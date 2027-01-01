import { useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderOpen, Plus, Trash2 } from "lucide-react";
import { ConnectionSidebarCard } from "./ConnectionSidebarCard";
import { MAX_GROUP_NAME_LEN } from "./connectionSidebarModel";
import type { ConnectionCardContext } from "./ConnectionSidebarCard";
import type { SidebarGroupNode } from "./connectionSidebarModel";

export interface ConnectionGroupSectionProps {
  node: SidebarGroupNode;
  ctx: ConnectionCardContext;
  collapsedGroupIds: string[];
  onToggleCollapse: (groupId: string) => void;
  onAddGroup: (name: string, parentId: string | null) => boolean;
  onDeleteGroup: (groupId: string) => void;
}

/** 递归渲染嵌套连接分组：折叠、追加子分组、删除分组（不删除连接）与组内连接卡片。 */
export function ConnectionGroupSection({
  node,
  ctx,
  collapsedGroupIds,
  onToggleCollapse,
  onAddGroup,
  onDeleteGroup,
}: ConnectionGroupSectionProps) {
  const [addingChild, setAddingChild] = useState(false);
  const [childName, setChildName] = useState("");
  const collapsed = collapsedGroupIds.includes(node.group.id);
  const totalConnections =
    node.connections.length + node.children.reduce((sum, child) => sum + countConnections(child), 0);

  const submitChild = () => {
    if (onAddGroup(childName, node.group.id)) {
      setChildName("");
      setAddingChild(false);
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
        <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover/grp:flex">
          <button
            type="button"
            title={`在「${node.group.name}」下新建子分组`}
            aria-label={`新建子分组 ${node.group.name}`}
            onClick={() => setAddingChild((v) => !v)}
            className="rounded p-0.5 text-slate-400 hover:bg-panel hover:text-slate-100"
          >
            <Plus className="h-3 w-3" />
          </button>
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

      {addingChild && !collapsed && (
        <form
          className="flex items-center gap-1 px-1.5"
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
            onChange={(e) => setChildName(e.target.value)}
            className="min-w-0 flex-1 rounded border border-slate-700 bg-elevated px-1.5 py-0.5 text-2xs text-slate-100 outline-none focus:border-accent"
          />
          <button type="submit" className="rounded bg-accent px-1.5 py-0.5 text-2xs text-accent-fg">
            确定
          </button>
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
