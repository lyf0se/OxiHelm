import { useMemo, useState } from "react";
import { ArrowRight, GitCompare, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import {
  commonColumns,
  compareResultSets,
  formatCompareValue,
} from "./resultCompare";
import type { CompareRow, CompareRowStatus, ResultSetInput } from "./resultCompare";

export interface CompareEntry {
  id: string;
  sql?: string;
  summary?: string;
  result: ResultSetInput & { message?: string; elapsedMs?: number };
}

export interface ResultCompareLauncherProps {
  entries: CompareEntry[];
  /** 内联模式：直接输出触发按钮与弹窗，供多结果集标签栏右侧复用，避免多占一行横条。 */
  inline?: boolean;
}

const STATUS_META: Record<CompareRowStatus, { label: string; className: string }> = {
  same: { label: "相同", className: "border-slate-700 bg-panel text-slate-400" },
  changed: { label: "变更", className: "border-amber-500/40 bg-amber-500/10 text-amber-300" },
  added: { label: "新增", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" },
  removed: { label: "删除", className: "border-red-500/40 bg-red-500/10 text-red-300" },
};

function entryLabel(entry: CompareEntry, index: number): string {
  const rows = entry.result.rows.length;
  const detail = entry.summary || entry.result.message || "";
  return `结果 ${index + 1} · ${rows} 行${detail ? ` · ${detail.slice(0, 36)}` : ""}`;
}

/**
 * 多结果集对比入口与对比弹窗：当结果区存在 ≥2 个结果集（split 多语句 / 原生多结果 / 事务内结果）时，
 * 可选择任意两个结果集按行序或公共键列对齐，展示逐单元格差异与汇总统计。
 */
export function ResultCompareLauncher({ entries, inline = false }: ResultCompareLauncherProps) {
  const [open, setOpen] = useState(false);
  const [leftId, setLeftId] = useState(entries[0]?.id ?? "");
  const [rightId, setRightId] = useState(entries[1]?.id ?? "");
  const [keyColumn, setKeyColumn] = useState("");
  const [onlyDiff, setOnlyDiff] = useState(false);

  const leftEntry = entries.find((e) => e.id === leftId) ?? entries[0] ?? null;
  const rightEntry = entries.find((e) => e.id === rightId) ?? entries[1] ?? null;
  const sharedColumns = useMemo(
    () =>
      leftEntry && rightEntry
        ? commonColumns(leftEntry.result, rightEntry.result)
        : [],
    [leftEntry, rightEntry],
  );
  const effectiveKey = sharedColumns.includes(keyColumn) ? keyColumn : null;
  const diff = useMemo(() => {
    if (!open || !leftEntry || !rightEntry) return null;
    return compareResultSets(leftEntry.result, rightEntry.result, {
      keyColumn: effectiveKey,
      onlyDiff,
      maxRows: 2000,
    });
  }, [open, leftEntry, rightEntry, effectiveKey, onlyDiff]);

  if (entries.length < 2) return null;

  const displayRows: CompareRow[] = diff?.rows ?? [];

  const openModal = () => {
    setLeftId(entries[0]?.id ?? "");
    setRightId(entries[1]?.id ?? "");
    setKeyColumn("");
    setOnlyDiff(false);
    setOpen(true);
  };

  const renderCell = (row: CompareRow, column: string) => {
    const cell = row.cells.find((c) => c.column === column);
    if (!cell) return <span className="text-slate-600">-</span>;
    if (!cell.changed) {
      return (
        <span className="block max-w-72 truncate font-mono text-2xs text-slate-300" title={formatCompareValue(cell.right)}>
          {formatCompareValue(cell.right)}
        </span>
      );
    }
    if (row.status === "added") {
      return (
        <span className="block max-w-72 truncate font-mono text-2xs text-emerald-300" title={formatCompareValue(cell.right)}>
          {formatCompareValue(cell.right)}
        </span>
      );
    }
    if (row.status === "removed") {
      return (
        <span className="block max-w-72 truncate font-mono text-2xs text-red-300 line-through" title={formatCompareValue(cell.left)}>
          {formatCompareValue(cell.left)}
        </span>
      );
    }
    return (
      <span className="flex max-w-80 items-center gap-1 font-mono text-2xs">
        <span className="truncate text-red-300 line-through" title={formatCompareValue(cell.left)}>
          {formatCompareValue(cell.left)}
        </span>
        <ArrowRight className="h-3 w-3 shrink-0 text-slate-500" />
        <span className="truncate text-emerald-300" title={formatCompareValue(cell.right)}>
          {formatCompareValue(cell.right)}
        </span>
      </span>
    );
  };

  const triggerButton = (
    <button
      type="button"
      onClick={openModal}
      title="对比任意两个结果集的差异"
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 hover:border-accent/50 hover:text-accent"
    >
      <GitCompare className="h-3 w-3" />
      <span>对比结果集</span>
    </button>
  );

  return (
    <>
      {inline ? (
        triggerButton
      ) : (
        <div className="flex shrink-0 items-center justify-end border-b border-slate-800 bg-surface/40 px-3 py-1">
          {triggerButton}
        </div>
      )}

      {open && diff && leftEntry && rightEntry && (
        <ModalBackdrop
          onClose={() => setOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        >
          <div
            role="dialog"
            aria-label="多结果集对比"
            className="flex max-h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <GitCompare className="h-4 w-4 text-accent" />
                <h3 className="text-sm font-semibold text-slate-100">多结果集对比</h3>
                <span className="rounded bg-elevated px-2 py-0.5 text-2xs text-slate-400">
                  {entries.length} 个结果集可选
                </span>
              </div>
              <button
                type="button"
                title="关闭"
                onClick={() => setOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-elevated/30 px-5 py-2.5 text-2xs">
              <label className="flex items-center gap-1.5 text-slate-400">
                <span>左侧</span>
                <select
                  aria-label="左侧结果集"
                  value={leftEntry.id}
                  onChange={(e) => setLeftId(e.target.value)}
                  className="max-w-60 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-100 outline-none focus:border-accent"
                >
                  {entries.map((entry, idx) => (
                    <option key={entry.id} value={entry.id}>
                      {entryLabel(entry, idx)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5 text-slate-400">
                <span>右侧</span>
                <select
                  aria-label="右侧结果集"
                  value={rightEntry.id}
                  onChange={(e) => setRightId(e.target.value)}
                  className="max-w-60 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-100 outline-none focus:border-accent"
                >
                  {entries.map((entry, idx) => (
                    <option key={entry.id} value={entry.id}>
                      {entryLabel(entry, idx)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5 text-slate-400">
                <span>对齐方式</span>
                <select
                  aria-label="对齐方式"
                  value={effectiveKey ?? ""}
                  onChange={(e) => setKeyColumn(e.target.value)}
                  className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-100 outline-none focus:border-accent"
                >
                  <option value="">按行序对齐（第 N 行 ↔ 第 N 行）</option>
                  {sharedColumns.map((col) => (
                    <option key={col} value={col}>
                      按列对齐：{col}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ml-auto inline-flex items-center gap-1.5 text-slate-300">
                <input
                  type="checkbox"
                  checked={onlyDiff}
                  onChange={(e) => setOnlyDiff(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                />
                <span>仅显示差异行</span>
              </label>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2 px-5 py-2 text-2xs">
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-emerald-300 tabular-nums">
                相同行 {diff.summary.sameRows}
              </span>
              <span className="rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-amber-300 tabular-nums">
                变更行 {diff.summary.changedRows}（{diff.summary.changedCells} 单元格）
              </span>
              <span className="rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-sky-300 tabular-nums">
                右侧新增行 {diff.summary.addedRows}
              </span>
              <span className="rounded-full border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-red-300 tabular-nums">
                左侧删除行 {diff.summary.removedRows}
              </span>
              {diff.summary.addedColumns.length > 0 && (
                <span className="text-slate-400">
                  右侧新增列：{diff.summary.addedColumns.join("、")}
                </span>
              )}
              {diff.summary.removedColumns.length > 0 && (
                <span className="text-slate-400">
                  左侧独有列：{diff.summary.removedColumns.join("、")}
                </span>
              )}
              {diff.truncated && (
                <span className="text-amber-400 tabular-nums">
                  仅展示前 {diff.rows.length} 行（共 {diff.totalRows} 行，汇总统计基于全部行）
                </span>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-auto px-5 pb-4">
              {displayRows.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 py-10 text-center text-xs text-slate-500">
                  {onlyDiff ? "两个结果集没有差异行" : "没有可对比的数据行"}
                </div>
              ) : (
                <div className="overflow-auto rounded-xl border border-slate-800">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-elevated/95 text-2xs text-slate-300">
                      <tr>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">状态</th>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">行标识</th>
                        {diff.columns.map((col) => (
                          <th key={col} className="border-b border-r border-slate-800 px-2.5 py-2 font-mono">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {displayRows.map((row, idx) => {
                        const meta = STATUS_META[row.status];
                        return (
                          <tr
                            key={`${row.key}-${idx}`}
                            className={
                              row.status === "same"
                                ? "border-b border-slate-800/60"
                                : row.status === "added"
                                  ? "border-b border-slate-800/60 bg-emerald-500/5"
                                  : row.status === "removed"
                                    ? "border-b border-slate-800/60 bg-red-500/5"
                                    : "border-b border-slate-800/60 bg-amber-500/5"
                            }
                          >
                            <td className="border-r border-slate-800/60 px-2.5 py-1.5">
                              <span className={`inline-block rounded border px-1.5 py-0.5 text-2xs font-medium ${meta.className}`}>
                                {meta.label}
                              </span>
                            </td>
                            <td className="max-w-48 truncate border-r border-slate-800/60 px-2.5 py-1.5 font-mono text-2xs text-slate-400" title={row.key}>
                              {row.key}
                            </td>
                            {diff.columns.map((col) => (
                              <td key={col} className="border-r border-slate-800/60 px-2.5 py-1.5">
                                {renderCell(row, col)}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end border-t border-slate-800 px-5 py-3">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs text-slate-300 hover:bg-elevated"
              >
                关闭
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </>
  );
}
