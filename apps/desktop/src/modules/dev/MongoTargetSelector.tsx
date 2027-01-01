import type { DbDatabaseNode, DbTableNode } from "../../types/oxihelm";

/** MongoDB 目标选择器：数据库/集合下拉，并在集合下拉上支持右键打开集合菜单。 */
export interface MongoTargetSelectorProps {
  databases: DbDatabaseNode[];
  activeDb: string;
  collections: DbTableNode[];
  activeColl: string;
  onSelectTarget: (target: { database: string; collection: string }) => void;
  onOpenCollectionMenu: (menu: { x: number; y: number; database: string; collection: string }) => void;
}

export function MongoTargetSelector({
  databases,
  activeDb,
  collections,
  activeColl,
  onSelectTarget,
  onOpenCollectionMenu,
}: MongoTargetSelectorProps) {
  return (
    <>
      {databases.length > 0 && (
        <select
          aria-label="选择 MongoDB 数据库"
          value={activeDb}
          onChange={(e) => {
            const nextDb = e.target.value;
            const nextColls = databases.find((d) => d.name === nextDb)?.tables ?? [];
            onSelectTarget({ database: nextDb, collection: nextColls[0]?.name ?? "" });
          }}
          className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
        >
          {databases.map((d) => (
            <option key={d.name} value={d.name}>
              {d.name}
            </option>
          ))}
        </select>
      )}

      {collections.length > 0 && (
        <select
          aria-label="选择 MongoDB 集合"
          title="右键打开集合快捷菜单"
          value={activeColl}
          onChange={(e) => onSelectTarget({ database: activeDb, collection: e.target.value })}
          onContextMenu={(e) => {
            if (!activeColl) return;
            e.preventDefault();
            e.stopPropagation();
            onOpenCollectionMenu({
              x: Math.min(e.clientX, Math.max(8, window.innerWidth - 220)),
              y: Math.min(e.clientY, Math.max(8, window.innerHeight - 220)),
              database: activeDb,
              collection: activeColl,
            });
          }}
          className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
        >
          {collections.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
              {typeof c.rowEstimate === "number" ? ` (~${c.rowEstimate})` : ""}
            </option>
          ))}
        </select>
      )}
    </>
  );
}
