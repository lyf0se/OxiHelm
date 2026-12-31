import { useEffect, useRef, useState } from "react";
import { Download, FolderOpen, RefreshCw, Square, Upload, X } from "lucide-react";
import { ModalBackdrop } from "./ModalBackdrop";
import { oxiBridge } from "../lib/bridge";
import type {
  ConnectionSummary,
  DbSqlIoProgress,
  RiskAssessInput,
  RiskAssessment,
} from "../types/oxihelm";

export interface SqlIoModalProps {
  mode: "dump" | "import";
  connection: ConnectionSummary;
  database: string;
  availableTables: string[];
  initialTables?: string[];
  onClose: () => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
  onSuccess: (message: string, shouldRefreshSchema?: boolean) => void;
}

/**
 * 数据库流式 SQL 导入 / 原子转储导出弹窗：
 * - 导出模式：支持单表或整库勾选、DDL/数据/DROP 选项、原生保存路径选择、实时进度条与一键取消；
 * - 导入模式：支持流式大文件导入、遇错继续开关、服务端风控复核、实时字节进度条与错误明细回显。
 */
export function SqlIoModal({
  mode,
  connection,
  database,
  availableTables,
  initialTables,
  onClose,
  onRequestRisk,
  onSuccess,
}: SqlIoModalProps) {
  const [selectedTables, setSelectedTables] = useState<string[]>(initialTables ?? []);
  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropIfExists, setDropIfExists] = useState(false);
  const [continueOnError, setContinueOnError] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<DbSqlIoProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<string[]>([]);
  const activeTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      const tid = activeTaskIdRef.current;
      if (tid) {
        void oxiBridge.dbCancelSqlIo(tid).catch(() => {});
      }
    };
  }, []);

  const handleBrowse = async () => {
    setError(null);
    try {
      if (mode === "dump") {
        const defaultName =
          selectedTables.length === 1
            ? `${selectedTables[0]}.sql`
            : `${database || connection.name || "database"}.sql`;
        const picked = await oxiBridge.pickSaveFile({
          title: "选择 SQL 导出保存路径",
          defaultName,
          filterName: "SQL 脚本 (*.sql)",
          filterSpec: "*.sql",
        });
        if (picked) setFilePath(picked);
      } else {
        const picked = await oxiBridge.pickOpenFile({
          title: "选择要导入的 SQL 脚本文件",
          filterName: "SQL 脚本 (*.sql)",
          filterSpec: "*.sql",
        });
        if (picked) setFilePath(picked);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCancelRunning = () => {
    const tid = activeTaskIdRef.current;
    if (tid) {
      void oxiBridge.dbCancelSqlIo(tid);
    }
  };

  const handleStart = async () => {
    const trimmedPath = filePath.trim();
    if (!trimmedPath) {
      setError(mode === "dump" ? "请先选择或填写导出保存路径" : "请先选择待导入的 SQL 文件路径");
      return;
    }
    setError(null);
    setErrorDetails([]);

    if (mode === "dump") {
      if (!includeSchema && !includeData) {
        setError("至少需要勾选「导出表结构」或「导出表数据」之一");
        return;
      }
      const taskId = `dump-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeTaskIdRef.current = taskId;
      setRunning(true);
      setProgress(null);
      try {
        const res = await oxiBridge.dbDumpSql(
          {
            connectionId: connection.id,
            database: database || null,
            tables: selectedTables,
            outputPath: trimmedPath,
            includeSchema,
            includeData,
            dropIfExists,
          },
          taskId,
          (p) => setProgress(p),
        );
        activeTaskIdRef.current = null;
        onSuccess(res.message, false);
        onClose();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        activeTaskIdRef.current = null;
        setRunning(false);
      }
      return;
    }

    // 导入模式需强制走本地风控复核
    const req: RiskAssessInput = {
      domain: "sql",
      command: `IMPORT SQL FILE ${trimmedPath}`,
      env: connection.env,
      targetName: connection.name,
      dialect: connection.kind,
    };

    const runImport = async (confirmed: boolean, confirmPhrase?: string) => {
      const taskId = `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeTaskIdRef.current = taskId;
      setRunning(true);
      setProgress(null);
      setError(null);
      setErrorDetails([]);
      try {
        const res = await oxiBridge.dbImportSql(
          {
            connectionId: connection.id,
            database: database || null,
            filePath: trimmedPath,
            continueOnError,
            confirmed,
            confirmPhrase: confirmPhrase ?? null,
          },
          taskId,
          (p) => setProgress(p),
        );
        activeTaskIdRef.current = null;
        if (res.failedCount > 0 && res.errors.length > 0) {
          setErrorDetails(res.errors);
          onSuccess(res.message, true);
        } else {
          onSuccess(res.message, true);
          onClose();
        }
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
        onRequestRisk(req, assessment, (phrase) => runImport(true, phrase));
        return;
      }
      await runImport(false);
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
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "dump" ? "导出 SQL 转储" : "导入 SQL 脚本"}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[84vh] w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent">
              {mode === "dump" ? <Download className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
            </span>
            <div>
              <h3 className="text-sm font-bold text-slate-100">
                {mode === "dump" ? "导出 SQL 转储文件" : "流式导入 SQL 脚本"}
              </h3>
              <p className="font-mono text-2xs text-slate-500">
                {connection.name} · {database || "main"}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={running}
            aria-label="关闭弹窗"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* 文件路径 */}
          <div>
            <label className="mb-1.5 block font-medium text-slate-300">
              {mode === "dump" ? "保存为本地 `.sql` 文件" : "本地 `.sql` 脚本路径"}
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                disabled={running}
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                placeholder={
                  mode === "dump" ? "例如：D:\\backup\\app_dump.sql" : "选择或粘贴本地 .sql 路径"
                }
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={running}
                onClick={() => void handleBrowse()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5 text-accent" />
                <span>浏览...</span>
              </button>
            </div>
          </div>

          {mode === "dump" ? (
            <>
              {/* 导出范围 */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="font-medium text-slate-300">
                    导出范围（未勾选时默认导出当前库全部基础表）
                  </span>
                  {availableTables.length > 0 && (
                    <div className="flex items-center gap-2 text-2xs">
                      <button
                        type="button"
                        onClick={() => setSelectedTables([...availableTables])}
                        className="text-accent hover:underline"
                      >
                        全选 ({availableTables.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedTables([])}
                        className="text-slate-400 hover:text-slate-200"
                      >
                        整库默认
                      </button>
                    </div>
                  )}
                </div>
                {availableTables.length > 0 && (
                  <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-slate-800 bg-panel p-2.5">
                    {availableTables.map((tbl) => {
                      const active = selectedTables.includes(tbl);
                      return (
                        <button
                          key={tbl}
                          type="button"
                          disabled={running}
                          onClick={() =>
                            setSelectedTables((prev) =>
                              prev.includes(tbl)
                                ? prev.filter((x) => x !== tbl)
                                : [...prev, tbl],
                            )
                          }
                          className={`rounded-md border px-2 py-0.5 font-mono text-2xs transition ${
                            active
                              ? "border-accent bg-accent-soft font-semibold text-accent"
                              : "border-slate-700 bg-surface text-slate-300 hover:bg-elevated"
                          }`}
                        >
                          {tbl}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 导出选项 */}
              <div className="flex flex-wrap gap-4 rounded-xl border border-slate-800 bg-panel/70 p-3">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-200">
                  <input
                    type="checkbox"
                    checked={includeSchema}
                    disabled={running}
                    onChange={(e) => setIncludeSchema(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>导出表结构（DDL）</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-200">
                  <input
                    type="checkbox"
                    checked={includeData}
                    disabled={running}
                    onChange={(e) => setIncludeData(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>导出表数据（200 行合并 INSERT）</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-200">
                  <input
                    type="checkbox"
                    checked={dropIfExists}
                    disabled={running}
                    onChange={(e) => setDropIfExists(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>附带 DROP TABLE IF EXISTS</span>
                </label>
              </div>
            </>
          ) : (
            <div className="space-y-2 rounded-xl border border-slate-800 bg-panel/70 p-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={continueOnError}
                  disabled={running}
                  onChange={(e) => setContinueOnError(e.target.checked)}
                  className="accent-accent"
                />
                <span>遇到单条 SQL 报错时继续执行后续语句（记录前 20 条错误）</span>
              </label>
              <p className="text-2xs text-slate-500">
                采用常数内存流式切分（支持注释、MySQL `DELIMITER` 与 PostgreSQL `$$`），执行前强制经服务端安全风控复核。
              </p>
            </div>
          )}

          {running && (
            <div className="space-y-1.5 rounded-xl border border-accent-border bg-accent-soft/35 p-3">
              <div className="flex items-center justify-between text-2xs text-slate-200">
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
                  <span>{progress?.message ?? "正在处理中..."}</span>
                </span>
                <span className="font-mono font-semibold text-accent">{percent}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-200"
                  style={{ width: `${Math.max(4, percent)}%` }}
                />
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
            </div>
          )}

          {errorDetails.length > 0 && (
            <div className="space-y-1 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-2xs text-amber-300">
              <div className="font-semibold">导入完成，以下语句执行失败：</div>
              <div className="max-h-32 space-y-1 overflow-y-auto font-mono text-2xs">
                {errorDetails.map((d, i) => (
                  <div key={i}>{d}</div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 bg-elevated/30 px-5 py-3">
          {running ? (
            <button
              type="button"
              onClick={handleCancelRunning}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-1.5 text-xs font-semibold text-red-400 hover:bg-red-500/25"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>中止任务</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-elevated"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void handleStart()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                {mode === "dump" ? (
                  <>
                    <Download className="h-3.5 w-3.5" />
                    <span>开始导出</span>
                  </>
                ) : (
                  <>
                    <Upload className="h-3.5 w-3.5" />
                    <span>开始导入</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}
