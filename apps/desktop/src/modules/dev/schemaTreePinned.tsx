import { Star } from "lucide-react";
import type { ConnectionSummary, DbObjectNode } from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/** 对象树顶部「固定」区的条目描述。 */
export interface PinnedEntry {
  key: string;
  label: string;
  kind: "database" | "table" | "object";
  database: string;
  tableName?: string;
  tableType?: string;
  object?: DbObjectNode;
}

/** 对象树顶部固定对象区（从 SchemaTree 拆出，控制单文件行数并保持交互一致）。 */
export interface SchemaTreePinnedSectionProps {
  conn: ConnectionSummary;
  entries: PinnedEntry[];
  onSelectConnection: (id: string) => void;
  setActiveDbByConn: Dispatch<SetStateAction<Record<string, string>>>;
  openTableViewer: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType?: string,
    initialViewMode?: "data" | "structure" | "ddl",
  ) => void;
  openObjectDefinition?: (
    conn: ConnectionSummary,
    database: string,
    obj: DbObjectNode,
  ) => void;
  setSchemaContextMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
  clampMenuPos: (clientX: number, clientY: number) => { x: number; y: number };
}

export function SchemaTreePinnedSection({
  conn,
  entries,
  onSelectConnection,
  setActiveDbByConn,
  openTableViewer,
  openObjectDefinition,
  setSchemaContextMenu,
  clampMenuPos,
}: SchemaTreePinnedSectionProps) {
  return (
    <div className="mb-1 space-y-0.5 px-1">
      <div className="flex items-center gap-1 text-2xs font-medium text-slate-400">
        <Star className="h-3 w-3 text-amber-400" />
        <span>固定</span>
        <span className="font-mono text-slate-600">{entries.length}</span>
      </div>
      {entries.map((entry) => (
        <button
          key={entry.key}
          type="button"
          data-pinned-entry={entry.key}
          title={`固定对象：${entry.label}（右键可取消固定）`}
          onClick={() => {
            if (entry.kind === "database") {
              onSelectConnection(conn.id);
              setActiveDbByConn((prev) => ({ ...prev, [conn.id]: entry.database }));
            } else if (entry.kind === "table" && entry.tableName) {
              openTableViewer(conn, entry.database, entry.tableName, entry.tableType);
            } else if (entry.object) {
              onSelectConnection(conn.id);
              openObjectDefinition?.(conn, entry.database, entry.object);
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const pos = clampMenuPos(e.clientX, e.clientY);
            if (entry.kind === "object" && entry.object) {
              setSchemaContextMenu({
                ...pos,
                conn,
                target: { kind: "object", database: entry.database, object: entry.object },
              });
            } else if (entry.kind === "table" && entry.tableName) {
              // MongoDB 集合不使用 SQL 表菜单
              if (conn.kind === "mongodb") return;
              setSchemaContextMenu({
                ...pos,
                conn,
                target: {
                  kind: "table",
                  database: entry.database,
                  tableName: entry.tableName,
                  tableType: entry.tableType ?? "TABLE",
                },
              });
            } else {
              setSchemaContextMenu({
                ...pos,
                conn,
                target: { kind: "database", database: entry.database },
              });
            }
          }}
          className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
        >
          <Star className="h-3 w-3 shrink-0 text-amber-400" />
          <span className="truncate font-mono">{entry.label}</span>
        </button>
      ))}
    </div>
  );
}
