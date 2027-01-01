import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Database, Loader2, Play, RefreshCw, ShieldCheck, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionKind, ConnectionSummary, DbQueryResult, DbSchemaTree, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";
import type { TransferDataInput, TransferDataResult, TransferProgressEvent, TransferWriteMode } from "../../types/transfer";
import {
  MAX_TRANSFER_ROWS, TRANSFER_DIALECTS, TRANSFER_PREVIEW_ROWS, TRUNCATE_ROLLBACK_WARNING,
  buildSourceSelectSql,
} from "./dataTransfer";
import {
  buildRunnerPlanSummary, buildRunnerRiskCommand, normalizeSelectedSourceTables, resolveRunnerTargetTables,
} from "./transferRunnerUi";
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

const BATCH_SIZES = [100, 200, 500, 1000] as const;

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
 * 跨库传输向导（迭代 C P1-5）：执行链路已下沉 Rust `oxihelm-core::transfer_runner`
 * （流式读取不受 2000 行限制 → 分批原子事务写入，支持多表批量 / 自动建表 / Upsert / 进度 / 取消）；
 * 启动前一次性经服务端 L1/L2 风控确认，前端仅做预览采样（≤2000 行）与代表性风控预评估。
 */
export function DataTransferModal({ connections, onClose, onNotify, onRequestRisk }: DataTransferModalProps) {
  const sqlConnections = useMemo(() => connections.filter((c) => isTransferDialect(c.kind)), [connections]);
  const firstId = sqlConnections[0]?.id ?? "";
  const [source, setSource] = useState<EndpointSelection>({ connId: firstId, db: "", table: "" });
  const [target, setTarget] = useState<EndpointSelection>({ connId: sqlConnections[1]?.id ?? firstId, db: "", table: "" });
  const [schemas, setSchemas] = useState<{ source: DbSchemaTree | null; target: DbSchemaTree | null }>({ source: null, target: null });
  const [batchSourceTables, setBatchSourceTables] = useState<string[]>([]);
  const [mode, setMode] = useState<TransferWriteMode>("append");
  const [autoCreate, setAutoCreate] = useState(false);
  const [batchSize, setBatchSize] = useState<number | null>(null);
  const [preview, setPreview] = useState<DbQueryResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [running, setRunning] = useState(false);
  const [assessing, setAssessing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<TransferProgressEvent | null>(null);
  const [result, setResult] = useState<TransferDataResult | null>(null);
  const [cancelledMessage, setCancelledMessage] = useState<string | null>(null);
  const [localRisk, setLocalRisk] = useState<PendingRiskState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const activeTaskIdRef = useRef<string | null>(null);

  const sourceConn = sqlConnections.find((c) => c.id === source.connId) ?? null;
  const targetConn = sqlConnections.find((c) => c.id === target.connId) ?? null;
  const sourceDbs = databaseNames(schemas.source, sourceConn?.database ?? (sourceConn?.kind === "sqlite" ? "main" : null));
  const targetDbs = databaseNames(schemas.target, targetConn?.database ?? (targetConn?.kind === "sqlite" ? "main" : null));
  const sourceTables = tableNames(schemas.source, source.db);
  const targetTableOptions = tableNames(schemas.target, target.db);

  useEffect(() => {
    // StrictMode 会执行 setup → cleanup → setup：每次 setup 必须恢复 mountedRef=true
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRequestedRef.current = true;
      const tid = activeTaskIdRef.current;
      activeTaskIdRef.current = null;
      if (tid) {
        try {
          void Promise.resolve(oxiBridge.dbCancelTransfer(tid)).catch(() => {});
        } catch {
          // 测试桩未实现取消桥接方法时忽略卸载取消
        }
      }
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
      if (side === "source") {
        setSource(selection);
        setBatchSourceTables([]);
        setPreview(null);
      } else {
        setTarget(selection);
      }
    };
    void load(source.connId, "source");
    void load(target.connId, "target");
    return () => { disposed = true; };
  }, [source.connId, target.connId, sqlConnections]);

  const resetRunState = () => {
    setResult(null);
    setProgress(null);
    setCancelledMessage(null);
    setError(null);
  };

  const handlePreview = async () => {
    if (!sourceConn || !source.table.trim()) {
      setError("请选择源连接、源库与源表");
      return;
    }
    setPreviewing(true);
    setError(null);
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

  const handleCancel = () => {
    cancelRequestedRef.current = true;
    setLocalRisk(null);
    const tid = activeTaskIdRef.current;
    if (tid) {
      setCancelling(true);
      try {
        void Promise.resolve(oxiBridge.dbCancelTransfer(tid)).catch(() => {});
      } catch {
        // 忽略测试桩缺失取消方法
      }
      onNotify("已请求取消数据传输（当前批次事务完成后停止）");
    } else {
      setAssessing(false);
      onNotify("已取消跨连接数据传输");
    }
  };

  const handleTransfer = async () => {
    if (!sourceConn || !targetConn) {
      setError("请选择源端与目标端连接");
      return;
    }
    const sourceTablesToRun = normalizeSelectedSourceTables(source.table, batchSourceTables);
    if (sourceTablesToRun.length === 0) {
      setError("请选择或输入源表");
      return;
    }
    const targetTablesToRun = resolveRunnerTargetTables(sourceTablesToRun, target.table);
    if (targetTablesToRun.some((name) => !name)) {
      setError("请选择或输入目标表名");
      return;
    }
    if (targetConn.readOnly) {
      setError("目标连接已开启只读模式，禁止写入或 DDL 操作（可在连接设置中关闭只读）");
      return;
    }
    if (mode === "upsert" && !["mysql", "mariadb", "postgres", "sqlite"].includes(targetConn.kind)) {
      setError("Upsert 模式仅支持 MySQL / MariaDB / PostgreSQL / SQLite 目标库，请改用 append 或 replace");
      return;
    }
    cancelRequestedRef.current = false;
    setError(null);
    setResult(null);
    setProgress(null);
    setCancelledMessage(null);
    setLocalRisk(null);
    const req: RiskAssessInput = {
      domain: "sql",
      command: buildRunnerRiskCommand({
        targetKind: targetConn.kind,
        targetDatabase: target.db,
        targetTables: targetTablesToRun,
        mode,
        autoCreate,
      }),
      env: targetConn.env,
      targetName: targetConn.name,
      dialect: targetConn.kind,
    };
    const start = async (phrase?: string) => {
      if (cancelRequestedRef.current || !mountedRef.current) return;
      setLocalRisk(null);
      const taskId = `transfer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeTaskIdRef.current = taskId;
      setRunning(true);
      setCancelling(false);
      setProgress(null);
      setError(null);
      setResult(null);
      setCancelledMessage(null);
      const input: TransferDataInput = {
        sourceConnectionId: sourceConn.id,
        sourceDatabase: source.db.trim() || null,
        sourceTables: sourceTablesToRun,
        targetConnectionId: targetConn.id,
        targetDatabase: target.db.trim() || null,
        targetTables: targetTablesToRun,
        mode,
        autoCreate,
        batchSize,
        confirmed: true,
        confirmPhrase: phrase ?? null,
      };
      try {
        const res = await oxiBridge.dbTransferData(input, taskId, (evt) => {
          if (mountedRef.current) setProgress(evt);
        });
        activeTaskIdRef.current = null;
        if (!mountedRef.current) return;
        setResult(res);
        onNotify(res.message);
      } catch (e) {
        activeTaskIdRef.current = null;
        if (!mountedRef.current) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (cancelRequestedRef.current) {
          setCancelledMessage(msg);
          onNotify("已取消跨连接数据传输");
        } else {
          setError(`数据传输失败：${msg}`);
          onNotify(`数据传输失败：${msg}`);
        }
      } finally {
        activeTaskIdRef.current = null;
        if (mountedRef.current) {
          setRunning(false);
          setCancelling(false);
        }
      }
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

  const effectiveSourceTables = normalizeSelectedSourceTables(source.table, batchSourceTables);
  const effectiveTargetTables = resolveRunnerTargetTables(effectiveSourceTables, target.table);
  const planSummary = sourceConn && targetConn && effectiveSourceTables.length > 0
    ? buildRunnerPlanSummary({
        targetKind: targetConn.kind,
        sourceConnectionName: sourceConn.name,
        sourceDatabase: source.db,
        sourceTables: effectiveSourceTables,
        targetConnectionName: targetConn.name,
        targetDatabase: target.db,
        targetTables: effectiveTargetTables,
        mode,
        autoCreate,
        batchSize,
      })
    : null;
  const rowCount = preview?.rows.length ?? 0;
  const visibleRows = (preview?.rows ?? []).slice(0, TRANSFER_PREVIEW_ROWS);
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
              <p className="text-2xs text-slate-400">Rust 流式读取 → 批量原子事务写入（不限 2000 行，支持多表 / Upsert / 自动建表）</p>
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
                <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-sky-300">源端</span>流式读取（L0）
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">源连接</span>
                <select aria-label="源连接" value={source.connId} disabled={running}
                  onChange={(e) => { setSource({ connId: e.target.value, db: "", table: "" }); resetRunState(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                  {sqlConnections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <TextField label="源库" value={source.db} listId="transfer-source-dbs" options={sourceDbs} disabled={running}
                  onChange={(db) => { setSource((prev) => ({ ...prev, db })); setBatchSourceTables([]); }} />
                <TextField label="源表" value={source.table} listId="transfer-source-tables" options={sourceTables} disabled={running}
                  onChange={(table) => setSource((prev) => ({ ...prev, table }))} />
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">多表批量（可选，按住 Ctrl/Cmd 多选；选中后忽略上方单个源表）</span>
                <select aria-label="批量源表" multiple size={Math.min(4, Math.max(2, sourceTables.length))} value={batchSourceTables} disabled={running}
                  onChange={(e) => { setBatchSourceTables(Array.from(e.target.selectedOptions, (o) => o.value)); resetRunState(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2 py-1 font-mono text-2xs text-slate-100 outline-none focus:border-accent">
                  {sourceTables.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button type="button" disabled={!sourceConn || !source.table.trim() || previewing || running} onClick={() => void handlePreview()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45">
                  {previewing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}预览源数据
                </button>
                <span className="text-2xs text-slate-500">仅预览采样最多 {MAX_TRANSFER_ROWS} 行，传输执行不受此上限限制</span>
              </div>
            </section>

            <section className="space-y-2.5 rounded-xl border border-slate-800 bg-panel/50 p-3.5">
              <div className="flex items-center gap-2 font-semibold text-slate-200">
                <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-amber-300">目标端</span>写入（L1/L2 风控）
              </div>
              <label className="block space-y-1">
                <span className="text-slate-400">目标连接</span>
                <select aria-label="目标连接" value={target.connId} disabled={running}
                  onChange={(e) => { setTarget({ connId: e.target.value, db: "", table: "" }); resetRunState(); }}
                  className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                  {sqlConnections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <TextField label="目标库" value={target.db} listId="transfer-target-dbs" options={targetDbs} disabled={running}
                  onChange={(db) => setTarget((prev) => ({ ...prev, db }))} />
                <TextField label="目标表" value={target.table} listId="transfer-target-tables" options={targetTableOptions} disabled={running}
                  placeholder={batchSourceTables.length > 1 ? "多表批量时按同名写入" : "从列表选或输入新表名"}
                  onChange={(table) => setTarget((prev) => ({ ...prev, table }))} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <span className="text-slate-400">写入模式</span>
                  <select aria-label="写入模式" value={mode} disabled={running}
                    onChange={(e) => { setMode(e.target.value as TransferWriteMode); resetRunState(); }}
                    className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent">
                    <option value="append">仅追加（INSERT INTO）</option>
                    <option value="replace">先清空目标表再写入（清空语句独立前置、不可回滚）</option>
                    <option value="upsert">Upsert（按主键冲突覆盖）</option>
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-400">每批行数（单事务原子提交）</span>
                  <select aria-label="每批行数" value={batchSize === null ? "auto" : String(batchSize)} disabled={running}
                    onChange={(e) => setBatchSize(e.target.value === "auto" ? null : Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-elevated px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent">
                    <option value="auto">自动（PG/MySQL 1000，其余 200）</option>
                    {BATCH_SIZES.map((size) => <option key={size} value={size}>{size} 行 / 批</option>)}
                  </select>
                </label>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-slate-200">
                <input type="checkbox" aria-label="自动创建目标表" checked={autoCreate} disabled={running}
                  onChange={(e) => { setAutoCreate(e.target.checked); resetRunState(); }} className="accent-accent" />
                <span>目标表不存在时自动建表（CREATE TABLE IF NOT EXISTS，复制列、主键、可移植默认值、索引与可用外键）</span>
              </label>
              {mode === "replace" && (
                <div role="alert" className="flex items-start gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-2xs text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{TRUNCATE_ROLLBACK_WARNING}</span>
                </div>
              )}
              {mode === "upsert" && (
                <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-2 text-2xs text-sky-200">
                  Upsert 仅支持 MySQL / MariaDB / PostgreSQL / SQLite，且目标表必须具有主键；冲突时按主键更新非主键列。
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
                <h4 className="font-semibold text-slate-200">源数据预览（采样 {rowCount} 行，展示前 {visibleRows.length} 行，仅用于核对数据）</h4>
                <span className="text-2xs text-slate-500">耗时 {preview.elapsedMs} ms{preview.truncated ? " · 采样已截断" : ""}</span>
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

          {planSummary && (
            <div className="flex items-start gap-2 rounded-lg bg-elevated/50 px-3 py-2 text-2xs text-slate-300">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" /><span>{planSummary}</span>
            </div>
          )}

          {(progress || running) && (
            <section className="space-y-2 rounded-xl border border-slate-800 bg-panel/40 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-200">
                  {progress
                    ? `表 ${progress.tableIndex}/${progress.tableTotal}${progress.table ? `（${progress.table}）` : ""} · 已写入 ${progress.rowsCopied} 行`
                    : "正在启动数据传输..."}
                </span>
                {running && (
                  <button type="button" disabled={cancelling} onClick={handleCancel} className={`px-2.5 py-1 text-2xs ${btnBase}`}>
                    {cancelling ? "取消中..." : "取消传输"}
                  </button>
                )}
              </div>
              {progress?.message && <div className="text-2xs text-slate-400">{progress.message}</div>}
              <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(running ? 4 : 0, Math.min(100, progress?.percent ?? 0))}%` }} />
              </div>
            </section>
          )}

          {error && <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-red-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{error}</span></div>}
          {cancelledMessage && <div role="status" className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-amber-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{cancelledMessage}</span></div>}
          {result && (
            <section className="space-y-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-emerald-300">
              <div className="flex items-start gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{result.message}</span></div>
              <div className="grid grid-cols-1 gap-1 font-mono text-2xs sm:grid-cols-2">
                {result.tables.map((t) => (
                  <div key={`${t.sourceTable}->${t.targetTable}`} className="rounded bg-surface/70 px-2 py-1 text-slate-200">
                    {t.sourceTable} → {t.targetTable} · {t.rowsCopied} 行 / {t.batches} 批{t.created ? " · 已自动建表" : ""}
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5">
          <span className="text-2xs text-slate-500">全部语句仅在启动前做一次风控评估与人工确认；清空步骤独立执行且不可回滚，任一批失败立即停止（当前批事务回滚）。</span>
          <div className="flex shrink-0 gap-2">
            <button type="button" disabled={running} onClick={onClose} className={`px-4 py-1.5 text-xs ${btnBase}`}>关闭</button>
            <button type="button" disabled={effectiveSourceTables.length === 0 || !sourceConn || !targetConn || running || assessing || Boolean(targetConn?.readOnly)}
              title={targetConn?.readOnly ? "当前连接已开启只读模式，写操作已禁用（可在连接设置中关闭只读）" : undefined}
              onClick={() => void handleTransfer()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-45">
              <Play className="h-3.5 w-3.5" />{assessing ? "风控评估中..." : running ? "传输中..." : "传输数据"}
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
