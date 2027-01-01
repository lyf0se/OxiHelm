import { ChevronDown, ChevronRight, Eye, Table2 } from "lucide-react";
import { filterTableTriggers } from "./schemaTriggerMatch";
import { SchemaTableChildren } from "./SchemaTableChildren";
import { setSchemaDragData } from "./schemaDrag";
import type { DbPreferences } from "../../lib/theme";
import type {
  ConnectionSummary,
  DbObjectNode,
  DbTableNode,
} from "../../types/oxihelm";
import type { SchemaContextMenuState } from "./types";
import type { Dispatch, MouseEvent, SetStateAction } from "react";

/** 对象树中的单张表/视图节点：展开箭头 + 可拖拽/右键的名称按钮 + 懒加载子节点。 */
export interface SchemaTableRowProps {
  conn: ConnectionSummary;
  database: string;
  dbKey: string;
  tbl: DbTableNode;
  isView: boolean;
  dbObjects: DbObjectNode[];
  expanded: boolean;
  isTabActive: boolean;
  dbPrefs: DbPreferences;
  onToggleChildren: () => void;
  openTableViewer: (
    conn: ConnectionSummary,
    database: string,
    tableName: string,
    tableType?: string,
    initialViewMode?: "data" | "structure" | "ddl",
  ) => void;
  onOpenTrigger: (obj: DbObjectNode) => void;
  setSchemaContextMenu: Dispatch<SetStateAction<SchemaContextMenuState | null>>;
}

export function SchemaTableRow({
  conn,
  database,
  dbKey,
  tbl,
  isView,
  dbObjects,
  expanded,
  isTabActive,
  dbPrefs,
  onToggleChildren,
  openTableViewer,
  onOpenTrigger,
  setSchemaContextMenu,
}: SchemaTableRowProps) {
  const Icon = isView ? Eye : Table2;
  const iconClass = isView ? "text-purple-400" : "text-accent";
  const triggers = filterTableTriggers(database, tbl.name, dbObjects);
  const isMongo = conn.kind === "mongodb";

  const openTableContextMenu = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    // MongoDB 集合节点不适用 SQL 表右键菜单（重命名/清空/删表等均为 SQL 语义），集合操作由 MongoPanel 提供
    if (isMongo) return;
    setSchemaContextMenu({
      x: Math.min(e.clientX, Math.max(12, window.innerWidth - 220)),
      y: Math.min(e.clientY, Math.max(12, window.innerHeight - 320)),
      conn,
      target: {
        kind: "table",
        database,
        tableName: tbl.name,
        tableType: tbl.tableType,
      },
    });
  };

  return (
    <div data-schema-table-row={`${dbKey}::${tbl.name}`}>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          data-table-toggle={tbl.name}
          aria-label={expanded ? "收起表子节点" : "展开表子节点"}
          aria-expanded={expanded}
          title="展开字段 / 索引 / 外键 / 触发器"
          onClick={onToggleChildren}
          className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-panel hover:text-slate-200"
        >
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </button>
        <button
          type="button"
          draggable
          data-schema-node={isView ? "view" : "table"}
          onDragStart={(e) =>
            setSchemaDragData(e.dataTransfer, {
              kind: "table",
              text: tbl.name,
              database,
              table: tbl.name,
            })
          }
          onClick={() => openTableViewer(conn, database, tbl.name, tbl.tableType)}
          onContextMenu={openTableContextMenu}
          title={tbl.comment || tbl.tableType}
          className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs transition ${
            isTabActive
              ? "bg-accent-soft font-semibold text-accent"
              : "text-slate-300 hover:bg-elevated hover:text-slate-100"
          }`}
        >
          <Icon className={`h-3 w-3 shrink-0 ${iconClass}`} />
          <span className="truncate font-mono">{tbl.name}</span>
          {dbPrefs.showTableComments && tbl.comment && (
            <span className="truncate text-2xs text-slate-500">{tbl.comment}</span>
          )}
        </button>
      </div>
      {expanded && (
        <SchemaTableChildren
          conn={conn}
          database={database}
          tableName={tbl.name}
          triggers={triggers}
          onOpenStructure={() =>
            openTableViewer(conn, database, tbl.name, tbl.tableType, "structure")
          }
          onOpenTrigger={onOpenTrigger}
        />
      )}
    </div>
  );
}
