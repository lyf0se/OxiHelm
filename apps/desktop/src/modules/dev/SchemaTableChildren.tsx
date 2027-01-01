import { useEffect, useState } from "react";
import { Hash, KeyRound, Link2, RefreshCw, Zap } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { setSchemaDragData } from "./schemaDrag";
import type { ConnectionSummary, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

/** 表节点展开后的子节点：字段 / 索引 / 外键 / 触发器（懒加载表结构）。 */
export interface SchemaTableChildrenProps {
  conn: ConnectionSummary;
  database: string;
  tableName: string;
  triggers: DbObjectNode[];
  onOpenStructure: () => void;
  onOpenTrigger: (obj: DbObjectNode) => void;
}

export function SchemaTableChildren({
  conn,
  database,
  tableName,
  triggers,
  onOpenStructure,
  onOpenTrigger,
}: SchemaTableChildrenProps) {
  const [structure, setStructure] = useState<DbTableStructure | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void Promise.resolve()
      .then(() => oxiBridge.dbTableStructure(conn.id, database || null, tableName))
      .then((res) => {
        if (cancelled) return;
        setStructure(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [conn.id, database, tableName, reloadTick]);

  if (loading) {
    return (
      <div className="ml-4 mt-0.5 flex items-center gap-1.5 border-l border-slate-800 py-0.5 pl-2 text-2xs text-slate-500">
        <RefreshCw className="h-3 w-3 animate-spin text-accent" />
        <span>加载字段 / 索引 / 外键...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="ml-4 mt-0.5 flex items-center gap-1.5 border-l border-red-500/30 py-0.5 pl-2 text-2xs text-red-400"
      >
        <span className="min-w-0 flex-1 truncate">加载子节点失败：{error}</span>
        <button
          type="button"
          onClick={() => setReloadTick((tick) => tick + 1)}
          className="shrink-0 rounded border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:bg-elevated"
        >
          重试
        </button>
      </div>
    );
  }

  const columns = structure?.columns ?? [];
  const indexes = structure?.indexes ?? [];
  const foreignKeys = structure?.foreignKeys ?? [];
  const groupTitle = "flex items-center gap-1 px-1 py-0.5 text-2xs font-medium text-slate-400";

  return (
    <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-1.5">
      <div>
        <div className={groupTitle}>
          <span>字段</span>
          <span className="font-mono text-slate-600">{columns.length}</span>
        </div>
        <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-1">
          {columns.length === 0 ? (
            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无字段</div>
          ) : (
            columns.map((col) => (
              <button
                key={col.name}
                type="button"
                draggable
                data-column-node={col.name}
                onDragStart={(e) =>
                  setSchemaDragData(e.dataTransfer, {
                    kind: "column",
                    text: col.name,
                    database,
                    table: tableName,
                    column: col.name,
                  })
                }
                onClick={onOpenStructure}
                title={`${col.name} · ${col.dataType}${col.isPrimaryKey ? " · 主键" : ""}，点击定位表结构`}
                className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
              >
                {col.isPrimaryKey ? (
                  <Hash className="h-3 w-3 shrink-0 text-amber-400" />
                ) : (
                  <span className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate font-mono">{col.name}</span>
                <span className="ml-auto shrink-0 truncate font-mono text-2xs text-slate-500">
                  {col.dataType}
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div>
        <div className={groupTitle}>
          <KeyRound className="h-3 w-3 shrink-0 text-amber-400" />
          <span>索引</span>
          <span className="font-mono text-slate-600">{indexes.length}</span>
        </div>
        <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-1">
          {indexes.length === 0 ? (
            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无索引</div>
          ) : (
            indexes.map((idx) => (
              <button
                key={idx.name}
                type="button"
                onClick={onOpenStructure}
                title={`${idx.name} (${idx.columns.join(", ")})${idx.isPrimary ? " · 主键" : idx.isUnique ? " · 唯一" : ""}`}
                className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
              >
                <span className="truncate font-mono">{idx.name}</span>
                <span className="ml-auto shrink-0 font-mono text-2xs text-slate-500">
                  {idx.columns.join(",")}
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div>
        <div className={groupTitle}>
          <Link2 className="h-3 w-3 shrink-0 text-sky-400" />
          <span>外键</span>
          <span className="font-mono text-slate-600">{foreignKeys.length}</span>
        </div>
        <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-1">
          {foreignKeys.length === 0 ? (
            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无外键</div>
          ) : (
            foreignKeys.map((fk) => (
              <button
                key={fk.name}
                type="button"
                onClick={onOpenStructure}
                title={`${fk.name}: (${fk.columns.join(", ")}) → ${fk.referencedTable}(${fk.referencedColumns.join(", ")})`}
                className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
              >
                <span className="truncate font-mono">{fk.name}</span>
                <span className="ml-auto shrink-0 truncate font-mono text-2xs text-slate-500">
                  {fk.referencedTable}
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div>
        <div className={groupTitle}>
          <Zap className="h-3 w-3 shrink-0 text-orange-400" />
          <span>触发器</span>
          <span className="font-mono text-slate-600">{triggers.length}</span>
        </div>
        <div className="ml-3 space-y-0.5 border-l border-slate-800 pl-1">
          {triggers.length === 0 ? (
            <div className="px-1.5 py-0.5 text-2xs text-slate-500">暂无触发器</div>
          ) : (
            triggers.map((obj) => (
              <button
                key={`${obj.objectType}::${obj.name}`}
                type="button"
                draggable
                onDragStart={(e) =>
                  setSchemaDragData(e.dataTransfer, {
                    kind: "object",
                    text: obj.name,
                    database,
                    table: tableName,
                    objectType: obj.objectType,
                  })
                }
                onClick={() => onOpenTrigger(obj)}
                title={obj.comment || obj.objectType}
                className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-slate-300 transition hover:bg-elevated hover:text-slate-100"
              >
                <Zap className="h-3 w-3 shrink-0 text-orange-400" />
                <span className="truncate font-mono">{obj.name}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
