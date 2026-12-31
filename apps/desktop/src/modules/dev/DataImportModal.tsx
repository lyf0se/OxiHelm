import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  FolderOpen,
  RefreshCw,
  Sparkles,
  Square,
  Upload,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type {
  ConnectionSummary,
  DbColumnMapping,
  DbColumnMeta,
  DbDataFileFormat,
  DbDataImportConflictMode,
  DbDataPreviewResult,
  DbImportDataResult,
  DbSqlIoProgress,
  DbTableStructure,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";
export interface DataImportModalProps {
  connection: ConnectionSummary;
  database: string;
  tableName: string;
  initialStructure?: DbTableStructure | null;
  onClose: () => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
  onSuccess: (message: string) => void;
}

type WizardStep = 1 | 2 | 3;

function normalizeColKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
}

/** 自动为源列匹配最合适的目标表列（先精确忽略大小写，再归一化去下划线匹配）。 */
export function buildAutoColumnMappings(
  sourceColumns: string[],
  targetColumns: DbColumnMeta[],
): DbColumnMapping[] {
  const usedTargets = new Set<string>();
  const exactMap = new Map<string, string>();
  const normMap = new Map<string, string>();

  for (const tc of targetColumns) {
    exactMap.set(tc.name.toLowerCase(), tc.name);
    const nk = normalizeColKey(tc.name);
    if (nk && !normMap.has(nk)) {
      normMap.set(nk, tc.name);
    }
  }

  return sourceColumns.map((src) => {
    const exact = exactMap.get(src.trim().toLowerCase());
    let matched = "";
    if (exact && !usedTargets.has(exact)) {
      matched = exact;
    } else {
      const norm = normMap.get(normalizeColKey(src));
      if (norm && !usedTargets.has(norm)) {
        matched = norm;
      }
    }
    if (matched) usedTargets.add(matched);
    return {
      sourceColumn: src,
      targetColumn: matched,
      emptyAsNull: true,
    };
  });
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPreviewCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return JSON.stringify(val);
}

/**
 * CSV / JSON / NDJSON 三步向导式数据导入弹窗（M2.3）：
 * 1. 选择本地文件并自动预览前 20 行与推断列类型；
 * 2. 配置源列到目标表列的映射（支持跳过列、空串转 NULL）及批次/冲突/容错策略；
 * 3. 经服务端 L1/L2 风控复核后分批事务写入，展示实时进度条、支持中途取消与失败行明细报告。
 */
