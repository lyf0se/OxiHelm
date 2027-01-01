import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  FileText,
  Loader2,
  NotebookPen,
  RefreshCw,
  X,
} from "lucide-react";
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
  docNoteKey,
  downloadDocFile,
  isViewStructure,
  objectTypeLabel,
} from "./databaseDocs";
import type { DatabaseDocFormat } from "./databaseDocs";
import {
  loadDatabaseDocNotes,
  saveDatabaseDocNote,
  type DatabaseDocNotes,
} from "./databaseDocNotes";
import { DatabaseDocsNotesPanel } from "./DatabaseDocsNotesPanel";
import type { DbDocsLoadFailure } from "../../types/dbDocs";
import type { ConnectionSummary, DbObjectNode, DbTableStructure } from "../../types/oxihelm";

export interface DatabaseDocsModalProps {
  connection: ConnectionSummary;
  database: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

/**
 * 数据库文档 / 数据字典一键生成弹窗：
 * - 经内核 `db_database_docs` 并发读取全部表/视图结构与例程/触发器/序列/事件对象（单次 IPC，失败项显式降级）；
 * - 纯前端生成 Markdown / HTML / DBML 三种格式，HTML 采用沙箱 iframe 内嵌预览（可切换源码）；
 * - 支持对象备注编辑（本地持久化并入导出），全程只读。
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
  const [objects, setObjects] = useState<DbObjectNode[]>([]);
  const [viewNames, setViewNames] = useState<string[]>([]);
  const [failedObjects, setFailedObjects] = useState<DbDocsLoadFailure[]>([]);
  const [notes, setNotes] = useState<DatabaseDocNotes>({});
  const [notesOpen, setNotesOpen] = useState(false);
  const [htmlSourceView, setHtmlSourceView] = useState(false);
  const [loading, setLoading] = useState(true);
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
    setFailedObjects([]);
    try {
      const result = await oxiBridge.dbDatabaseDocs({
        connectionId: connection.id,
        database: effectiveDb || null,
        includeObjects: true,
      });
      if (!disposedRef.current) {
        setStructures(result.tables ?? []);
        setObjects(result.objects ?? []);
        setViewNames(result.views ?? []);
        setFailedObjects(result.failed ?? []);
        setNotes(loadDatabaseDocNotes(connection.id, effectiveDb));
      }
    } catch (err) {
      if (!disposedRef.current) {
          setStructures([]);
        setObjects([]);
        setViewNames([]);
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
    const options = { objects, notes, viewNames };
    if (format === "html") return buildHtmlDocs(connection.name, effectiveDb, structures, options);
    if (format === "dbml") return buildDbmlDocs(effectiveDb, structures, options);
    return buildMarkdownDocs(connection.name, effectiveDb, structures, options);
  }, [format, connection.name, effectiveDb, structures, objects, notes, viewNames]);

  const viewCount = useMemo(() => {
    const namedViews = new Set(viewNames.map((name) => name.toLowerCase()));
    return structures.filter((s) => isViewStructure(s) || namedViews.has(s.table.toLowerCase()))
      .length;
  }, [structures, viewNames]);
  const tableCount = structures.length - viewCount;
  const noteTargets = useMemo(() => {
    const namedViews = new Set(viewNames.map((name) => name.toLowerCase()));
    const targets: Array<{ key: string; label: string }> = [];
    for (const structure of structures) {
      const isView = isViewStructure(structure) || namedViews.has(structure.table.toLowerCase());
      targets.push({
        key: docNoteKey(isView ? "view" : "table", structure.table),
        label: isView ? `视图 ${structure.table}` : structure.table,
      });
    }
    for (const object of objects) {
      targets.push({
        key: docNoteKey("object", object.name, object.objectType),
        label: `${objectTypeLabel(object.objectType)} ${object.name}`,
      });
    }
    return targets;
  }, [structures, objects, viewNames]);
  const filename = buildDatabaseDocFilename(connection.name, effectiveDb, format);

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

  const handleNoteChange = (noteKey: string, note: string) => {
    const next = saveDatabaseDocNote(connection.id, effectiveDb, noteKey, note);
    setNotes({ ...next });
    const label = noteTargets.find((target) => target.key === noteKey)?.label ?? noteKey;
    onNotify(note.trim() ? `已保存「${label}」备注` : `已清空「${label}」备注`);
  };

  const showHtmlPreview = format === "html" && !htmlSourceView;

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="数据库文档"
        className={`flex h-[88vh] w-[94vw] ${notesOpen ? "max-w-[1480px]" : "max-w-[1280px]"} flex-col overflow-hidden rounded-2xl border border-slate-800 bg-panel shadow-2xl`}
      >
        {/* 顶栏：格式切换、备注、下载与复制 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/55 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <FileText className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold text-slate-100">数据库文档</h2>
            <span className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 font-mono text-2xs text-slate-300">
              {connection.name} · {effectiveDb || "default"}
            </span>
            <span className="rounded-md bg-accent-soft px-2 py-0.5 font-mono text-2xs text-accent">
              {tableCount} 表
            </span>
            {viewCount > 0 && (
              <span className="rounded-md bg-violet-500/15 px-2 py-0.5 font-mono text-2xs text-violet-300">
                {viewCount} 视图
              </span>
            )}
            {objects.length > 0 && (
              <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 font-mono text-2xs text-emerald-300">
                {objects.length} 对象
              </span>
            )}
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

            {format === "html" && (
              <div
                role="group"
                aria-label="HTML 视图模式"
                className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={!htmlSourceView}
                  onClick={() => setHtmlSourceView(false)}
                  className={`rounded-md px-2 py-1 text-2xs font-semibold ${
                    !htmlSourceView ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated"
                  }`}
                >
                  内嵌预览
                </button>
                <button
                  type="button"
                  aria-pressed={htmlSourceView}
                  onClick={() => setHtmlSourceView(true)}
                  className={`rounded-md px-2 py-1 text-2xs font-semibold ${
                    htmlSourceView ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated"
                  }`}
                >
                  源码
                </button>
              </div>
            )}

            <button
              type="button"
              disabled={loading}
              aria-pressed={notesOpen}
              onClick={() => setNotesOpen((open) => !open)}
              title="编辑对象备注（并入导出文档）"
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-2xs ${
                notesOpen
                  ? "border-accent/60 bg-accent-soft text-accent"
                  : "border-slate-700 bg-panel text-slate-300 hover:bg-elevated"
              } disabled:opacity-50`}
            >
              <NotebookPen className="h-3 w-3" />
              备注
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAll()}
              title="重新读取表/视图结构与对象元数据"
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
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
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

        {/* 主预览区 + 可选备注编辑侧栏 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4">
            {loading ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin text-accent" />
                <span>正在并发读取表 / 视图结构与对象元数据...</span>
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
                {failedObjects.length > 0 && (
                  <div
                    role="status"
                    className="mb-3 flex shrink-0 items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="break-all">
                      {failedObjects.length} 张表结构读取失败已跳过：
                      {failedObjects.slice(0, 8).map((item) => item.name).join("、")}
                      {failedObjects.length > 8 ? " 等" : ""}（其余 {structures.length} 张表可正常生成文档）
                      {failedObjects[0]?.error ? `（${failedObjects[0].error}）` : ""}
                    </span>
                  </div>
                )}

                <div className="flex shrink-0 items-center justify-between gap-2 pb-2 text-2xs text-slate-400">
                  <span className="truncate font-mono text-slate-300">{filename}</span>
                  <span>
                    {format === "html"
                      ? showHtmlPreview
                        ? "HTML 内嵌预览（沙箱 iframe，禁用脚本；严格转义防 XSS）"
                        : "HTML 源码预览（自包含单文件，内联样式与目录）"
                      : format === "dbml"
                        ? "DBML 源码预览（含视图标记、外键推导的 Ref 关系与对象注释）"
                        : "Markdown 源码预览（含表/视图/对象/备注）"}
                    {" · "}
                    {content.length} 字符
                  </span>
                </div>

                {showHtmlPreview ? (
                  <iframe
                    title="HTML 文档预览"
                    sandbox=""
                    srcDoc={content}
                    className="min-h-0 flex-1 rounded-xl border border-slate-800 bg-code"
                  />
                ) : (
                  <pre
                    aria-label="文档预览"
                    className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-code p-4 font-mono text-xs leading-relaxed text-slate-200"
                  >
                    {content}
                  </pre>
                )}
              </>
            )}
          </div>

          {notesOpen && !loading && !error && (
            <DatabaseDocsNotesPanel
              targets={noteTargets}
              notes={notes}
              onChange={handleNoteChange}
              onClose={() => setNotesOpen(false)}
            />
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}
