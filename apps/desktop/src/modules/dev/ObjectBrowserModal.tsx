import { useEffect, useMemo, useState } from "react";
import { Code2, Copy, FileText, LayoutGrid, List, Search, Table2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import type { DbDatabaseNode, DbTableStructure } from "../../types/oxihelm";
import {
  OBJECT_FILTER_OPTIONS,
  OBJECT_TYPE_LABELS,
  buildBatchCopyText,
  buildBatchDefinitionText,
  buildObjectInventoryMarkdown,
  buildObjectSummary,
  collectObjects,
  filterObjects,
  objectIdentity,
} from "./objectBrowser";
import type {
  BrowserObjectItem,
  BrowserObjectType,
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
}

const TYPE_BADGE: Record<BrowserObjectType, string> = {
  TABLE: "bg-sky-500/15 text-sky-300",
  VIEW: "bg-violet-500/15 text-violet-300",
  FUNCTION: "bg-emerald-500/15 text-emerald-300",
  PROCEDURE: "bg-amber-500/15 text-amber-300",
  TRIGGER: "bg-orange-500/15 text-orange-300",
  SEQUENCE: "bg-teal-500/15 text-teal-300",
  EVENT: "bg-pink-500/15 text-pink-300",
  OTHER: "bg-slate-700/60 text-slate-300",
};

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
}: ObjectBrowserModalProps) {
  const dbName = database.trim() || schema.name;
  const [viewMode, setViewMode] = useState<ObjectViewMode>("list");
  const [typeFilter, setTypeFilter] = useState<ObjectTypeFilter>("ALL");
  const [keyword, setKeyword] = useState("");
  const [sortKey, setSortKey] = useState("name:asc");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const items = useMemo(() => collectObjects(schema, structures), [schema, structures]);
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

  const renderObject = (item: BrowserObjectItem, mode: ObjectViewMode) => {
    const key = objectIdentity(item);
    const isSelected = selected.has(key);
    const isActive = activeItem !== null && objectIdentity(activeItem) === key;
    const interactiveClass = `cursor-pointer transition-colors ${isActive ? "bg-accent-soft/70" : "hover:bg-elevated/60"}`;
    const badge = (
      <span
        className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${TYPE_BADGE[item.objectType]}`}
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
            </div>
          </div>
          {status && (
            <div role="status" className="text-2xs text-accent">
              {status}
            </div>
          )}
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

          <aside className="w-80 shrink-0 overflow-auto border-l border-slate-800 bg-panel/30">
            {activeItem ? (
              <div className="space-y-4 p-4">
                <div className="flex items-start gap-2">
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${TYPE_BADGE[activeItem.objectType]}`}
                  >
                    {OBJECT_TYPE_LABELS[activeItem.objectType]}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="break-all font-mono text-sm font-semibold text-slate-100">
                      {activeItem.name}
                    </div>
                    <div className="mt-0.5 text-2xs text-slate-500">
                      {activeItem.objectType}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 text-2xs">
                  <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-2">
                    <div className="text-slate-500">预估行数</div>
                    <div className="mt-0.5 font-mono text-slate-200">
                      {activeItem.rowEstimate ?? "—"}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-2">
                    <div className="text-slate-500">字段数</div>
                    <div className="mt-0.5 font-mono text-slate-200">
                      {activeItem.columns?.length ?? "—"}
                    </div>
                  </div>
                </div>

                <div className="text-xs">
                  <div className="text-slate-500">注释</div>
                  <div className="mt-1 text-slate-300">{activeItem.comment?.trim() || "暂无注释"}</div>
                </div>

                {isOpenable(activeItem) && onOpenTable && (
                  <button
                    type="button"
                    onClick={() => onOpenTable(activeItem.name)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent/50 bg-accent-soft px-3 py-1.5 text-2xs font-medium text-accent transition-colors hover:border-accent"
                  >
                    <Table2 className="h-3.5 w-3.5" />
                    打开表 / 视图
                  </button>
                )}

                {activeItem.columns && activeItem.columns.length > 0 && (
                  <section className="space-y-1.5">
                    <h4 className="text-2xs font-semibold text-slate-400">
                      字段 ({activeItem.columns.length})
                    </h4>
                    <div className="overflow-hidden rounded-lg border border-slate-800">
                      <table className="w-full text-left text-2xs">
                        <thead className="bg-elevated/60 text-slate-500">
                          <tr>
                            <th className="px-2 py-1 font-medium">名称</th>
                            <th className="px-2 py-1 font-medium">类型</th>
                            <th className="px-2 py-1 font-medium">约束</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800 text-slate-300">
                          {activeItem.columns.map((column) => (
                            <tr key={column.name}>
                              <td className="px-2 py-1 font-mono">{column.name}</td>
                              <td className="px-2 py-1 font-mono text-slate-400">
                                {column.dataType}
                              </td>
                              <td className="px-2 py-1 text-slate-500">
                                {column.isPrimaryKey ? "PK" : column.nullable ? "NULL" : "NOT NULL"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                {activeItem.indexes && activeItem.indexes.length > 0 && (
                  <section className="space-y-1.5">
                    <h4 className="text-2xs font-semibold text-slate-400">
                      索引 ({activeItem.indexes.length})
                    </h4>
                    <ul className="space-y-1">
                      {activeItem.indexes.map((index) => (
                        <li
                          key={index.name}
                          className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 text-2xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-slate-200">{index.name}</span>
                            <span className="shrink-0 text-slate-500">
                              {index.isPrimary ? "PRIMARY" : index.isUnique ? "UNIQUE" : "INDEX"}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono text-slate-500">
                            {index.columns.join(", ")}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {activeItem.foreignKeys && activeItem.foreignKeys.length > 0 && (
                  <section className="space-y-1.5">
                    <h4 className="text-2xs font-semibold text-slate-400">
                      外键 ({activeItem.foreignKeys.length})
                    </h4>
                    <ul className="space-y-1">
                      {activeItem.foreignKeys.map((fk) => (
                        <li
                          key={fk.name}
                          className="rounded-lg border border-slate-800 bg-panel px-2.5 py-1.5 font-mono text-2xs text-slate-300"
                        >
                          <div className="truncate">{fk.name}</div>
                          <div className="mt-0.5 text-slate-500">
                            {fk.columns.join(", ")} → {fk.referencedTable}(
                            {fk.referencedColumns.join(", ")})
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <section className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-2xs font-semibold text-slate-400">DDL / 定义摘要</h4>
                    {activeItem.ddl?.trim() && (
                      <button
                        type="button"
                        onClick={() => void copyToClipboard(activeItem.ddl ?? "", `「${activeItem.name}」定义`)}
                        className="flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 transition-colors hover:border-accent/60 hover:text-accent"
                      >
                        <Copy className="h-3 w-3" />
                        复制定义
                      </button>
                    )}
                  </div>
                  {activeItem.ddl?.trim() ? (
                    <pre className="max-h-64 overflow-auto rounded-lg border border-slate-800 bg-panel p-2.5 font-mono text-2xs leading-relaxed text-slate-200 whitespace-pre-wrap">
                      <code>{activeItem.ddl}</code>
                    </pre>
                  ) : (
                    <div className="rounded-lg border border-slate-800 bg-panel px-2.5 py-6 text-center text-2xs text-slate-500">
                      暂无定义文本
                    </div>
                  )}
                </section>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center px-6 text-center text-xs text-slate-500">
                单击左侧对象查看详情
              </div>
            )}
          </aside>
        </div>
      </div>
    </ModalBackdrop>
  );
}