export function DataImportModal({
  connection,
  database,
  tableName,
  initialStructure,
  onClose,
  onRequestRisk,
  onSuccess,
}: DataImportModalProps) {
  const [step, setStep] = useState<WizardStep>(1);
  const [structure, setStructure] = useState<DbTableStructure | null>(initialStructure ?? null);
  const [loadingStructure, setLoadingStructure] = useState(!initialStructure);

  // Step 1: 文件与解析选项
  const [filePath, setFilePath] = useState("");
  const [formatOverride, setFormatOverride] = useState<"auto" | DbDataFileFormat>("auto");
  const [delimiterOverride, setDelimiterOverride] = useState<string>("auto");
  const [hasHeader, setHasHeader] = useState(true);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<DbDataPreviewResult | null>(null);

  // Step 2: 列映射与策略
  const [mappings, setMappings] = useState<DbColumnMapping[]>([]);
  const [batchSize, setBatchSize] = useState<number>(200);
  const [conflictMode, setConflictMode] = useState<DbDataImportConflictMode>("abort");
  const [continueOnError, setContinueOnError] = useState(false);

  // Step 3: 导入运行态与结果
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<DbSqlIoProgress | null>(null);
  const [result, setResult] = useState<DbImportDataResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      const tid = activeTaskIdRef.current;
      if (tid) {
        void oxiBridge.dbCancelSqlIo(tid).catch(() => {});
      }
    };
  }, []);

  // 若父级尚未缓存该表结构，则自动加载目标表列元数据
  useEffect(() => {
    if (initialStructure && initialStructure.columns.length > 0) {
      setStructure(initialStructure);
      setLoadingStructure(false);
      return;
    }
    let cancelled = false;
    setLoadingStructure(true);
    void oxiBridge
      .dbTableStructure(connection.id, database || null, tableName)
      .then((st) => {
        if (!cancelled) setStructure(st);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoadingStructure(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connection.id, database, tableName, initialStructure]);

  const targetColumns = useMemo(() => structure?.columns ?? [], [structure]);
  const targetColMap = useMemo(
    () => new Map(targetColumns.map((c) => [c.name, c])),
    [targetColumns],
  );
  const activeMappings = useMemo(
    () => mappings.filter((m) => m.targetColumn.trim().length > 0),
    [mappings],
  );

  const runPreview = useCallback(
    async (
      pathToRead: string,
      fmt: "auto" | DbDataFileFormat,
      delim: string,
      headerFlag: boolean,
    ) => {
      const trimmed = pathToRead.trim();
      if (!trimmed) {
        setError("请先选择或填写待导入的 CSV / JSON 文件路径");
        return;
      }
      setError(null);
      setResult(null);
      setPreviewing(true);
      try {
        const res = await oxiBridge.dbPreviewDataFile({
          filePath: trimmed,
          format: fmt === "auto" ? null : fmt,
          delimiter: delim === "auto" ? null : delim,
          hasHeader: headerFlag,
          maxRows: 20,
        });
        setPreview(res);
        setMappings(
          buildAutoColumnMappings(
            res.columns.map((c) => c.name),
            targetColumns,
          ),
        );
      } catch (e) {
        setPreview(null);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setPreviewing(false);
      }
    },
    [targetColumns],
  );

  // 目标表结构晚于文件预览到达时，自动补全一次映射
  useEffect(() => {
    if (!preview || targetColumns.length === 0) return;
    setMappings((prev) => {
      if (prev.length > 0 && prev.some((m) => m.targetColumn)) return prev;
      return buildAutoColumnMappings(
        preview.columns.map((c) => c.name),
        targetColumns,
      );
    });
  }, [preview, targetColumns]);

  const handleBrowse = async () => {
    setError(null);
    try {
      const picked = await oxiBridge.pickOpenFile({
        title: "选择 CSV / JSON / NDJSON 数据文件",
        filterName: "数据文件 (*.csv;*.tsv;*.json;*.jsonl;*.ndjson)",
        filterSpec: "*.csv;*.tsv;*.xlsx;*.xls;*.json;*.jsonl;*.ndjson",
      });
      if (picked) {
        setFilePath(picked);
        await runPreview(picked, formatOverride, delimiterOverride, hasHeader);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAutoMatch = () => {
    if (!preview) return;
    setMappings(
      buildAutoColumnMappings(
        preview.columns.map((c) => c.name),
        targetColumns,
      ),
    );
  };

  const handleClearMappings = () => {
    setMappings((prev) => prev.map((m) => ({ ...m, targetColumn: "" })));
  };

  const handleCancelRunning = () => {
    const tid = activeTaskIdRef.current;
    if (tid) {
      void oxiBridge.dbCancelSqlIo(tid);
    }
  };

  const handleStartImport = async () => {
    if (!preview || activeMappings.length === 0) {
      setError("请至少映射一列源字段到目标表字段");
      return;
    }
    setError(null);
    setResult(null);

    const req: RiskAssessInput = {
      domain: "sql",
      command: `INSERT INTO ${tableName} /* IMPORT DATA FILE ${filePath.trim()} */`,
      env: connection.env,
      targetName: connection.name,
    };

    const executeImport = async (confirmed: boolean, confirmPhrase?: string) => {
      const taskId = `data-imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeTaskIdRef.current = taskId;
      setRunning(true);
      setProgress(null);
      setError(null);
      setResult(null);
      try {
        const res = await oxiBridge.dbImportDataFile(
          {
            connectionId: connection.id,
            database: database || null,
            table: tableName,
            filePath: filePath.trim(),
            format: formatOverride === "auto" ? preview.format : formatOverride,
            delimiter: delimiterOverride === "auto" ? preview.delimiter : delimiterOverride,
            hasHeader,
            mappings: activeMappings,
            batchSize,
            conflictMode,
            continueOnError,
            confirmed,
            confirmPhrase: confirmPhrase ?? null,
          },
          taskId,
          (p) => setProgress(p),
        );
        activeTaskIdRef.current = null;
        setResult(res);
        onSuccess(res.message);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        activeTaskIdRef.current = null;
        setRunning(false);
      }
    };

    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        onRequestRisk(req, assessment, (phrase) => executeImport(true, phrase));
        return;
      }
      await executeImport(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <ModalBackdrop
      onClose={() => !running && onClose()}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="向导式数据导入"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <FileSpreadsheet className="h-4 w-4" />
            </span>
            <div>
              <h3 className="text-sm font-bold text-slate-100">
                CSV / JSON 向导式数据导入
              </h3>
              <p className="font-mono text-2xs text-slate-400">
                {connection.name} · {database || "main"}.{tableName}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={running}
            aria-label="关闭向导弹窗"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 步骤指示条 */}
        <div className="flex shrink-0 items-center gap-2 border-b border-slate-800 bg-panel/60 px-5 py-2.5 text-xs">
          {[
            { num: 1 as WizardStep, label: "1. 选择文件与解析" },
            { num: 2 as WizardStep, label: "2. 列映射与策略" },
            { num: 3 as WizardStep, label: "3. 确认并导入" },
          ].map((item, idx) => {
            const active = step === item.num;
            const done = step > item.num || (item.num === 3 && Boolean(result));
            return (
              <div key={item.num} className="flex items-center gap-2">
                {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-slate-600" />}
                <button
                  type="button"
                  disabled={running || (item.num > 1 && !preview)}
                  onClick={() => setStep(item.num)}
                  className={`rounded-lg px-2.5 py-1 font-medium transition ${
                    active
                      ? "bg-accent text-accent-fg"
                      : done
                        ? "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                        : "text-slate-400 hover:bg-elevated disabled:opacity-40"
                  }`}
                >
                  {item.label}
                </button>
              </div>
            );
          })}
          {loadingStructure && (
            <span className="ml-auto inline-flex items-center gap-1 text-2xs text-slate-400">
              <RefreshCw className="h-3 w-3 animate-spin" />
              读取目标表结构中...
            </span>
          )}
        </div>

        {/* 主体内容区 */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {step === 1 && (
            <>
              <div>
                <label
                  htmlFor="data-import-file-path"
                  className="mb-1.5 block font-medium text-slate-300"
                >
                  本地数据文件路径（支持 `.csv` / `.tsv` / `.json` / `.jsonl` / `.ndjson`）
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="data-import-file-path"
                    type="text"
                    disabled={previewing}
                    value={filePath}
                    onChange={(e) => setFilePath(e.target.value)}
                    placeholder="选择或粘贴本地 CSV / JSON 文件路径"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={previewing}
                    onClick={() => void handleBrowse()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-accent" />
                    <span>浏览...</span>
                  </button>
                  <button
                    type="button"
                    disabled={previewing || !filePath.trim()}
                    onClick={() =>
                      void runPreview(filePath, formatOverride, delimiterOverride, hasHeader)
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${previewing ? "animate-spin" : ""}`} />
                    <span>解析预览</span>
                  </button>
                </div>
              </div>

              {/* 解析选项 */}
              <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-800 bg-panel/70 p-3">
                <label className="inline-flex items-center gap-1.5 text-slate-300">
                  <span>格式：</span>
                  <select
                    aria-label="文件格式"
                    value={formatOverride}
                    onChange={(e) => {
                      const next = e.target.value as "auto" | DbDataFileFormat;
                      setFormatOverride(next);
                      if (filePath.trim()) {
                        void runPreview(filePath, next, delimiterOverride, hasHeader);
                      }
                    }}
                    className="rounded-md border border-slate-700 bg-surface px-2 py-1 text-xs text-slate-100 outline-none focus:border-accent"
                  >
                    <option value="auto">自动识别</option>
                    <option value="csv">CSV / TSV</option>
                    <option value="xlsx">Excel (.xlsx)</option>
                    <option value="json">JSON 数组</option>
                    <option value="ndjson">NDJSON / JSONL</option>
                  </select>
                </label>

                {(formatOverride === "auto" ||
                  formatOverride === "csv" ||
                  preview?.format === "csv") && (
                  <>
                    <label className="inline-flex items-center gap-1.5 text-slate-300">
                      <span>分隔符：</span>
                      <select
                        aria-label="CSV 分隔符"
                        value={delimiterOverride}
                        onChange={(e) => {
                          const next = e.target.value;
                          setDelimiterOverride(next);
                          if (filePath.trim()) {
                            void runPreview(filePath, formatOverride, next, hasHeader);
                          }
                        }}
                        className="rounded-md border border-slate-700 bg-surface px-2 py-1 text-xs text-slate-100 outline-none focus:border-accent"
                      >
                        <option value="auto">自动探测</option>
                        <option value=",">逗号 (,)</option>
                        <option value="\t">制表符 (\t)</option>
                        <option value=";">分号 (;)</option>
                        <option value="|">竖线 (|)</option>
                      </select>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-200">
                      <input
                        type="checkbox"
                        checked={hasHeader}
                        onChange={(e) => {
                          const next = e.target.checked;
                          setHasHeader(next);
                          if (filePath.trim()) {
                            void runPreview(filePath, formatOverride, delimiterOverride, next);
                          }
                        }}
                        className="accent-accent"
                      />
                      <span>首行为列名表头</span>
                    </label>
                  </>
                )}
              </div>

              {/* 预览结果表格 */}
              {preview && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-slate-400">
                    <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
                      格式: {preview.format.toUpperCase()}
                    </span>
                    <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
                      编码: {preview.encoding}
                    </span>
                    <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
                      大小: {formatByteSize(preview.fileSizeBytes)}
                    </span>
                    <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-200">
                      列数: {preview.columns.length}
                    </span>
                    {typeof preview.estimatedTotalRows === "number" && (
                      <span className="rounded bg-accent-soft px-2 py-0.5 font-mono font-semibold text-accent">
                        预计总行数: {preview.estimatedTotalRows.toLocaleString()}
                      </span>
                    )}
                  </div>

                  <div className="max-h-64 overflow-auto rounded-xl border border-slate-800 bg-panel">
                    <table className="w-full border-collapse text-left font-mono text-2xs">
                      <thead className="sticky top-0 bg-elevated text-slate-300">
                        <tr>
                          <th className="border-b border-slate-800 px-2.5 py-1.5 text-slate-500">
                            #
                          </th>
                          {preview.columns.map((col) => (
                            <th
                              key={col.name}
                              className="border-b border-slate-800 px-2.5 py-1.5 whitespace-nowrap"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-slate-100">{col.name}</span>
                                <span className="rounded bg-surface px-1 py-0.2 text-[10px] font-normal text-accent">
                                  {col.inferredType}
                                </span>
                              </div>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {preview.rows.slice(0, 10).map((row, rIdx) => (
                          <tr key={rIdx} className="hover:bg-elevated/40">
                            <td className="px-2.5 py-1 text-slate-500">{rIdx + 1}</td>
                            {preview.columns.map((col, cIdx) => {
                              const raw = row[cIdx];
                              const text = formatPreviewCell(raw);
                              return (
                                <td
                                  key={col.name}
                                  className={`max-w-[200px] truncate px-2.5 py-1 ${
                                    raw === null || raw === undefined
                                      ? "italic text-slate-500"
                                      : "text-slate-200"
                                  }`}
                                  title={text}
                                >
                                  {text}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                        {preview.rows.length === 0 && (
                          <tr>
                            <td
                              colSpan={preview.columns.length + 1}
                              className="px-3 py-6 text-center text-slate-500"
                            >
                              文件中未解析到数据行
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}

          {step === 2 && preview && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-slate-300">
                  已映射{" "}
                  <strong className="font-mono text-accent">{activeMappings.length}</strong> /{" "}
                  {mappings.length} 列到目标表 <code className="text-slate-100">{tableName}</code>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleAutoMatch}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs font-medium text-slate-200 hover:bg-elevated"
                  >
                    <Sparkles className="h-3 w-3 text-accent" />
                    <span>智能同名匹配</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearMappings}
                    className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs text-slate-400 hover:bg-elevated hover:text-slate-200"
                  >
                    全部跳过
                  </button>
                </div>
              </div>

              <div className="max-h-64 overflow-auto rounded-xl border border-slate-800 bg-panel">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 bg-elevated text-2xs text-slate-400">
                    <tr>
                      <th className="border-b border-slate-800 px-3 py-2">源文件列（推断类型）</th>
                      <th className="border-b border-slate-800 px-2 py-2 text-center w-8" />
                      <th className="border-b border-slate-800 px-3 py-2">目标表列</th>
                      <th className="border-b border-slate-800 px-3 py-2">空串转 NULL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {mappings.map((m, idx) => {
                      const srcMeta = preview.columns[idx];
                      const tgtMeta = m.targetColumn ? targetColMap.get(m.targetColumn) : undefined;
                      return (
                        <tr key={m.sourceColumn} className="hover:bg-elevated/35">
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5 font-mono">
                              <span className="font-semibold text-slate-100">{m.sourceColumn}</span>
                              {srcMeta && (
                                <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-accent">
                                  {srcMeta.inferredType}
                                </span>
                              )}
                            </div>
                            {srcMeta && srcMeta.sampleValues.length > 0 && (
                              <div className="mt-0.5 truncate max-w-[260px] font-mono text-[10px] text-slate-500">
                                样例: {srcMeta.sampleValues.join(" | ")}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-2 text-center text-slate-500">
                            <ArrowRight className="inline h-3.5 w-3.5" />
                          </td>
                          <td className="px-3 py-2">
                            <select
                              aria-label={`源列 ${m.sourceColumn} 目标列`}
                              value={m.targetColumn}
                              onChange={(e) => {
                                const val = e.target.value;
                                setMappings((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, targetColumn: val } : item,
                                  ),
                                );
                              }}
                              className="w-full max-w-[260px] rounded-md border border-slate-700 bg-surface px-2 py-1 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                            >
                              <option value="">-- 跳过此列 --</option>
                              {targetColumns.map((tc) => (
                                <option key={tc.name} value={tc.name}>
                                  {tc.name} ({tc.dataType}
                                  {tc.isPrimaryKey ? ", PK" : ""}
                                  {!tc.nullable ? ", NOT NULL" : ""})
                                </option>
                              ))}
                            </select>
                            {tgtMeta && !tgtMeta.nullable && !tgtMeta.defaultValue && (
                              <div className="mt-0.5 text-[10px] text-amber-400">
                                目标列不允许 NULL 且无默认值
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-slate-300">
                              <input
                                type="checkbox"
                                disabled={!m.targetColumn}
                                checked={m.emptyAsNull}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setMappings((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, emptyAsNull: checked } : item,
                                    ),
                                  );
                                }}
                                className="accent-accent"
                              />
                              <span>空值写 NULL</span>
                            </label>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* 导入策略 */}
              <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-800 bg-panel/70 p-3.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-slate-300">
                  <span className="font-medium">主键 / 唯一键冲突策略</span>
                  <select
                    aria-label="冲突处理策略"
                    value={conflictMode}
                    onChange={(e) =>
                      setConflictMode(e.target.value as DbDataImportConflictMode)
                    }
                    className="rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
                  >
                    <option value="abort">遇冲突报错（标准 INSERT）</option>
                    <option value="skip">忽略冲突行（INSERT IGNORE / ON CONFLICT DO NOTHING）</option>
                    <option value="replace">冲突覆盖（REPLACE INTO / ON CONFLICT DO UPDATE）</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-slate-300">
                  <span className="font-medium">单事务批次行数（默认 200）</span>
                  <select
                    aria-label="单事务批次行数"
                    value={batchSize}
                    onChange={(e) => setBatchSize(Number(e.target.value))}
                    className="rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                  >
                    <option value={50}>50 行 / 批</option>
                    <option value={100}>100 行 / 批</option>
                    <option value={200}>200 行 / 批（推荐）</option>
                    <option value={500}>500 行 / 批</option>
                  </select>
                </label>

                <label className="col-span-full inline-flex cursor-pointer items-center gap-2 text-slate-200">
                  <input
                    type="checkbox"
                    checked={continueOnError}
                    onChange={(e) => setContinueOnError(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>
                    遇错继续：当某批次写入报错时自动降级为逐行写入，跳过坏行并汇总前 50 条失败行报告
                  </span>
                </label>
              </div>
            </>
          )}

          {step === 3 && preview && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-800 bg-panel/70 p-4 sm:grid-cols-4">
                <div>
                  <div className="text-2xs text-slate-500">目标表</div>
                  <div className="mt-0.5 truncate font-mono font-semibold text-slate-100">
                    {tableName}
                  </div>
                </div>
                <div>
                  <div className="text-2xs text-slate-500">源文件格式 / 预计行数</div>
                  <div className="mt-0.5 font-mono font-semibold text-slate-100">
                    {preview.format.toUpperCase()} ·{" "}
                    {preview.estimatedTotalRows?.toLocaleString() ?? "流式未知"}
                  </div>
                </div>
                <div>
                  <div className="text-2xs text-slate-500">已映射列 / 批次大小</div>
                  <div className="mt-0.5 font-mono font-semibold text-slate-100">
                    {activeMappings.length} 列 · {batchSize} 行/批
                  </div>
                </div>
                <div>
                  <div className="text-2xs text-slate-500">冲突与容错策略</div>
                  <div className="mt-0.5 font-semibold text-slate-100">
                    {conflictMode === "abort"
                      ? "遇冲突报错"
                      : conflictMode === "skip"
                        ? "忽略冲突"
                        : "冲突覆盖"}
                    {continueOnError ? " + 遇错跳过" : ""}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-2xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  数据导入属于写入变更操作，点击「开始导入」后将自动经由 OxiHelm 服务端风控复核（生产环境强制 L2 口令确认）并记入审计日志。
                </span>
              </div>

              {running && (
                <div className="space-y-2 rounded-xl border border-accent-border bg-accent-soft/35 p-3.5">
                  <div className="flex items-center justify-between text-2xs text-slate-200">
                    <span className="inline-flex items-center gap-1.5">
                      <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
                      <span>{progress?.message ?? "正在分批事务写入中..."}</span>
                    </span>
                    <span className="font-mono font-semibold text-accent">{percent}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-elevated">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-200"
                      style={{ width: `${Math.max(4, percent)}%` }}
                    />
                  </div>
                </div>
              )}

              {result && (
                <div className="space-y-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4">
                  <div className="flex items-center gap-2 font-semibold text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>{result.message}</span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 font-mono text-2xs">
                    <div className="rounded-lg bg-surface/80 p-2">
                      <div className="text-slate-500">成功导入</div>
                      <div className="text-sm font-bold text-emerald-300">
                        {result.importedRows}
                      </div>
                    </div>
                    <div className="rounded-lg bg-surface/80 p-2">
                      <div className="text-slate-500">忽略冲突</div>
                      <div className="text-sm font-bold text-amber-300">{result.skippedRows}</div>
                    </div>
                    <div className="rounded-lg bg-surface/80 p-2">
                      <div className="text-slate-500">失败行</div>
                      <div className="text-sm font-bold text-red-400">{result.failedRows}</div>
                    </div>
                    <div className="rounded-lg bg-surface/80 p-2">
                      <div className="text-slate-500">事务批次 / 耗时</div>
                      <div className="text-sm font-bold text-slate-200">
                        {result.batchesExecuted} / {result.elapsedMs}ms
                      </div>
                    </div>
                  </div>
                  {result.errors.length > 0 && (
                    <div className="space-y-1 rounded-lg border border-amber-500/30 bg-surface/90 p-2.5 text-2xs text-amber-300">
                      <div className="font-semibold">失败行明细报告（最多显示前 50 条）：</div>
                      <div className="max-h-36 space-y-1 overflow-y-auto font-mono">
                        {result.errors.map((errLine, idx) => (
                          <div key={idx}>{errLine}</div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
            </div>
          )}
        </div>

        {/* 底部导航栏 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-800 bg-elevated/30 px-5 py-3 text-xs">
          <div>
            {step > 1 && !running && (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-slate-300 hover:bg-elevated"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>上一步</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {running ? (
              <button
                type="button"
                onClick={handleCancelRunning}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-1.5 font-semibold text-red-400 hover:bg-red-500/25"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>中止导入</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 font-medium text-slate-300 hover:bg-elevated"
                >
                  {result ? "完成关闭" : "取消"}
                </button>
                {step === 1 && (
                  <button
                    type="button"
                    disabled={!preview || preview.columns.length === 0}
                    onClick={() => setStep(2)}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                  >
                    <span>下一步：列映射</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
                {step === 2 && (
                  <button
                    type="button"
                    disabled={activeMappings.length === 0}
                    onClick={() => setStep(3)}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                  >
                    <span>下一步：确认导入</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
                {step === 3 && (
                  <button
                    type="button"
                    disabled={activeMappings.length === 0}
                    onClick={() => void handleStartImport()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>{result ? "再次导入" : "开始导入"}</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
