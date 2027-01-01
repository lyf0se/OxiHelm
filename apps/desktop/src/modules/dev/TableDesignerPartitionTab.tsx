import type { ConnectionKind } from "../../types/oxihelm";
import { partitionStrategiesFor } from "./triggerUi";
import type { DesignerPartitionDraft } from "./ddlBuilder";

export interface TableDesignerPartitionTabProps {
  mode: "create" | "alter";
  kind: ConnectionKind;
  columns: string[];
  draft: DesignerPartitionDraft;
  onChange: (next: DesignerPartitionDraft) => void;
}

const STRATEGY_LABEL: Record<DesignerPartitionDraft["strategy"], string> = {
  hash: "HASH（哈希分区）",
  key: "KEY（按键哈希）",
  range: "RANGE（范围分区）",
  list: "LIST（列表分区）",
};

/** 表设计器「分区」页签：新建表时配置 HASH/KEY/RANGE/LIST 分区；已有表提示走 SQL 编辑器。 */
export function TableDesignerPartitionTab({
  mode,
  kind,
  columns,
  draft,
  onChange,
}: TableDesignerPartitionTabProps) {
  const strategies = partitionStrategiesFor(kind);
  const unsupported = strategies.length === 0;
  if (mode === "alter") {
    return (
      <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
        已有表的分区结构变更（ADD/DROP/REORGANIZE PARTITION 等）尚未在可视化设计器中开放，
        请在 SQL 编辑器中执行对应 `ALTER TABLE ...` 语句；新建表时可在本页签配置分区。
      </div>
    );
  }
  if (unsupported) {
    return (
      <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-xs text-amber-300">
        当前引擎（{kind}）暂不支持在表设计器中配置分区表；ClickHouse 请使用 ORDER BY / 表引擎表达分区语义，
        SQLite / SQL Server 请使用 SQL 编辑器。
      </div>
    );
  }
  const needsCount = draft.strategy === "hash" || draft.strategy === "key";
  const enabled = draft.enabled;
  return (
    <div className="space-y-3 rounded-xl border border-slate-800 bg-panel/60 p-4 text-xs">
      <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-200">
        <input
          type="checkbox"
          aria-label="启用分区表"
          checked={enabled}
          onChange={(e) => {
            const next = { ...draft, enabled: e.target.checked };
            if (e.target.checked && !next.column) next.column = columns[0] ?? "";
            onChange(next);
          }}
          className="h-3.5 w-3.5 accent-accent"
        />
        <span>启用分区表（CREATE TABLE ... PARTITION BY）</span>
      </label>
      <div className={`grid gap-3 md:grid-cols-3 ${enabled ? "" : "pointer-events-none opacity-50"}`}>
        <label className="space-y-1">
          <span className="text-2xs text-slate-400">分区策略</span>
          <select
            aria-label="分区策略"
            disabled={!enabled}
            value={draft.strategy}
            onChange={(e) =>
              onChange({ ...draft, strategy: e.target.value as DesignerPartitionDraft["strategy"] })
            }
            className="w-full rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
          >
            {strategies.map((strategy) => (
              <option key={strategy} value={strategy}>
                {STRATEGY_LABEL[strategy]}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="text-2xs text-slate-400">分区列</span>
          <select
            aria-label="分区列"
            disabled={!enabled}
            value={draft.column}
            onChange={(e) => onChange({ ...draft, column: e.target.value })}
            className="w-full rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          >
            <option value="">请选择分区列</option>
            {columns.map((col) => (
              <option key={col} value={col}>
                {col}
              </option>
            ))}
          </select>
        </label>
        {needsCount && (
          <label className="space-y-1">
            <span className="text-2xs text-slate-400">分区数量（1–64）</span>
            <input
              aria-label="分区数量"
              type="number"
              min={1}
              max={64}
              disabled={!enabled}
              value={draft.count}
              onChange={(e) => onChange({ ...draft, count: Number(e.target.value) || 1 })}
              className="w-full rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
          </label>
        )}
      </div>
      {enabled && !needsCount && (
        <label className="block space-y-1">
          <span className="text-2xs text-slate-400">
            分区定义（每行一个分区子句，如 <span className="font-mono">p0 VALUES LESS THAN (100)</span>）
          </span>
          <textarea
            aria-label="分区定义"
            rows={4}
            value={draft.definitions}
            onChange={(e) => onChange({ ...draft, definitions: e.target.value })}
            placeholder={"p0 VALUES LESS THAN (100)\np1 VALUES LESS THAN MAXVALUE"}
            className="w-full rounded-lg border border-slate-700 bg-code px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
        </label>
      )}
      {enabled && draft.strategy === "hash" && kind === "postgres" && (
        <p className="text-2xs text-slate-500">
          PostgreSQL HASH 分区将自动为每个分区派生 `CREATE TABLE ... PARTITION OF ... FOR VALUES WITH (MODULUS, REMAINDER)` 语句。
        </p>
      )}
      {enabled && draft.strategy === "key" && (
        <p className="text-2xs text-slate-500">
          MySQL / MariaDB 的 KEY 分区按引擎内部哈希函数分配；如分区列非整型请改用 HASH 或 RANGE。
        </p>
      )}
    </div>
  );
}
