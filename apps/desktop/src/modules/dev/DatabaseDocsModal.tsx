import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, Download, FileText, Loader2, RefreshCw, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import {
  DATABASE_DOC_FORMATS,
  DATABASE_DOC_LABELS,
  DATABASE_DOC_MIMES,
  buildDatabaseDocFilename,
  buildDbmlDocs,
  buildHtmlDocs,
  buildMarkdownDocs,
  downloadDocFile,
} from "./databaseDocs";
import type { DatabaseDocFormat } from "./databaseDocs";
import type { ConnectionSummary, DbTableStructure } from "../../types/oxihelm";

export interface DatabaseDocsModalProps {
  connection: ConnectionSummary;
  database: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

/**
 * 数据库文档 / 数据字典一键生成弹窗：
 * - 按当前库表清单逐表读取 DbTableStructure，展示加载进度并容忍单表失败降级；
 * - 纯前端生成 Markdown / HTML / DBML 三种格式，支持源码预览、一键下载与复制；
 * - 全程只读，不触发任何写操作。
 */
export function DatabaseDocsModal({
  connection,
  database,
  onClose,
  onNotify,
}: DatabaseDocsModalProps) {
  const effectiveDb =
    database.trim() ||
    connection.database ||
    (connection.kind === "sqlite" ? "main" : "");

  const [format, setFormat] = useState<DatabaseDocFormat>("markdown");
  const [structures, setStructures] = useState<DbTableStructure[]>([]);
  const [failedTables, setFailedTables] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const disposedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadAll = useCallback(async () => {
    disposedRef.current = false;
    setLoading(true);
    setError(null);
    setFailedTables([]);
    setProgress({ done: 0, total: 0 });
    try {
      const nodes = await oxiBridge.dbListDatabaseTables(connection.id, effectiveDb);
      const targets = nodes.filter((n) => n.tableType.toUpperCase() !== "VIEW");
      setProgress({ done: 0, total: targets.length });

      const collected: DbTableStructure[] = [];
      const failed: string[] = [];
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        try {
          const structure = await oxiBridge.dbTableStructure(
            connection.id,
            effectiveDb || null,
            target.name,
          );
          collected.push(structure);
        } catch {
          failed.push(target.name);
        }
        if (!disposedRef.current) {
          setProgress({ done: i + 1, total: targets.length });
        }
      }
      if (!disposedRef.current) {
        setStructures(collected);
        setFailedTables(failed);
      }
    } catch (err) {
      if (!disposedRef.current) {
        setStructures([]);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!disposedRef.current) {
        setLoading(false);
      }
    }
  }, [connection.id, effectiveDb]);

  useEffect(() => {
    void loadAll();
    return () => {
      disposedRef.current = true;
    };
  }, [loadAll]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const content = useMemo(() => {
    if (format === "html") return buildHtmlDocs(connection.name, effectiveDb, structures);
    if (format === "dbml") return buildDbmlDocs(effectiveDb, structures);
    return buildMarkdownDocs(connection.name, effectiveDb, structures);
  }, [format, connection.name, effectiveDb, structures]);

  const filename = buildDatabaseDocFilename(connection.name, effectiveDb, format);
  const percent =
    progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 100;

  const handleDownload = () => {
    downloadDocFile(content, filename, DATABASE_DOC_MIMES[format]);
    onNotify(`已下载 ${DATABASE_DOC_LABELS[format]} 文档：${filename}`);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      onNotify(`已复制 ${DATABASE_DOC_LABELS[format]} 文档`);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onNotify("复制失败，请手动选中预览内容复制");
    }
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="数据库文档"
        className="flex h-[88vh] w-[94vw] max-w-[1280px] flex-col overflow-hidden rounded-2xl border border-slate-800 bg-panel shadow-2xl"
      >
        {/* 顶栏：格式切换、下载与复制 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/55 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <FileText className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold text-slate-100">数据库文档</h2>
            <span className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-300">
              {connection.name} · {effectiveDb || "default"}
            </span>
            <span className="rounded-md bg-accent-soft px-2 py-0.5 font-mono text-2xs text-accent">
              {structures.length} 表
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="tablist"
              aria-label="文档格式"
              className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel p-0.5"
            >
              {DATABASE_DOC_FORMATS.map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  role="tab"
                  aria-selected={format === fmt}
                  onClick={() => setFormat(fmt)}
                  className={`rounded-md px-2.5 py-1 text-2xs font-semibold transition ${
                    format === fmt
                      ? "bg-accent text-accent-fg"
                      : "text-slate-400 hover:bg-elevated hover:text-slate-100"
                  }`}
                >
                  {DATABASE_DOC_LABELS[fmt]}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAll()}
              title="重新读取表结构"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>

            <button
              type="button"
              disabled={loading || Boolean(error)}
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              复制
            </button>

            <button
              type="button"
              disabled={loading || Boolean(error)}
              onClick={handleDownload}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              下载 {DATABASE_DOC_LABELS[format]}
            </button>

            <button
              type="button"
              aria-label="关闭数据库文档"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 主预览区 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          {loading ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-accent" />
              <span>
                正在逐表读取结构与外键（{progress.done} / {progress.total || "..."}）...
              </span>
              <div className="h-1.5 w-64 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-200"
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-3">
              <div
                role="alert"
                className="inline-flex max-w-xl items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <span>读取库表清单失败：{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadAll()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-200 hover:bg-elevated"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重试
              </button>
            </div>
          ) : (
            <>
              {failedTables.length > 0 && (
                <div
                  role="status"
                  className="mb-3 flex shrink-0 items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="break-all">
                    {failedTables.length} 张表结构读取失败已跳过：{failedTables.slice(0, 8).join("、")}
                    {failedTables.length > 8 ? " 等" : ""}（其余 {structures.length} 张表可正常生成文档）
                  </span>
                </div>
              )}

              <div className="flex shrink-0 items-center justify-between gap-2 pb-2 text-2xs text-slate-400">
                <span className="truncate font-mono text-slate-300">{filename}</span>
                <span>
                  {format === "html"
                    ? "自包含单文件 HTML 源码预览（内联样式与目录，严格转义防 XSS）"
                    : format === "dbml"
                      ? "DBML 源码预览（含外键推导的 Ref 关系）"
                      : "Markdown 源码预览"}
                  {" · "}
                  {content.length} 字符
                </span>
              </div>

              <pre
                aria-label="文档预览"
                className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-code p-4 font-mono text-xs leading-relaxed text-slate-200"
              >
                {content}
              </pre>
            </>
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}
