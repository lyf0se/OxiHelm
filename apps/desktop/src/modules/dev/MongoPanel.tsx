import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Braces,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Edit3,
  FileJson,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { blockReadOnlyWrite, isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";
import { formatCompactServerVersion } from "./helpers";
import { MongoAdminTools } from "./MongoAdminTools";
import type {
  ConnectionSummary,
  DbSchemaTree,
  DbTableStructure,
  DbTestResult,
  MongoQueryResult,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";
/** 生成与 Rust 端 `mongodb_driver::build_mongo_risk_command` 一致的风控伪 SQL 命令。 */
export function buildMongoRiskCommand(
  op: "insert" | "update" | "delete",
  database: string,
  collection: string,
  filterJson?: string,
): string {
  const target = `${database.trim()}.${collection.trim()}`;
  if (op === "insert") {
    return `INSERT INTO ${target} (doc) VALUES ('mongo_document')`;
  }
  let hasFilter = false;
  if (filterJson) {
    try {
      const parsed = JSON.parse(filterJson);
      hasFilter = Boolean(parsed && typeof parsed === "object" && Object.keys(parsed).length > 0);
    } catch {
      hasFilter = false;
    }
  }
  if (op === "update") {
    return hasFilter
      ? `UPDATE ${target} SET doc = 'mongo_doc' WHERE _id = 'filter'`
      : `UPDATE ${target} SET doc = 'mongo_doc'`;
  }
  return hasFilter
    ? `DELETE FROM ${target} WHERE _id = 'filter'`
    : `DELETE FROM ${target}`;
}
/** 从文档对象中提取 `_id` 定位 Filter JSON 字符串。 */
export function extractDocIdFilter(doc: Record<string, unknown>): string {
  if ("_id" in doc) {
    return JSON.stringify({ _id: doc._id });
  }
  return JSON.stringify(doc);
}
/** 将文档 `_id` 格式化为简洁可读文本（兼容 Extended JSON `{$oid}`）。 */
export function formatMongoId(idVal: unknown): string {
  if (idVal === null || idVal === undefined) return "(无 _id)";
  if (typeof idVal === "object" && "$oid" in (idVal as Record<string, unknown>)) {
    return String((idVal as Record<string, unknown>).$oid);
  }
  if (typeof idVal === "object") return JSON.stringify(idVal);
  return String(idVal);
}

function formatTableCell(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if ("$oid" in obj) return String(obj.$oid);
    if ("$date" in obj) return String(obj.$date);
    return JSON.stringify(val);
  }
  return String(val);
}

interface DocEditorModalState {
  mode: "insert" | "edit";
  filterJson?: string;
  jsonText: string;
}

export interface MongoPanelProps {
  connection: ConnectionSummary;
  schema: DbSchemaTree | null;
  testInfo: DbTestResult | null;
  testing: boolean;
  selectedTarget: { database: string; collection: string } | null;
  onSelectTarget: (target: { database: string; collection: string }) => void;
  onReconnect: (conn: ConnectionSummary) => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
  onNotify: (msg: string) => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
}

/**
 * MongoDB 专属文档工作台：
 * - 数据库/集合切换、Filter / Sort JSON 分页查询、JSON 卡片与表格双视图；
 * - 支持文档新增、编辑替换与删除，全部写操作强制走 OxiHelm 统一风控弹窗；
 * - 支持一键查看集合采样字段分布与真实索引元数据。
 */
export function MongoPanel({
  connection,
  schema,
  testInfo,
  testing,
  selectedTarget,
  onSelectTarget,
  onReconnect,
  onCopyText,
  onNotify,
  onRequestRisk,
}: MongoPanelProps) {
  const [filterJson, setFilterJson] = useState("{}");
  const [sortJson, setSortJson] = useState('{"_id": -1}');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [viewMode, setViewMode] = useState<"cards" | "table" | "structure">("cards");

  const [queryResult, setQueryResult] = useState<MongoQueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [structure, setStructure] = useState<DbTableStructure | null>(null);
  const [loadingStructure, setLoadingStructure] = useState(false);

  const [editorModal, setEditorModal] = useState<DocEditorModalState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 自动回落首个含集合的数据库，方便开箱即查
  const databases = schema?.databases ?? [];
  const activeDb =
    selectedTarget?.database ||
    databases.find((d) => d.tables.length > 0)?.name ||
    connection.database ||
    databases[0]?.name ||
    "";
  const activeDbNode = databases.find((d) => d.name === activeDb) ?? null;
  const collections = activeDbNode?.tables ?? [];
  const activeColl = selectedTarget?.collection || collections[0]?.name || "";
  const readOnly = isReadOnlyConnection(connection);

  const runQuery = useCallback(
    async (
      dbName: string,
      collName: string,
      opts?: { nextPage?: number; nextPageSize?: number; nextFilter?: string; nextSort?: string },
    ) => {
      if (!dbName.trim() || !collName.trim()) return;
      const targetPage = opts?.nextPage ?? page;
      const targetSize = opts?.nextPageSize ?? pageSize;
      const targetFilter = (opts?.nextFilter ?? filterJson).trim() || "{}";
      const targetSort = (opts?.nextSort ?? sortJson).trim() || "{}";

      setLoading(true);
      setError(null);
      try {
        const res = await oxiBridge.mongoQueryDocuments({
          connectionId: connection.id,
          database: dbName,
          collection: collName,
          filterJson: targetFilter,
          sortJson: targetSort,
          page: targetPage,
          pageSize: targetSize,
        });
        setQueryResult(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [connection.id, filterJson, sortJson, page, pageSize],
  );

  const loadStructure = useCallback(
    async (dbName: string, collName: string) => {
      if (!dbName.trim() || !collName.trim()) return;
      setLoadingStructure(true);
      setError(null);
      try {
        const st = await oxiBridge.dbTableStructure(connection.id, dbName, collName);
        setStructure(st);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingStructure(false);
      }
    },
    [connection.id],
  );

  // 切换连接或集合时自动加载第一页文档
  useEffect(() => {
    if (!activeDb || !activeColl) return;
    setPage(1);
    setStructure(null);
    if (viewMode === "structure") {
      void loadStructure(activeDb, activeColl);
    } else {
      void runQuery(activeDb, activeColl, { nextPage: 1 });
    }
    // 仅在切换连接或目标集合时自动触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id, activeDb, activeColl]);

  const totalPages = useMemo(() => {
    if (!queryResult || queryResult.pageSize <= 0) return 1;
    return Math.max(1, Math.ceil(queryResult.totalCount / queryResult.pageSize));
  }, [queryResult]);

  const handleRequestMutation = async (
    op: "insert" | "update" | "delete",
    filterStr: string | undefined,
    exec: (confirmed: boolean, confirmPhrase?: string) => Promise<void>,
  ) => {
    if (blockReadOnlyWrite(connection, "MongoDB 写入", onNotify)) return;
    const riskCmd = buildMongoRiskCommand(op, activeDb, activeColl, filterStr);
    const req: RiskAssessInput = {
      domain: "sql",
      command: riskCmd,
      env: connection.env,
      targetName: connection.name,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      onRequestRisk(req, assessment, (phrase) => exec(true, phrase));
      return;
    }
    await exec(false);
  };

  const handleSubmitDocEditor = async () => {
    if (!editorModal || !activeDb || !activeColl) return;
    try {
      const parsed = JSON.parse(editorModal.jsonText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setEditorError("文档必须是一个合法的 JSON 对象（例如 {\"name\": \"demo\"}）");
        return;
      }
    } catch (err) {
      setEditorError(`JSON 语法错误：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setEditorError(null);

    const payload = editorModal;
    await handleRequestMutation(
      payload.mode === "insert" ? "insert" : "update",
      payload.filterJson,
      async (confirmed, confirmPhrase) => {
        setSubmitting(true);
        try {
          const res =
            payload.mode === "insert"
              ? await oxiBridge.mongoInsertDocument({
                  connectionId: connection.id,
                  database: activeDb,
                  collection: activeColl,
                  documentJson: payload.jsonText,
                  confirmed,
                  confirmPhrase: confirmPhrase ?? null,
                })
              : await oxiBridge.mongoUpdateDocument({
                  connectionId: connection.id,
                  database: activeDb,
                  collection: activeColl,
                  filterJson: payload.filterJson ?? "{}",
                  updateJson: payload.jsonText,
                  confirmed,
                  confirmPhrase: confirmPhrase ?? null,
                });
          onNotify(res.message);
          setEditorModal(null);
          await runQuery(activeDb, activeColl);
        } catch (err) {
          setEditorError(err instanceof Error ? err.message : String(err));
        } finally {
          setSubmitting(false);
        }
      },
    );
  };

  const handleDeleteDoc = async (doc: Record<string, unknown>) => {
    if (!activeDb || !activeColl) return;
    const filterStr = extractDocIdFilter(doc);
    await handleRequestMutation("delete", filterStr, async (confirmed, confirmPhrase) => {
      try {
        const res = await oxiBridge.mongoDeleteDocument({
          connectionId: connection.id,
          database: activeDb,
          collection: activeColl,
          filterJson: filterStr,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        onNotify(res.message);
        await runQuery(activeDb, activeColl);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部连接与集合上下文栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/45 px-3 py-2 text-2xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500/15 px-2 py-0.5 font-mono font-semibold text-emerald-400">
            <Braces className="h-3.5 w-3.5" />
            MongoDB
          </span>
          <span className="font-semibold text-slate-100">{connection.name}</span>
          {testInfo?.ok && (
            <span
              title={testInfo.serverVersion}
              className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-2xs font-semibold text-accent"
            >
              {formatCompactServerVersion(testInfo.serverVersion)}
            </span>
          )}

          {databases.length > 0 && (
            <select
              aria-label="选择 MongoDB 数据库"
              value={activeDb}
              onChange={(e) => {
                const nextDb = e.target.value;
                const nextColls = databases.find((d) => d.name === nextDb)?.tables ?? [];
                onSelectTarget({ database: nextDb, collection: nextColls[0]?.name ?? "" });
              }}
              className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            >
              {databases.map((d) => (
                <option key={d.name} value={d.name}>
                  {d.name}
                </option>
              ))}
            </select>
          )}

          {collections.length > 0 && (
            <select
              aria-label="选择 MongoDB 集合"
              value={activeColl}
              onChange={(e) => onSelectTarget({ database: activeDb, collection: e.target.value })}
              className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            >
              {collections.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                  {typeof c.rowEstimate === "number" ? ` (~${c.rowEstimate})` : ""}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-700 bg-panel">
            <button
              type="button"
              onClick={() => setViewMode("cards")}
              className={`inline-flex items-center gap-1 px-2 py-1 text-2xs font-medium ${viewMode === "cards" ? "bg-accent-soft text-accent" : "text-slate-400 hover:text-slate-200"}`}
            >
              <FileJson className="h-3 w-3" />
              文档卡片
            </button>
            <button
              type="button"
              onClick={() => setViewMode("table")}
              className={`inline-flex items-center gap-1 border-l border-slate-700 px-2 py-1 text-2xs font-medium ${viewMode === "table" ? "bg-accent-soft text-accent" : "text-slate-400 hover:text-slate-200"}`}
            >
              <Table2 className="h-3 w-3" />
              表格视图
            </button>
            <button
              type="button"
              onClick={() => {
                setViewMode("structure");
                if (activeDb && activeColl) {
                  void loadStructure(activeDb, activeColl);
                }
              }}
              className={`inline-flex items-center gap-1 border-l border-slate-700 px-2 py-1 text-2xs font-medium ${viewMode === "structure" ? "bg-accent-soft text-accent" : "text-slate-400 hover:text-slate-200"}`}
            >
              <Database className="h-3 w-3" />
              字段与索引
            </button>
          </div>

          <button
            type="button"
            disabled={!activeDb || !activeColl || readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onClick={() => {
              setEditorError(null);
              setEditorModal({
                mode: "insert",
                jsonText: '{\n  "name": "",\n  "createdAt": "' + new Date().toISOString() + '"\n}',
              });
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            <Plus className="h-3 w-3" />
            新增文档
          </button>

          <button
            type="button"
            disabled={testing}
            onClick={() => void onReconnect(connection)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
          >
            <PlugZap className="h-3 w-3" />
            {testing ? "探测中..." : "刷新连接"}
          </button>
        </div>
      </div>

      {/* Filter / Sort 查询工具栏 */}
      {viewMode !== "structure" && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-800 bg-surface/50 px-3 py-2 text-2xs">
          <div className="flex min-w-[220px] flex-1 items-center gap-1.5">
            <span className="shrink-0 font-mono text-slate-400">Filter</span>
            <input
              type="text"
              aria-label="MongoDB Filter JSON"
              value={filterJson}
              onChange={(e) => setFilterJson(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && activeDb && activeColl) {
                  setPage(1);
                  void runQuery(activeDb, activeColl, { nextPage: 1 });
                }
              }}
              placeholder='例如 {"status": "active"}'
              className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
            />
          </div>

          <div className="flex w-52 items-center gap-1.5">
            <span className="shrink-0 font-mono text-slate-400">Sort</span>
            <input
              type="text"
              aria-label="MongoDB Sort JSON"
              value={sortJson}
              onChange={(e) => setSortJson(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && activeDb && activeColl) {
                  setPage(1);
                  void runQuery(activeDb, activeColl, { nextPage: 1 });
                }
              }}
              placeholder='{"_id": -1}'
              className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
            />
          </div>

          <select
            aria-label="每页文档数"
            value={pageSize}
            onChange={(e) => {
              const nextSize = Number(e.target.value);
              setPageSize(nextSize);
              setPage(1);
              if (activeDb && activeColl) {
                void runQuery(activeDb, activeColl, { nextPage: 1, nextPageSize: nextSize });
              }
            }}
            className="rounded-lg border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
          >
            <option value={25}>25 / 页</option>
            <option value={50}>50 / 页</option>
            <option value={100}>100 / 页</option>
          </select>

          <button
            type="button"
            disabled={loading || !activeDb || !activeColl}
            onClick={() => {
              setPage(1);
              void runQuery(activeDb, activeColl, { nextPage: 1 });
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />}
            查询
          </button>

          <button
            type="button"
            onClick={() => {
              setFilterJson("{}");
              setSortJson('{"_id": -1}');
              setPage(1);
              if (activeDb && activeColl) {
                void runQuery(activeDb, activeColl, {
                  nextPage: 1,
                  nextFilter: "{}",
                  nextSort: '{"_id": -1}',
                });
              }
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated"
          >
            <RefreshCw className="h-3 w-3" />
            重置
          </button>
        </div>
      )}

      {error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          <span className="inline-flex items-center gap-1.5 break-words">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            {error}
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="rounded p-0.5 text-red-300 hover:bg-red-500/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 主内容区 */}
      {!activeDb || !activeColl ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-slate-500">
          <Braces className="h-8 w-8 text-emerald-500/60" />
          <p className="text-slate-300">请在左侧对象树双击展开数据库并选择一个 MongoDB 集合</p>
        </div>
      ) : viewMode === "structure" ? (
        <div className="flex-1 space-y-4 overflow-auto p-4">
          {loadingStructure ? (
            <div className="flex h-36 items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              正在采样集合字段与读取索引元数据...
            </div>
          ) : structure ? (
            <>
              <div className="rounded-xl border border-slate-800 bg-elevated/30 p-3.5">
                <h3 className="mb-2 text-xs font-semibold text-slate-200">
                  采样推断字段（{structure.columns.length}）
                </h3>
                {structure.columns.length === 0 ? (
                  <p className="text-2xs text-slate-500">当前集合为空，暂无可推断字段</p>
                ) : (
                  <table className="w-full text-left font-mono text-xs">
                    <thead className="border-b border-slate-800 text-2xs text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">字段名</th>
                        <th className="py-1.5 pr-3">BSON 类型</th>
                        <th className="py-1.5 pr-3">主键</th>
                        <th className="py-1.5">覆盖情况</th>
                      </tr>
                    </thead>
                    <tbody>
                      {structure.columns.map((c) => (
                        <tr key={c.name} className="border-b border-slate-800/60">
                          <td className="py-1.5 pr-3 font-semibold text-slate-100">{c.name}</td>
                          <td className="py-1.5 pr-3 text-emerald-400">{c.dataType}</td>
                          <td className="py-1.5 pr-3 text-slate-400">
                            {c.isPrimaryKey ? "PK" : "-"}
                          </td>
                          <td className="py-1.5 text-slate-400">{c.extra ?? "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="rounded-xl border border-slate-800 bg-elevated/30 p-3.5">
                <h3 className="mb-2 text-xs font-semibold text-slate-200">
                  集合索引（{structure.indexes?.length ?? 0}）
                </h3>
                {(structure.indexes?.length ?? 0) === 0 ? (
                  <p className="text-2xs text-slate-500">未读取到索引信息</p>
                ) : (
                  <table className="w-full text-left font-mono text-xs">
                    <thead className="border-b border-slate-800 text-2xs text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">索引名</th>
                        <th className="py-1.5 pr-3">键定义</th>
                        <th className="py-1.5">属性</th>
                      </tr>
                    </thead>
                    <tbody>
                      {structure.indexes?.map((idx) => (
                        <tr key={idx.name} className="border-b border-slate-800/60">
                          <td className="py-1.5 pr-3 font-semibold text-slate-100">{idx.name}</td>
                          <td className="py-1.5 pr-3 text-slate-300">{idx.columns.join(", ")}</td>
                          <td className="py-1.5 text-slate-400">
                            {idx.isPrimary ? "PRIMARY" : idx.isUnique ? "UNIQUE" : "INDEX"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          ) : null}
          <MongoAdminTools connection={connection} database={activeDb} collection={activeColl} onNotify={onNotify} onRequestRisk={onRequestRisk} />
        </div>
      ) : (
        <>
          <div className="flex-1 overflow-auto p-3">
            {loading && !queryResult ? (
              <div className="flex h-40 items-center justify-center gap-2 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                正在加载集合文档...
              </div>
            ) : !queryResult || queryResult.documents.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-elevated/25 p-8 text-center text-xs text-slate-500">
                当前条件下暂无文档，可调整 Filter JSON 或点击「新增文档」插入测试数据
              </div>
            ) : viewMode === "cards" ? (
              <div className="space-y-2.5">
                {queryResult.documents.map((doc, idx) => {
                  const pretty = JSON.stringify(doc, null, 2);
                  return (
                    <div
                      key={`${formatMongoId(doc._id)}-${idx}`}
                      className="rounded-xl border border-slate-800 bg-elevated/35 p-3 transition hover:border-slate-700"
                    >
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono text-2xs">
                          <span className="rounded bg-panel px-1.5 py-0.5 text-slate-500">
                            #{(page - 1) * pageSize + idx + 1}
                          </span>
                          <span className="font-semibold text-emerald-400">
                            _id: {formatMongoId(doc._id)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void onCopyText(pretty, "文档 JSON")}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                          >
                            <Copy className="h-3 w-3" />
                            复制
                          </button>
                          <button
                            type="button"
                            disabled={readOnly}
                            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                            onClick={() => {
                              setEditorError(null);
                              setEditorModal({
                                mode: "edit",
                                filterJson: extractDocIdFilter(doc),
                                jsonText: pretty,
                              });
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-200 hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Edit3 className="h-3 w-3" />
                            编辑
                          </button>
                          <button
                            type="button"
                            disabled={readOnly}
                            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                            onClick={() => void handleDeleteDoc(doc)}
                            className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-2xs text-red-300 hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" />
                            删除
                          </button>
                        </div>
                      </div>
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800/80 bg-code/85 p-2.5 font-mono text-2xs leading-relaxed text-slate-200">
                        {pretty}
                      </pre>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="overflow-auto rounded-xl border border-slate-800">
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead className="sticky top-0 bg-elevated/90 text-2xs text-slate-200">
                    <tr>
                      <th className="border-b border-r border-slate-800 px-2.5 py-2 text-center text-slate-500">
                        #
                      </th>
                      {queryResult.inferredFields.map((field) => (
                        <th
                          key={field}
                          className="whitespace-nowrap border-b border-r border-slate-800 px-3 py-2 font-semibold"
                        >
                          {field}
                        </th>
                      ))}
                      <th className="border-b border-slate-800 px-3 py-2 text-right font-semibold">
                        操作
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {queryResult.documents.map((doc, rIdx) => (
                      <tr
                        key={`${formatMongoId(doc._id)}-${rIdx}`}
                        className="border-b border-slate-800/70 hover:bg-accent-soft/25"
                      >
                        <td className="border-r border-slate-800/70 px-2 py-1.5 text-center text-2xs text-slate-500">
                          {(page - 1) * pageSize + rIdx + 1}
                        </td>
                        {queryResult.inferredFields.map((field) => (
                          <td
                            key={field}
                            className="max-w-xs truncate whitespace-nowrap border-r border-slate-800/70 px-3 py-1.5 text-slate-200"
                            title={formatTableCell(doc[field])}
                          >
                            {formatTableCell(doc[field])}
                          </td>
                        ))}
                        <td className="whitespace-nowrap px-3 py-1.5 text-right">
                          <button
                            type="button"
                            disabled={readOnly}
                            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                            onClick={() => {
                              setEditorError(null);
                              setEditorModal({
                                mode: "edit",
                                filterJson: extractDocIdFilter(doc),
                                jsonText: JSON.stringify(doc, null, 2),
                              });
                            }}
                            className="mr-2 text-2xs text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            disabled={readOnly}
                            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                            onClick={() => void handleDeleteDoc(doc)}
                            className="text-2xs text-red-400 hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            删除
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 底部状态与分页栏 */}
          <div className="flex shrink-0 items-center justify-between border-t border-slate-800 bg-elevated/40 px-4 py-2 text-2xs text-slate-400">
            <span className="font-mono">
              {queryResult
                ? `${queryResult.message} · 耗时 ${queryResult.elapsedMs} ms`
                : `${activeDb}.${activeColl}`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={loading || page <= 1}
                onClick={() => {
                  const next = Math.max(1, page - 1);
                  setPage(next);
                  void runQuery(activeDb, activeColl, { nextPage: next });
                }}
                className="inline-flex items-center gap-0.5 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-slate-200 hover:bg-elevated disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </button>
              <span className="font-mono text-slate-300">
                第 {page} / {totalPages} 页
              </span>
              <button
                type="button"
                disabled={loading || page >= totalPages}
                onClick={() => {
                  const next = Math.min(totalPages, page + 1);
                  setPage(next);
                  void runQuery(activeDb, activeColl, { nextPage: next });
                }}
                className="inline-flex items-center gap-0.5 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-slate-200 hover:bg-elevated disabled:opacity-40"
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </>
      )}

      {/* 新增 / 编辑文档 JSON 弹窗 */}
      {editorModal && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
          onClose={() => !submitting && setEditorModal(null)}
        >
          <div
            role="dialog"
            aria-label={editorModal.mode === "insert" ? "新增 MongoDB 文档" : "编辑 MongoDB 文档"}
            className="flex w-full max-w-2xl flex-col rounded-2xl border border-slate-800 bg-panel shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="flex items-center gap-2">
                <Braces className="h-4 w-4 text-emerald-400" />
                <h3 className="text-sm font-semibold text-slate-100">
                  {editorModal.mode === "insert" ? "新增文档" : "编辑文档"} · {activeDb}.
                  {activeColl}
                </h3>
              </div>
              <button
                type="button"
                aria-label="关闭文档编辑器"
                onClick={() => setEditorModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2.5 p-4">
              {editorModal.filterJson && (
                <div className="rounded-lg border border-slate-800 bg-elevated/40 px-3 py-1.5 font-mono text-2xs text-slate-400">
                  定位条件：{editorModal.filterJson}
                </div>
              )}
              <textarea
                aria-label="文档 JSON 内容"
                rows={14}
                value={editorModal.jsonText}
                onChange={(e) =>
                  setEditorModal((prev) => (prev ? { ...prev, jsonText: e.target.value } : null))
                }
                className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-accent"
              />
              {editorError && (
                <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                  {editorError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-slate-800 px-4 py-3">
              <button
                type="button"
                onClick={() => {
                  try {
                    const formatted = JSON.stringify(JSON.parse(editorModal.jsonText), null, 2);
                    setEditorModal((prev) => (prev ? { ...prev, jsonText: formatted } : null));
                    setEditorError(null);
                  } catch (err) {
                    setEditorError(
                      `格式化失败：${err instanceof Error ? err.message : String(err)}`,
                    );
                  }
                }}
                className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:bg-elevated"
              >
                格式化 JSON
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditorModal(null)}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-elevated"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleSubmitDocEditor()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                >
                  {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {editorModal.mode === "insert" ? "风控确认并插入" : "风控确认并保存"}
                </button>
              </div>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
}
