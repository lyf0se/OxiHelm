import { useState } from "react";
import { AlertTriangle, Check, FolderOpen, Import, Loader2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionKind, EnvironmentTag } from "../../types/oxihelm";
import type { ExternalImportPreview } from "../../types/connectionImport";

export interface ExternalConnectionImportModalProps {
  onClose: () => void;
  onRefreshConnections?: () => Promise<void> | void;
}

const FORMAT_LABEL: Record<string, string> = {
  dbeaver: "DBeaver",
  datagrip: "DataGrip（JetBrains）",
  navicat: "Navicat",
};

const ENV_OPTIONS: Array<{ value: EnvironmentTag; label: string }> = [
  { value: "dev", label: "dev（开发）" },
  { value: "test", label: "test（测试）" },
  { value: "staging", label: "staging（预发）" },
  { value: "prod", label: "prod（生产，写操作升格 L2）" },
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function kindLabel(kind: ConnectionKind): string {
  const map: Partial<Record<ConnectionKind, string>> = {
    mysql: "MySQL",
    mariadb: "MariaDB",
    postgres: "PostgreSQL",
    sqlite: "SQLite",
    redis: "Redis",
    mongodb: "MongoDB",
    clickhouse: "ClickHouse",
    sqlserver: "SQL Server",
    oracle: "Oracle",
  };
  return map[kind] ?? kind;
}

/**
 * 外部客户端配置导入弹窗（Navicat .ncx / DBeaver data-sources.json / DataGrip dataSources.xml）。
 *
 * 仅导入主机、端口、用户名、库名与类型等元数据；外部配置文件中的密码/密钥字段一律忽略，
 * 导入后由用户在连接编辑弹窗中单独录入凭据。
 */
export function ExternalConnectionImportModal({
  onClose,
  onRefreshConnections,
}: ExternalConnectionImportModalProps) {
  const [filePath, setFilePath] = useState("");
  const [preview, setPreview] = useState<ExternalImportPreview | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [env, setEnv] = useState<EnvironmentTag>("dev");
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const runPreview = async (targetPath: string) => {
    const path = targetPath.trim();
    if (!path) {
      setError("请先选择或输入外部客户端配置文件路径");
      return;
    }
    setParsing(true);
    setError(null);
    setResult(null);
    try {
      const res = await oxiBridge.previewExternalConnections(path);
      setPreview(res);
      setSelected(new Set(res.candidates.map((_, idx) => idx)));
    } catch (e) {
      setPreview(null);
      setSelected(new Set());
      setError(errorText(e));
    } finally {
      setParsing(false);
    }
  };

  const pickFile = async () => {
    const picked = await oxiBridge.pickOpenFile({
      title: "选择外部客户端配置文件",
      filterName: "Navicat (.ncx) / DBeaver (data-sources.json) / DataGrip (dataSources.xml)",
      filterSpec: "ncx,json,xml",
    });
    if (!picked) return;
    setFilePath(picked);
    await runPreview(picked);
  };

  const toggle = (idx: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const allSelected =
    Boolean(preview) && preview !== null && preview.candidates.length > 0 && selected.size === preview.candidates.length;

  const toggleAll = () => {
    if (!preview) return;
    setSelected(allSelected ? new Set() : new Set(preview.candidates.map((_, idx) => idx)));
  };

  const runImport = async () => {
    if (!preview || selected.size === 0) return;
    const candidates = preview.candidates.filter((_, idx) => selected.has(idx));
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const created = await oxiBridge.importExternalConnections({ candidates, env });
      setResult(
        `已导入 ${created.length} 个连接（${created.map((c) => c.name).join("、")}）。外部配置文件中的密码已忽略，请逐个编辑连接补充凭据。`,
      );
      await onRefreshConnections?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setImporting(false);
    }
  };

  const busy = parsing || importing;
  const selectedCount = preview ? selected.size : 0;

  return (
    <ModalBackdrop
      onClose={busy ? () => {} : onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-label="导入外部客户端连接配置"
        className="flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Import className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-slate-100">导入外部客户端配置</h3>
            <span className="rounded bg-elevated px-2 py-0.5 text-2xs text-slate-400">
              Navicat / DBeaver / DataGrip
            </span>
          </div>
          <button
            type="button"
            title="关闭"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4 text-xs">
          <div className="space-y-1">
            <span className="text-2xs text-slate-400">配置文件路径</span>
            <div className="flex gap-2">
              <input
                aria-label="外部配置文件路径"
                type="text"
                disabled={busy}
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                placeholder="Navicat .ncx / DBeaver data-sources.json / DataGrip dataSources.xml"
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void pickFile()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择文件
              </button>
              <button
                type="button"
                disabled={busy || !filePath.trim()}
                onClick={() => void runPreview(filePath)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
              >
                {parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                解析预览
              </button>
            </div>
            <p className="text-2xs text-slate-500">
              仅解析连接元数据；外部配置中的密码 / 密钥字段会被忽略，不会写入 OxiHelm 保险库。
            </p>
          </div>

          {error && (
            <div role="alert" className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-2xs text-red-300">
              {error}
            </div>
          )}

          {preview && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-elevated/30 px-3 py-2 text-2xs">
                <span className="text-slate-300">
                  识别格式：
                  <span className="font-semibold text-accent">
                    {FORMAT_LABEL[preview.format] ?? preview.format}
                  </span>
                  <span className="ml-2 text-slate-500">可导入 {preview.candidates.length} 条</span>
                </span>
                {preview.candidates.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleAll}
                    className="rounded border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                  >
                    {allSelected ? "取消全选" : "全选"}
                  </button>
                )}
              </div>

              {preview.warnings.length > 0 && (
                <div className="space-y-1 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-2xs text-amber-300">
                  {preview.warnings.map((w) => (
                    <div key={w} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {preview.candidates.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                  未解析到可导入的连接条目
                </div>
              ) : (
                <div className="overflow-auto rounded-xl border border-slate-800">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-elevated/90 text-2xs text-slate-300">
                      <tr>
                        <th className="border-b border-r border-slate-800 px-2 py-2 text-center">选</th>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">名称</th>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">类型</th>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">主机:端口</th>
                        <th className="border-b border-r border-slate-800 px-2.5 py-2">用户 / 库</th>
                        <th className="border-b border-slate-800 px-2.5 py-2">提示</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.candidates.map((c, idx) => (
                        <tr key={`${c.sourceFormat}-${c.name}-${idx}`} className="border-b border-slate-800/70">
                          <td className="border-r border-slate-800/70 px-2 py-2 text-center">
                            <input
                              type="checkbox"
                              aria-label={`选择连接 ${c.name}`}
                              checked={selected.has(idx)}
                              onChange={() => toggle(idx)}
                              className="h-3.5 w-3.5 accent-accent"
                            />
                          </td>
                          <td className="border-r border-slate-800/70 px-2.5 py-2 font-medium text-slate-100">
                            {c.name}
                            {c.sourceDetail && (
                              <span className="block max-w-56 truncate font-mono text-2xs text-slate-500">
                                {c.sourceDetail}
                              </span>
                            )}
                          </td>
                          <td className="border-r border-slate-800/70 px-2.5 py-2 text-emerald-400">
                            {kindLabel(c.kind)}
                          </td>
                          <td className="border-r border-slate-800/70 px-2.5 py-2 font-mono text-2xs text-slate-300">
                            {c.host}
                            {c.port > 0 ? `:${c.port}` : ""}
                          </td>
                          <td className="border-r border-slate-800/70 px-2.5 py-2 font-mono text-2xs text-slate-400">
                            {c.username || "-"} / {c.database || "-"}
                          </td>
                          <td className="px-2.5 py-2 text-2xs text-slate-500">
                            {[c.sslMode ? `SSL: ${c.sslMode}` : null, ...c.notices]
                              .filter(Boolean)
                              .join("；") || "-"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {result && (
            <div className="flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-2xs text-emerald-300">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{result}</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-800 px-5 py-3 text-xs">
          <label className="flex items-center gap-2 text-2xs text-slate-400">
            <span>导入环境</span>
            <select
              aria-label="导入连接环境标签"
              disabled={busy}
              value={env}
              onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
              className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent"
            >
              {ENV_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-slate-300 hover:bg-elevated disabled:opacity-50"
            >
              {result ? "完成" : "取消"}
            </button>
            <button
              type="button"
              disabled={busy || !preview || selectedCount === 0}
              onClick={() => void runImport()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Import className="h-3.5 w-3.5" />}
              <span>{importing ? "导入中..." : `导入所选（${selectedCount}）`}</span>
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
