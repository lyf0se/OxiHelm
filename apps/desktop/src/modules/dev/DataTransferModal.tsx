import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Check, CheckCircle2, Copy, Database, Loader2, Play, RefreshCw, ShieldCheck, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionKind, ConnectionSummary, DbQueryResult, DbSchemaTree, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";
import {
  MAX_TRANSFER_ROWS, TRANSFER_BATCH_SIZE, TRANSFER_DIALECTS, TRANSFER_PREVIEW_ROWS,
  TRUNCATE_ROLLBACK_WARNING, buildSourceSelectSql, buildTransferBatches, buildTransferPlanSummary,
  buildTransferRiskCommand,
} from "./dataTransfer";
import type { TransferMode } from "./dataTransfer";
import type { PendingRiskState } from "./types";

export interface DataTransferModalProps {
  connections: ConnectionSummary[];
  onClose: () => void;
  onNotify: (msg: string) => void;
  onRequestRisk?: (req: RiskAssessInput, assessment: RiskAssessment, run: (phrase?: string) => Promise<void>) => void;
}

interface EndpointSelection {
  connId: string;
  db: string;
  table: string;
}

interface TextFieldProps {
  label: string;
  value: string;
  listId: string;
  options: string[];
  disabled?: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
}

function isTransferDialect(kind: ConnectionKind): boolean {
  return (TRANSFER_DIALECTS as readonly ConnectionKind[]).includes(kind);
}

function displayCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function databaseNames(tree: DbSchemaTree | null, fallback: string | null | undefined): string[] {
  const names = tree?.databases.map((d) => d.name) ?? [];
  return names.length > 0 ? names : fallback ? [fallback] : [];
}

function tableNames(tree: DbSchemaTree | null, database: string): string[] {
  return (tree?.databases.find((d) => d.name === database)?.tables ?? [])
    .filter((t) => t.tableType.toUpperCase() === "TABLE")
    .map((t) => t.name);
}

function TextField({ label, value, listId, options, disabled, placeholder, onChange }: TextFieldProps) {
  return (
    <label className="block space-y-1">
      <span className="text-slate-400">{label}</span>
      <input aria-label={label} list={listId} value={value} disabled={disabled} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent" />
      <datalist id={listId}>{options.map((opt) => <option key={opt} value={opt} />)}</datalist>
    </label>
  );
}

/**
 * P2 跨连接数据传输向导：复用 dbExecuteQuery 读取源表、dbExecuteBatchTx 分批写入目标表；
 * 所有写语句（含清空）均经 assessCommandRisk + RiskConfirmModal / onRequestRisk 确认，零新增 Rust 命令。
 */
