import { useMemo, useState } from "react";
import { Code2, Copy } from "lucide-react";
import { diffSqlLines, summarizeSqlDiff } from "./sqlLineDiff";

/**
 * 表结构 DDL 保存前差异预览面板（仅表结构 DDL；视图/函数/存储过程等对象源码 diff 不在本面板范围）：
 * - 新建表（`mode === "create"`）或缺少原始 DDL 时以原文方式展示生成语句；
 * - 修改表且存在原始 DDL 时默认展示「原始 DDL → 生成 DDL」行级差异（新增绿色、删除红色），可切换原文/复制完整 DDL。
 */
export interface SqlDiffPanelProps {
  mode: "create" | "alter";
  /** 表结构原始 DDL（来自驱动元数据；缺失时退化为纯原文预览）。 */
  originalDdl?: string | null;
  /** 当前表单生成的待执行 DDL 文本（多条语句以空行分隔）。 */
  previewSql: string;
  statementCount: number;
  onCopyText: (text: string, label: string) => Promise<void>;
}

export function SqlDiffPanel({
  mode,
  originalDdl,
  previewSql,
  statementCount,
  onCopyText,
}: SqlDiffPanelProps) {
  const [viewMode, setViewMode] = useState<"diff" | "raw">("diff");
  const hasOriginal = mode === "alter" && Boolean(originalDdl?.trim());
  const diffLines = useMemo(
    () => (hasOriginal && previewSql ? diffSqlLines(originalDdl ?? "", previewSql) : []),
    [hasOriginal, originalDdl, previewSql],
  );
  const diffSummary = useMemo(() => summarizeSqlDiff(diffLines), [diffLines]);
  const showDiff = hasOriginal && Boolean(previewSql) && viewMode === "diff";

  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-slate-800 bg-code" data-sql-diff-panel>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-1.5 text-2xs text-slate-400">
        <span className="inline-flex items-center gap-1.5 font-semibold text-slate-300">
          <Code2 className="h-3.5 w-3.5 text-accent" />
          <span title="仅对比表结构 DDL 的原始与生成差异；视图/函数/存储过程等对象源码 diff 不在本面板范围">
            {hasOriginal ? "保存前 DDL 变更对比（表结构）" : "实时 DDL 预览"}（{statementCount} 条语句）
          </span>
          {hasOriginal && previewSql && (
            <span className="font-mono font-normal text-slate-500">
              +{diffSummary.added} / -{diffSummary.removed} 行
            </span>
          )}
        </span>
        <div className="flex items-center gap-1.5">
          {hasOriginal && previewSql && (
            <div
              role="tablist"
              aria-label="DDL 预览模式"
              className="inline-flex overflow-hidden rounded border border-slate-700"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "diff"}
                onClick={() => setViewMode("diff")}
                className={`px-2 py-0.5 ${
                  viewMode === "diff"
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                }`}
              >
                差异
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "raw"}
                onClick={() => setViewMode("raw")}
                className={`px-2 py-0.5 ${
                  viewMode === "raw"
                    ? "bg-accent-soft text-accent"
                    : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                }`}
              >
                原文
              </button>
            </div>
          )}
          {previewSql && (
            <button
              type="button"
              onClick={() => void onCopyText(previewSql, "变更 DDL")}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
            >
              <Copy className="h-3 w-3" />
              <span>复制 DDL</span>
            </button>
          )}
        </div>
      </div>
      {!previewSql ? (
        <pre className="max-h-40 overflow-auto p-3 font-mono text-2xs leading-relaxed text-slate-200">
          {mode === "create"
            ? "-- 填写表名与至少一个字段后自动生成 CREATE TABLE 语句"
            : "-- 当前未检测到结构变更"}
        </pre>
      ) : showDiff ? (
        <div
          role="table"
          aria-label="DDL 差异"
          className="max-h-40 overflow-auto py-1 font-mono text-2xs leading-relaxed"
        >
          {diffLines.map((line, idx) => (
            <div
              key={`${line.kind}-${line.oldLine ?? "x"}-${line.newLine ?? "y"}-${idx}`}
              data-diff-kind={line.kind}
              className={`flex gap-2 px-3 ${
                line.kind === "added"
                  ? "bg-emerald-500/10 text-emerald-300"
                  : line.kind === "removed"
                    ? "bg-red-500/10 text-red-300"
                    : "text-slate-400"
              }`}
            >
              <span className="w-3 shrink-0 select-none opacity-70" aria-hidden="true">
                {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
              </span>
              <span className="w-8 shrink-0 select-none text-right text-slate-600" aria-hidden="true">
                {line.newLine ?? line.oldLine ?? ""}
              </span>
              <span className="whitespace-pre-wrap break-all">{line.text || " "}</span>
            </div>
          ))}
        </div>
      ) : (
        <pre className="max-h-40 overflow-auto p-3 font-mono text-2xs leading-relaxed text-slate-200">
          {previewSql}
        </pre>
      )}
    </div>
  );
}
