import { useEffect, useRef } from "react";
import { Braces, Copy, Database } from "lucide-react";

/** MongoDB 集合右键菜单状态与定位。 */
export interface MongoCollectionMenuState {
  x: number;
  y: number;
  database: string;
  collection: string;
}

export interface MongoCollectionContextMenuProps {
  menu: MongoCollectionMenuState;
  onClose: () => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onInspectIndexes: () => void;
  onUseInAggregate: () => void;
}

const ITEM_CLASS =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated";

/**
 * MongoDB 集合节点右键菜单：复制集合名 / 复制限定名（跨库粘贴）/ 查看索引 / 在聚合管道中使用。
 * 不提供「删除集合」：当前核心后端未暴露 drop collection 能力，避免绕路或静默失败。
 */
export function MongoCollectionContextMenu({
  menu,
  onClose,
  onCopyText,
  onInspectIndexes,
  onUseInAggregate,
}: MongoCollectionContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const onScrollOrResize = () => onClose();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [onClose]);

  const qualified = `${menu.database}.${menu.collection}`;
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="集合右键菜单"
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 w-56 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
    >
      <div
        className="truncate border-b border-slate-800 px-3 py-1 font-mono text-2xs text-slate-400"
        title={qualified}
      >
        {qualified}
      </div>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          void onCopyText(menu.collection, "集合名");
        }}
        className={ITEM_CLASS}
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制集合名</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          void onCopyText(qualified, "限定名");
        }}
        className={ITEM_CLASS}
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span>复制限定名（跨库粘贴）</span>
      </button>
      <div className="my-1 border-t border-slate-800" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onInspectIndexes();
        }}
        className={ITEM_CLASS}
      >
        <Database className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>查看索引 / 字段与索引</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onUseInAggregate();
        }}
        className={ITEM_CLASS}
      >
        <Braces className="h-3.5 w-3.5 shrink-0 text-accent" />
        <span>在聚合管道中使用</span>
      </button>
    </div>
  );
}