export function DataTransferModal({ connections, onClose, onNotify, onRequestRisk }: DataTransferModalProps) {
  const sqlConnections = useMemo(() => connections.filter((c) => isTransferDialect(c.kind)), [connections]);
  const firstId = sqlConnections[0]?.id ?? "";
  const [source, setSource] = useState<EndpointSelection>({ connId: firstId, db: "", table: "" });
  const [target, setTarget] = useState<EndpointSelection>({ connId: sqlConnections[1]?.id ?? firstId, db: "", table: "" });
  const [schemas, setSchemas] = useState<{ source: DbSchemaTree | null; target: DbSchemaTree | null }>({ source: null, target: null });
  const [mode, setMode] = useState<TransferMode>("append");
  const [preview, setPreview] = useState<DbQueryResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [generatedBatches, setGeneratedBatches] = useState<string[][]>([]);
  const [generatedSql, setGeneratedSql] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [running, setRunning] = useState(false);
  const [assessing, setAssessing] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number; affectedRows: number } | null>(null);
  const [localRisk, setLocalRisk] = useState<PendingRiskState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const mountedRef = useRef(true);

  const sourceConn = sqlConnections.find((c) => c.id === source.connId) ?? null;
  const targetConn = sqlConnections.find((c) => c.id === target.connId) ?? null;
  const sourceDbs = databaseNames(schemas.source, sourceConn?.database ?? (sourceConn?.kind === "sqlite" ? "main" : null));
  const targetDbs = databaseNames(schemas.target, targetConn?.database ?? (targetConn?.kind === "sqlite" ? "main" : null));
  const sourceTables = tableNames(schemas.source, source.db);
  const targetTables = tableNames(schemas.target, target.db);

  useEffect(() => {
    // StrictMode 会执行 setup → cleanup → setup：每次 setup 必须恢复 mountedRef=true
    mountedRef.current = true;
    cancelRequestedRef.current = true;
    return () => {
      // 弹窗卸载时立即触发取消标记，阻止后续批次继续写入
      mountedRef.current = false;
      cancelRequestedRef.current = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const load = async (connId: string, side: "source" | "target") => {
      let tree: DbSchemaTree | null = null;
      try {
        tree = await oxiBridge.dbSchemaTree(connId);
      } catch {
        tree = null;
      }
      if (disposed) return;
      const conn = sqlConnections.find((c) => c.id === connId);
      const dbs = databaseNames(tree, conn?.database ?? (conn?.kind === "sqlite" ? "main" : null));
      const db = (conn?.database && dbs.includes(conn.database) ? conn.database : dbs[0]) || "";
      const selection = { connId, db, table: tableNames(tree, db)[0] ?? "" };
      setSchemas((prev) => ({ ...prev, [side]: tree }));
      if (side === "source") setSource(selection);
      else setTarget(selection);
    };
    void load(source.connId, "source");
    void load(target.connId, "target");
    return () => { disposed = true; };
  }, [source.connId, target.connId, sqlConnections]);

  const resetGenerated = () => {
    setGeneratedBatches([]);
    setGeneratedSql(null);
    setResultMessage(null);
    setCopied(false);
  };

  const handlePreview = async () => {
    if (!sourceConn || !source.table.trim()) {
      setError("请选择源连接、源库与源表");
      return;
    }
    setPreviewing(true);
    setError(null);
    resetGenerated();
    try {
      const sql = buildSourceSelectSql(source.table.trim(), sourceConn.kind, MAX_TRANSFER_ROWS);
      const res = await oxiBridge.dbExecuteQuery({
        connectionId: sourceConn.id, database: source.db.trim() || null, sql, confirmed: false,
      });
      setPreview(res);
      if (res.rows.length === 0) setError(`源表 ${source.table.trim()} 未读取到数据行`);
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewing(false);
    }
  };

  const handleGenerate = () => {
    if (!preview || !targetConn) {
      setError("请先预览源数据并选择目标连接");
      return;
    }
    if (!target.table.trim()) {
      setError("请选择或输入目标表名");
      return;
    }
    if (preview.columns.length === 0 || preview.rows.length === 0) {
      setError("源数据为空，无法生成同步 SQL");
      return;
    }
    try {
      const batches = buildTransferBatches(
        target.table.trim(),
        preview.columns,
        { dialect: targetConn.kind, rows: preview.rows.slice(0, MAX_TRANSFER_ROWS) },
        mode,
      );
      setGeneratedBatches(batches);
      setGeneratedSql(`${batches.flat().join(";\n")};`);
      setError(null);
      setResultMessage(null);
      setCopied(false);
    } catch (e) {
      resetGenerated();
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCopySql = async () => {
    if (!generatedSql) return;
    try {
      await navigator.clipboard?.writeText(generatedSql);
      setCopied(true);
      onNotify("已复制同步 SQL，可人工审阅");
    } catch {
      setError("复制失败，请手动选中 SQL 文本复制");
    }
  };

  const executeBatchAt = async (index: number, affectedRows: number, confirmPhrase?: string) => {
    if (cancelRequestedRef.current || !mountedRef.current || !targetConn) {
      setRunning(false);
      return;
    }
    const statements = generatedBatches[index];
    if (!statements) {
      const total = generatedBatches.length;
      setProgress({ current: total, total, affectedRows });
      const message = `传输完成：共写入 ${affectedRows} 行（${total} 步），全部经一次性风控确认`;
      setResultMessage(message);
      onNotify(message);
      setRunning(false);
      return;
    }
    try {
      const res = await oxiBridge.dbExecuteBatchTx({
        connectionId: targetConn.id, database: target.db.trim() || null,
        statements, confirmed: true, confirmPhrase: confirmPhrase ?? null,
      });
      const nextAffected = affectedRows + res.totalAffectedRows;
      setProgress({ current: index + 1, total: generatedBatches.length, affectedRows: nextAffected });
      await executeBatchAt(index + 1, nextAffected, confirmPhrase);
    } catch (e) {
      const message = `第 ${index + 1}/${generatedBatches.length} 步执行失败，已停止：${e instanceof Error ? e.message : String(e)}`;
      setError(message);
      onNotify(message);
      setRunning(false);
    }
  };

  /** 启动传输：先对全部步骤（含清空）做一次风控总评估与人工确认，确认后顺序执行不再重复弹窗。 */
  const handleTransfer = async () => {
    if (generatedBatches.length === 0 || !targetConn) { setError("请先生成同步 SQL"); return; }
    if (targetConn.readOnly) {
      setError("目标连接已开启只读模式，禁止写入或 DDL 操作（可在连接设置中关闭只读）");
      return;
    }
    cancelRequestedRef.current = false;
    setError(null);
    setResultMessage(null);
    setLocalRisk(null);
    const req: RiskAssessInput = {
      domain: "sql",
      command: buildTransferRiskCommand(generatedBatches),
      env: targetConn.env,
      targetName: targetConn.name,
      dialect: targetConn.kind,
    };
    const start = async (phrase?: string) => {
      if (cancelRequestedRef.current || !mountedRef.current) return;
      setLocalRisk(null);
      setProgress({ current: 0, total: generatedBatches.length, affectedRows: 0 });
      setRunning(true);
      await executeBatchAt(0, 0, phrase);
    };
    setAssessing(true);
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (cancelRequestedRef.current) return;
      if (assessment.requiresConfirmation) {
        if (onRequestRisk) {
          onRequestRisk(req, assessment, (phrase) => { void start(phrase); return Promise.resolve(); });
        } else {
          setLocalRisk({ req, assessment, run: (phrase) => start(phrase) });
        }
        return;
      }
      await start();
    } catch (e) {
      const message = `数据传输风控评估失败，已停止：${e instanceof Error ? e.message : String(e)}`;
      setError(message);
      onNotify(message);
    } finally {
      setAssessing(false);
    }
  };

  const handleCancel = () => {
    cancelRequestedRef.current = true;
    setLocalRisk(null);
    setRunning(false);
    onNotify("已取消跨连接数据传输");
  };

  const rowCount = preview?.rows.length ?? 0;
  const visibleRows = (preview?.rows ?? []).slice(0, TRANSFER_PREVIEW_ROWS);
  const planSummary = sourceConn && targetConn && preview
    ? buildTransferPlanSummary(
        { connectionName: sourceConn.name, database: source.db, table: source.table },
        { connectionName: targetConn.name, database: target.db, table: target.table, mode },
        rowCount, mode,
      )
    : null;
  const btnBase = "rounded-lg border border-slate-700 bg-elevated px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45";

  return (
    <ModalBackdrop onClose={() => { if (!running) onClose(); }} className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]">
      <div role="dialog" aria-modal="true" aria-label="跨连接数据传输向导" onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent"><Database className="h-4 w-4" /></span>
            <div>
              <h3 className="text-sm font-bold text-slate-100">跨连接数据传输向导</h3>
              <p className="text-2xs text-slate-400">dbExecuteQuery 读取源表 → dbExecuteBatchTx 风控确认后写入目标表</p>
            </div>
          </div>
          <button type="button" disabled={running} aria-label="关闭跨连接数据传输向导" onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated text-slate-400 hover:bg-slate-800 disabled:opacity-45"><X className="h-4 w-4" /></button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {sqlConnections.length < 1 && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              请先创建至少一个关系型数据库连接（MySQL / PostgreSQL / SQLite / SQL Server / ClickHouse）
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <section className="space-y-2.5 rounded-xl border border-slate-800 bg-panel/50 p-3.5">
              <div className="flex items-center gap-2 font-semibold text-slate-200">
                <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-sky-300">源端</span>只读采样（L0）
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">源连接</span>
                <select aria-label="源连接" value={source.connId} disabled={running}
                  onChange={(e) => { setSource({ connId: e.target.value, db: "", table: "" }); resetGenerated(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                  {sqlConnections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <TextField label="源库" value={source.db} listId="transfer-source-dbs" options={sourceDbs} disabled={running}
                  onChange={(db) => setSource((prev) => ({ ...prev, db }))} />
                <TextField label="源表" value={source.table} listId="transfer-source-tables" options={sourceTables} disabled={running}
                  onChange={(table) => setSource((prev) => ({ ...prev, table }))} />
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button type="button" disabled={!sourceConn || !source.table.trim() || previewing || running} onClick={() => void handlePreview()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45">
                  {previewing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}预览源数据
                </button>
                <span className="text-2xs text-slate-500">最多读取 {MAX_TRANSFER_ROWS} 行</span>
              </div>
            </section>

            <section className="space-y-2.5 rounded-xl border border-slate-800 bg-panel/50 p-3.5">
              <div className="flex items-center gap-2 font-semibold text-slate-200">
                <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-amber-300">目标端</span>写入（L1/L2 风控）
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">目标连接</span>
                <select aria-label="目标连接" value={target.connId} disabled={running}
                  onChange={(e) => { setTarget({ connId: e.target.value, db: "", table: "" }); resetGenerated(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                  {sqlConnections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <TextField label="目标库" value={target.db} listId="transfer-target-dbs" options={targetDbs} disabled={running}
                  onChange={(db) => setTarget((prev) => ({ ...prev, db }))} />
                <TextField label="目标表" value={target.table} listId="transfer-target-tables" options={targetTables} disabled={running}
                  placeholder="从列表选或输入新表名" onChange={(table) => setTarget((prev) => ({ ...prev, table }))} />
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">写入模式</span>
                <select aria-label="写入模式" value={mode} disabled={running}
                  onChange={(e) => { setMode(e.target.value as TransferMode); resetGenerated(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                  <option value="append">仅追加（INSERT INTO）</option>
                  <option value="replace">先清空目标表再写入（清空语句独立前置、不可回滚）</option>
                </select>
              </label>
              {mode === "replace" && (
                <div role="alert" className="flex items-start gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-2xs text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{TRUNCATE_ROLLBACK_WARNING}</span>
                </div>
              )}
              {targetConn?.readOnly && (
                <div className="flex items-center gap-1.5 text-2xs text-amber-300"><AlertTriangle className="h-3.5 w-3.5" />目标连接为只读，写操作已禁用（可在连接设置中关闭只读）</div>
              )}
            </section>
          </div>

          {preview && (
            <section className="space-y-2 rounded-xl border border-slate-800 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold text-slate-200">源数据预览（共 {rowCount} 行，展示前 {visibleRows.length} 行）</h4>
                <span className="text-2xs text-slate-500">耗时 {preview.elapsedMs} ms{preview.truncated ? " · 后端已截断" : ""}</span>
              </div>
              {visibleRows.length > 0 ? (
                <div className="max-h-56 overflow-auto rounded-lg border border-slate-800">
                  <table className="w-full border-collapse font-mono text-2xs">
                    <thead className="sticky top-0 bg-elevated text-slate-300">
                      <tr>{preview.columns.map((col, idx) => <th key={`${col}-${idx}`} className="border-b border-slate-800 px-2.5 py-1.5 text-left">{col}</th>)}</tr>
                    </thead>
                    <tbody>
                      {visibleRows.map((row, rIdx) => (
                        <tr key={rIdx} className="border-b border-slate-800/60 last:border-0">
                          {preview.columns.map((_, cIdx) => <td key={cIdx} className="max-w-[220px] truncate px-2.5 py-1.5 text-slate-200">{displayCell(row[cIdx])}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <div className="text-slate-500">无数据行</div>}
            </section>
          )}

          <section className="space-y-2 rounded-xl border border-slate-800 p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={!preview || !targetConn || !target.table.trim() || rowCount === 0 || running} onClick={handleGenerate}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-elevated px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45">
                <ArrowRight className="h-3.5 w-3.5" />生成同步 SQL
              </button>
              <button type="button" disabled={!generatedSql} onClick={() => void handleCopySql()} className={`inline-flex items-center gap-1.5 ${btnBase}`}>
                {copied ? <Check className="h-3.5 w-3.5 text-accent" /> : <Copy className="h-3.5 w-3.5" />}Copy SQL
              </button>
              {generatedBatches.length > 0 && (
                <span className="text-2xs text-slate-400">影响行数：{rowCount} 行 · {generatedBatches.length} 个执行步骤（每批写入 ≤{TRANSFER_BATCH_SIZE} 行）</span>
              )}
            </div>
            {planSummary && (
              <div className="flex items-start gap-2 rounded-lg bg-elevated/50 px-3 py-2 text-2xs text-slate-300">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" /><span>{planSummary}</span>
              </div>
            )}
            {generatedSql && (
              <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800 bg-code p-3 font-mono text-2xs leading-relaxed text-slate-100">{generatedSql}</pre>
            )}
          </section>

          {progress && (
            <section className="space-y-2 rounded-xl border border-slate-800 bg-panel/40 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-200">传输进度：第 {progress.current} / {progress.total} 步 · 已写入 {progress.affectedRows} 行</span>
                {running && <button type="button" onClick={handleCancel} className={`px-2.5 py-1 text-2xs ${btnBase}`}>取消传输</button>}
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-accent" style={{ width: `${progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0}%` }} />
              </div>
            </section>
          )}

          {error && <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-red-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{error}</span></div>}
          {resultMessage && <div className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-300"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{resultMessage}</span></div>}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5">
          <span className="text-2xs text-slate-500">全部语句仅在启动前做一次风控评估与人工确认；清空步骤独立执行且不可回滚，任一步失败立即停止。</span>
          <div className="flex shrink-0 gap-2">
            <button type="button" disabled={running} onClick={onClose} className={`px-4 py-1.5 text-xs ${btnBase}`}>关闭</button>
            <button type="button" disabled={generatedBatches.length === 0 || !targetConn || running || assessing || Boolean(targetConn?.readOnly)}
              title={targetConn?.readOnly ? "当前连接已开启只读模式，写操作已禁用（可在连接设置中关闭只读）" : undefined}
              onClick={() => void handleTransfer()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-45">
              <Play className="h-3.5 w-3.5" />{assessing ? "风控评估中..." : "传输数据"}
            </button>
          </div>
        </div>
      </div>

      {localRisk && (
        <RiskConfirmModal request={localRisk.req} assessment={localRisk.assessment} onCancel={handleCancel}
          onConfirm={(phrase) => { const action = localRisk.run; setLocalRisk(null); void action(phrase); }} />
      )}
    </ModalBackdrop>
  );
}
