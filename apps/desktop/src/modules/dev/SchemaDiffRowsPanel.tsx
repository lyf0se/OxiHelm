import { useState } from "react";
import { Loader2, Play } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import {
  buildRowCountSql,
  parseRowCount,
  rowDiffStatusLabel,
  summarizeRowCounts,
  type RowCountDiffRow,
} from "./schemaDiffRows";
import type { ConnectionSummary } from "../../types/oxihelm";

export interface SchemaDiffRowsPanelProps {
  sourceConn: ConnectionSummary;
  sourceDb: string;
  targetConn: ConnectionSummary;
  targetDb: string;
  /** 参与行数对比的表清单（源/目标共同存在的表）。 */
  tables: string[];
}

const STATUS_CLASS: Record<RowCountDiffRow["status"], string> = {
  equal: "text-emerald-300",
  different: "text-amber-300",
  onlySource: "text-sky-300",
  onlyTarget: "text-violet-300",
  error: "text-red-300",
};

/** Schema Diff「数据行差异」页签：只读执行双端 COUNT(*)，展示每表行数差值。 */
export function SchemaDiffRowsPanel({
  sourceConn,
  sourceDb,
  targetConn,
  targetDb,
  tables,
}: SchemaDiffRowsPanelProps) {
  const [rows, setRows] = useState<RowCountDiffRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [onlyDifferent, setOnlyDifferent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runCompare = async () => {
    setLoading(true);
    setError(null);
    setRows([]);
    setProgress({ done: 0, total: tables.length });
    const collected: RowCountDiffRow[] = [];
    try {
      for (let i = 0; i < tables.length; i += 1) {
        const table = tables[i];
        let sourceCount: number | null = null;
        let targetCount: number | null = null;
        let sourceError: string | undefined;
        let targetError: string | undefined;
        try {
          const res = await oxiBridge.dbExecuteQuery({
            connectionId: sourceConn.id,
            database: sourceDb || null,
            sql: buildRowCountSql(sourceConn.kind, sourceDb, table),
            confirmed: false,
            confirmPhrase: null,
          });
          sourceCount = parseRowCount(res);
        } catch (err) {
          sourceError = err instanceof Error ? err.message : String(err);
        }
        try {
          const res = await oxiBridge.dbExecuteQuery({
            connectionId: targetConn.id,
            database: targetDb || null,
            sql: buildRowCountSql(targetConn.kind, targetDb, table),
            confirmed: false,
            confirmPhrase: null,
          });
          targetCount = parseRowCount(res);
        } catch (err) {
          targetError = err instanceof Error ? err.message : String(err);
        }
        collected.push(summarizeRowCounts(table, sourceCount, targetCount, sourceError, targetError));
        setProgress({ done: i + 1, total: tables.length });
      }
      setRows(collected);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const visibleRows = onlyDifferent
    ? rows.filter((row) => row.status !== "equal")
    : rows;
  const diffCount = rows.filter((row) => row.status !== "equal").length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2 text-2xs">
        <button
          type="button"
          disabled={loading || tables.length === 0}
          onClick={() => void runCompare()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Play className="h-3.5 w-3.5 fill-current" />
          )}
          {loading ? `统计行数中 ${progress.done}/${progress.total}` : `对比行数（${tables.length} 表）`}
        </button>
        <label className="flex items-center gap-1.5 text-slate-300">
          <input
            type="checkbox"
            checked={onlyDifferent}
            onChange={(event) => setOnlyDifferent(event.target.checked)}
            className="accent-accent"
          />
          仅显示有差异
        </label>
        <span className="text-slate-500">
          只读执行 SELECT COUNT(*)（L0），不修改任何数据；一致 {rows.length - diffCount}，有差异 {diffCount}
        </span>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-2xs text-red-300">
          行数对比失败：{error}
        </div>
      )}

      {tables.length === 0 ? (
        <div className="rounded-xl border border-slate-800 p-8 text-center text-xs text-slate-500">
          源库与目标库暂无共同存在的表，无法对比数据行差异
        </div>
      ) : rows.length === 0 && !loading ? (
        <div className="rounded-xl border border-slate-800 p-8 text-center text-xs text-slate-500">
          点击「对比行数」后将分别统计源库与目标库各表行数并展示差值
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/[0.06] p-6 text-center text-xs text-emerald-300">
          所有表双端行数完全一致
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-800">
          <table className="w-full border-collapse text-left text-2xs">
            <thead className="bg-elevated/70 text-slate-300">
              <tr>
                <th className="border-b border-slate-800 px-3 py-2">表名</th>
                <th className="border-b border-slate-800 px-3 py-2 text-right">
                  源库行数（{sourceConn.name}）
                </th>
                <th className="border-b border-slate-800 px-3 py-2 text-right">
                  目标库行数（{targetConn.name}）
                </th>
                <th className="border-b border-slate-800 px-3 py-2 text-right">差值（目标-源）</th>
                <th className="border-b border-slate-800 px-3 py-2">状态</th>
              </tr>
            </thead>
            <tbody className="font-mono text-slate-200">
              {visibleRows.map((row) => (
                <tr key={row.table} className="border-b border-slate-800/70">
                  <td className="px-3 py-1.5">{row.table}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {row.sourceCount ?? "—"}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {row.targetCount ?? "—"}
                  </td>
                  <td
                    className={`px-3 py-1.5 text-right tabular-nums ${
                      row.delta === null
                        ? "text-slate-500"
                        : row.delta === 0
                          ? "text-emerald-300"
                          : "text-amber-300"
                    }`}
                  >
                    {row.delta === null ? "—" : row.delta > 0 ? `+${row.delta}` : row.delta}
                  </td>
                  <td className={`px-3 py-1.5 font-sans ${STATUS_CLASS[row.status]}`}>
                    {rowDiffStatusLabel(row.status)}
                    {row.error ? `（${row.error}）` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
