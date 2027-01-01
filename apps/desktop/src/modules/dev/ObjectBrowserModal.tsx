import { useEffect, useMemo, useState } from "react";
import {
  Code2,
  Copy,
  Download,
  FileText,
  LayoutGrid,
  List,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import { supportsSqlExecution } from "../../lib/connectionCapabilities";
import type {
  ConnectionSummary,
  DbDatabaseNode,
  DbTableStructure,
  RiskAssessment,
  RiskAssessInput,
} from "../../types/oxihelm";
import { triggerDownload } from "./helpers";
import { ObjectBrowserDetail } from "./ObjectBrowserDetail";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import {
  OBJECT_FILTER_OPTIONS,
  OBJECT_TYPE_BADGE_CLASS,
  OBJECT_TYPE_LABELS,
  buildBatchCopyText,
  buildBatchDefinitionText,
  buildBatchSqlExport,
  buildBatchSqlExportFilename,
  buildObjectInventoryMarkdown,
  buildObjectSummary,
  collectObjects,
  filterObjects,
  objectIdentity,
  planBatchDrop,
} from "./objectBrowser";
import type {
  BatchDropStatement,
  BrowserObjectItem,
  ObjectSortBy,
  ObjectSortDirection,
  ObjectTypeFilter,
  ObjectViewMode,
} from "./objectBrowser";

export interface ObjectBrowserModalProps {
  connName: string;
  database: string;
  schema: DbDatabaseNode;
  structures?: DbTableStructure[];
  /** 结构读取失败的对象明细（显式展示告警，不静默吞错）。 */
  structureErrors?: { name: string; error: string }[];
  onClose: () => void;
  onOpenTable?: (name: string) => void;
  onCopyText?: (text: string, label: string) => Promise<void>;
  /** 当前连接（批量删除 / 导出 SQL 需要；缺省时批量删除按钮禁用）。 */
  connection?: ConnectionSummary;
  /** 复用工作台风控确认弹窗（批量删除逐对象执行前一次性评估）。 */
  onRequestRisk?: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (phrase?: string) => Promise<void>,
  ) => void;
}

const SORT_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
  sortBy: ObjectSortBy;
  sortDirection: ObjectSortDirection;
}> = [
  { value: "name:asc", label: "名称升序", sortBy: "name", sortDirection: "asc" },
  { value: "name:desc", label: "名称降序", sortBy: "name", sortDirection: "desc" },
  { value: "rows:desc", label: "行数降序", sortBy: "rows", sortDirection: "desc" },
  { value: "rows:asc", label: "行数升序", sortBy: "rows", sortDirection: "asc" },
];

const TOOL_BAR_BUTTON =
  "flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs font-medium text-slate-300 transition-colors hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40";

function filterCount(filter: ObjectTypeFilter, summary: ReturnType<typeof buildObjectSummary>) {
  if (filter === "ALL") return summary.total;
  if (filter === "ROUTINE") return summary.routines;
  return summary.byType[filter];
}

function isOpenable(item: BrowserObjectItem): boolean {
  return item.objectType === "TABLE" || item.objectType === "VIEW";
}

/**
 * 对象浏览器弹窗：列表 / 网格视图、类型筛选、搜索排序、多选批量只读复制与右侧对象详情。
 * 全程只读，不执行 SQL 或任何写操作。
 */
export function ObjectBrowserModal({
  connName,
  database,
  schema,
  structures,
  structureErrors = [],
  onClose,
  onOpenTable,
  onCopyText,
  connection,
  onRequestRisk,
}: ObjectBrowserModalProps) {
  const dbName = database.trim() || schema.name;
  const [viewMode, setViewMode] = useState<ObjectViewMode>("list");
  const [typeFilter, setTypeFilter] = useState<ObjectTypeFilter>("ALL");
  const [keyword, setKeyword] = useState("");
  const [sortKey, setSortKey] = useState("name:asc");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const items = useMemo(
    () =>
      collectObjects(schema, structures).filter((item) => !hiddenKeys.has(objectIdentity(item))),
    [schema, structures, hiddenKeys],
  );
  const summary = useMemo(() => buildObjectSummary(items), [items]);
  const activeSort = SORT_OPTIONS.find((option) => option.value === sortKey) ?? SORT_OPTIONS[0];
  const visibleItems = useMemo(
    () =>
      filterObjects(items, {
        type: typeFilter,
        keyword,
        sortBy: activeSort.sortBy,
        sortDirection: activeSort.sortDirection,
      }),
    [items, typeFilter, keyword, activeSort.sortBy, activeSort.sortDirection],
  );
  const activeItem =
    (activeKey !== null
      ? visibleItems.find((item) => objectIdentity(item) === activeKey)
      : null) ??
    visibleItems.find(isOpenable) ??
    visibleItems[0] ??
    null;
  const visibleKeys = visibleItems.map(objectIdentity);
  const allVisibleSelected = visibleKeys.length > 0 && visibleKeys.every((key) => selected.has(key));
  const selectedItems = items.filter((item) => selected.has(objectIdentity(item)));
  const hasDefinition = selectedItems.some((item) => Boolean(item.ddl?.trim()));

  const toggleSelect = (key: string) => {
    setStatus(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setStatus(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const key of visibleKeys) next.delete(key);
      } else {
        for (const key of visibleKeys) next.add(key);
      }
      return next;
    });
  };

  const copyToClipboard = async (text: string, label: string) => {
    if (!text) {
      setStatus("所选内容为空，无需复制");
      return;
    }
    try {
      if (onCopyText) {
        await onCopyText(text, label);
      } else {
        await navigator.clipboard.writeText(text);
      }
      setStatus(`已复制${label}`);
    } catch {
      setStatus(`复制${label}失败`);
    }
  };

  const handleOpenTable = (item: BrowserObjectItem) => {
    if (isOpenable(item)) onOpenTable?.(item.name);
  };

  const sqlCapable = connection ? supportsSqlExecution(connection.kind) : false;
  const readOnly = Boolean(connection?.readOnly);
  const canBatchDelete = Boolean(connection && onRequestRisk && sqlCapable);

  const handleExportSql = () => {
    const targets = selectedItems.length > 0 ? selectedItems : visibleItems;
    if (targets.length === 0) {
      setStatus("当前没有可导出的对象");
      return;
    }
    const filename = buildBatchSqlExportFilename(connName, dbName);
    triggerDownload(filename, buildBatchSqlExport(targets), "text/plain;charset=utf-8");
    setStatus(`已导出 SQL 文件：${filename}（${targets.length} 个对象）`);
  };

  const handleBatchDelete = async () => {
    if (!connection || !onRequestRisk || deleting) return;
    if (readOnly) {
      setStatus("当前连接已开启只读模式，禁止批量删除对象");
      return;
    }
    if (selectedItems.length === 0) {
      setStatus("请先勾选需要删除的对象");
      return;
    }
    const plan = planBatchDrop(connection.kind, dbName, selectedItems);
    if (plan.statements.length === 0) {
      setStatus(plan.skipped.map((item) => `${item.name}：${item.reason}`).join("；"));
      return;
    }
    const combinedSql = plan.statements.map((stmt) => stmt.sql).join("\n");
    const req: RiskAssessInput = {
      domain: "sql",
      command: combinedSql,
      env: connection.env,
      targetName: connection.name,
    };

    const runDeletes = async (confirmed: boolean, phrase?: string) => {
      setDeleting(true);
      setStatus(null);
      const succeeded: BatchDropStatement[] = [];
      const failed: string[] = [];
      // 逐对象执行：单个对象失败仅记录并继续，不中断其余对象删除
      for (const stmt of plan.statements) {
        try {
          await oxiBridge.dbExecuteQuery({
            connectionId: connection.id,
            database: dbName || null,
            sql: stmt.sql,
            confirmed,
            confirmPhrase: phrase ?? null,
          });
          succeeded.push(stmt);
        } catch (err) {
          failed.push(`${stmt.name}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
      setHiddenKeys((prev) => {
        const next = new Set(prev);
        for (const stmt of succeeded) next.add(stmt.key);
        return next;
      });
      setSelected((prev) => {
        const next = new Set(prev);
        for (const stmt of succeeded) next.delete(stmt.key);
        return next;
      });
      setDeleting(false);
      const skippedText = plan.skipped.length > 0 ? `，跳过 ${plan.skipped.length} 个不支持对象` : "";
      const failText = failed.length > 0 ? `（失败：${failed.join("；")}）` : "";
      setStatus(
        `批量删除完成：成功 ${succeeded.length}，失败 ${failed.length}${skippedText}${failText}`,
      );
    };

    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      if (assessment.requiresConfirmation) {
        onRequestRisk(req, assessment, (phrase) => runDeletes(true, phrase));
      } else {
        await runDeletes(false);
      }
    } catch (err) {
      setStatus(`批量删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const renderObject = (item: BrowserObjectItem, mode: ObjectViewMode) => {
    const key = objectIdentity(item);
    const isSelected = selected.has(key);
    const isActive = activeItem !== null && objectIdentity(activeItem) === key;
    const interactiveClass = `cursor-pointer transition-colors ${isActive ? "bg-accent-soft/70" : "hover:bg-elevated/60"}`;
    const badge = (
      <span
        className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${OBJECT_TYPE_BADGE_CLASS[item.objectType]}`}
      >
        {OBJECT_TYPE_LABELS[item.objectType]}
      </span>
    );
    const checkbox = (
      <input
        type="checkbox"
        aria-label={`选择 ${item.name}`}
        checked={isSelected}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onChange={() => toggleSelect(key)}
        className="h-3.5 w-3.5 shrink-0 accent-accent"
      />
    );

    if (mode === "grid") {
      return (
        <div
          key={key}
          data-testid={`object-card-${key}`}
          onClick={() => setActiveKey(key)}
          onDoubleClick={() => handleOpenTable(item)}
          className={`flex flex-col gap-2 rounded-xl border p-3 ${isActive ? "border-accent/60" : "border-slate-800"} ${interactiveClass}`}
        >
          <div className="flex items-center gap-2">
            {checkbox}
            {badge}
            <span className="truncate font-mono text-xs font-medium text-slate-100">
              {item.name}
            </span>
          </div>
          <p className="line-clamp-2 min-h-4 text-2xs text-slate-400">
            {item.comment?.trim() || "暂无注释"}
          </p>
          <div className="flex items-center gap-3 font-mono text-2xs text-slate-500">
            <span>{item.rowEstimate !== null && item.rowEstimate !== undefined ? `约 ${item.rowEstimate} 行` : "行数 —"}</span>
            <span>{item.columns ? `${item.columns.length} 字段` : "字段 —"}</span>
          </div>
        </div>
      );
    }

    return (
      <div
        key={key}
        data-testid={`object-row-${key}`}
        onClick={() => setActiveKey(key)}
        onDoubleClick={() => handleOpenTable(item)}
        className={`flex items-center gap-3 border-b border-slate-800 px-4 py-2 text-xs ${interactiveClass}`}
      >
        {checkbox}
        {badge}
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-slate-100">
          {item.name}
        </span>
        <span className="max-w-[28%] truncate text-slate-500">{item.comment?.trim() || "—"}</span>
        <span className="w-16 shrink-0 text-right font-mono text-slate-400">
          {item.rowEstimate ?? "—"}
        </span>
      </div>
    );
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="对象浏览器"
        className="flex max-h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <Table2 className="h-4 w-4 shrink-0 text-accent" />
            <h3 className="shrink-0 text-sm font-semibold text-slate-100">对象浏览器</h3>
            <span className="shrink-0 rounded bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {connName} / {dbName}
            </span>
            <span className="shrink-0 rounded bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent">
              共 {summary.total} 个对象
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭对象浏览器"
            title="关闭"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="shrink-0 space-y-2.5 border-b border-slate-800 bg-panel/40 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {OBJECT_FILTER_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={typeFilter === option.value}
                onClick={() => setTypeFilter(option.value)}
                className={`rounded-md border px-2.5 py-1 text-2xs font-medium transition-colors ${
                  typeFilter === option.value
                    ? "border-accent/60 bg-accent-soft text-accent"
                    : "border-slate-700 bg-panel text-slate-400 hover:text-slate-200"
                }`}
              >
                {option.label} {filterCount(option.value, summary)}
              </button>
            ))}
            <div className="ml-auto flex items-center gap-2">
              <label className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-slate-500" />
                <input
                  type="search"
                  aria-label="搜索对象名称或注释"
                  placeholder="搜索名称 / 注释"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  className="w-48 rounded-md border border-slate-700 bg-panel py-1 pl-7 pr-2 text-2xs text-slate-200 placeholder:text-slate-500 focus:border-accent focus:outline-none"
                />
              </label>
              <select
                aria-label="排序方式"
                value={sortKey}
                onChange={(event) => setSortKey(event.target.value)}
                className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 focus:border-accent focus:outline-none"
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <div className="flex rounded-md border border-slate-700 bg-panel p-0.5">
                <button
                  type="button"
                  aria-label="列表视图"
                  aria-pressed={viewMode === "list"}
                  onClick={() => setViewMode("list")}
                  className={`rounded p-1 transition-colors ${viewMode === "list" ? "bg-accent-soft text-accent" : "text-slate-400 hover:text-slate-200"}`}
                >
                  <List className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="网格视图"
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setViewMode("grid")}
                  className={`rounded p-1 transition-colors ${viewMode === "grid" ? "bg-accent-soft text-accent" : "text-slate-400 hover:text-slate-200"}`}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-2xs text-slate-300">
              <input
                type="checkbox"
                aria-label="全选当前筛选结果"
                checked={allVisibleSelected}
                disabled={visibleKeys.length === 0}
                onChange={toggleSelectAll}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span>全选当前筛选结果</span>
            </label>
            <span className="text-2xs text-slate-500">
              已选 {selectedItems.length} / 当前 {visibleItems.length}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={selectedItems.length === 0}
                onClick={() => void copyToClipboard(buildBatchCopyText(selectedItems), "选中对象名称")}
                className={TOOL_BAR_BUTTON}
              >
                <Copy className="h-3 w-3" />
                复制选中名称
              </button>
              <button
                type="button"
                disabled={!hasDefinition}
                onClick={() => void copyToClipboard(buildBatchDefinitionText(selectedItems), "选中对象定义")}
                className={TOOL_BAR_BUTTON}
              >
                <Code2 className="h-3 w-3" />
                复制选中定义
              </button>
              <button
                type="button"
                disabled={visibleItems.length === 0}
                onClick={() =>
                  void copyToClipboard(
                    buildObjectInventoryMarkdown(
                      selectedItems.length > 0 ? selectedItems : visibleItems,
                      { connName, database: dbName },
                    ),
                    "对象清单（Markdown）",
                  )
                }
                className={TOOL_BAR_BUTTON}
              >
                <FileText className="h-3 w-3" />
                导出 Markdown 清单
              </button>
              <button
                type="button"
                disabled={visibleItems.length === 0 && selectedItems.length === 0}
                onClick={handleExportSql}
                className={TOOL_BAR_BUTTON}
              >
                <Download className="h-3 w-3" />
                导出 SQL 文件
              </button>
              {connection && (
                <button
                  type="button"
                  disabled={
                    selectedItems.length === 0 ||
                    deleting ||
                    readOnly ||
                    !canBatchDelete
                  }
                  title={
                    readOnly
                      ? READ_ONLY_TOOLTIP
                      : !sqlCapable
                        ? "当前引擎不支持 SQL 删除对象"
                        : "按对象逐个 DROP；单个失败不中断其余对象（需经 L1/L2 风控确认）"
                  }
                  onClick={() => void handleBatchDelete()}
                  className="flex items-center gap-1 rounded-md border border-red-500/45 bg-red-500/10 px-2 py-1 text-2xs font-medium text-red-300 transition-colors hover:border-red-400 hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                  删除选中对象
                </button>
              )}
            </div>
          </div>
          {deleting ? (
            <div role="status" className="text-2xs text-amber-300">
              正在逐个删除选中对象（单对象失败不中断其余对象）...
            </div>
          ) : status ? (
            <div role="status" className="text-2xs text-accent">
              {status}
            </div>
          ) : null}
          {structureErrors.length > 0 && (
            <div
              role="alert"
              className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-300"
            >
              {structureErrors.length} 个对象结构读取失败（字段/索引/DDL 可能不完整）：
              {structureErrors
                .slice(0, 5)
                .map((item) => item.name)
                .join("、")}
              {structureErrors.length > 5 ? " 等" : ""}
              <span className="ml-1 text-slate-400">（{structureErrors[0]?.error}）</span>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1">
          <div className="min-w-0 flex-1 overflow-auto">
            {visibleItems.length === 0 ? (
              <div className="flex h-full items-center justify-center px-6 text-center text-xs text-slate-500">
                没有符合条件的对象，可调整类型筛选或搜索关键字
              </div>
            ) : viewMode === "grid" ? (
              <div className="grid grid-cols-2 gap-3 p-4 xl:grid-cols-3">
                {visibleItems.map((item) => renderObject(item, "grid"))}
              </div>
            ) : (
              <div>
                {visibleItems.map((item) => renderObject(item, "list"))}
              </div>
            )}
          </div>

          <ObjectBrowserDetail
            activeItem={activeItem}
            onOpenTable={onOpenTable}
            onCopyDefinition={(item) =>
              void copyToClipboard(item.ddl ?? "", `「${item.name}」定义`)
            }
          />
        </div>
      </div>
    </ModalBackdrop>
  );
}
