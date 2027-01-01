import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Copy,
  FilePlus2,
  GitCompare,
  Loader2,
  Play,
  X,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { supportsSqlExecution } from "../../lib/connectionCapabilities";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import { isViewStructure } from "./databaseDocs";
import { SchemaDiffConnectionBar } from "./SchemaDiffConnectionBar";
import { SchemaDiffRowsPanel } from "./SchemaDiffRowsPanel";
import {
  computeSchemaDiff,
  generateMigrationSql,
  generateRollbackSql,
} from "./schemaDiffEngine";
import type { SchemaDiffItem, SchemaDiffReport } from "./schemaDiffEngine";
import type { ConnectionSummary, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";

async function loadDbDocs(connId: string, database: string, onProgress: (label: string) => void) {
  onProgress(database || "main");
  return oxiBridge.dbDatabaseDocs({
    connectionId: connId,
    database: database || null,
    includeObjects: true,
  });
}

function sDbFallback(db: string, conn: ConnectionSummary): string {
  return db.trim() || conn.database || (conn.kind === "sqlite" ? "main" : "");
}

export interface SchemaDiffModalProps {
  connections: ConnectionSummary[];
  initialSourceConn: ConnectionSummary;
  initialSourceDb: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onOpenSqlInNewTab: (targetConn: ConnectionSummary, targetDb: string, sql: string) => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
}

/**
 * 跨连接 / 跨库 Schema Diff 结构对比与迁移脚本生成向导：
 * - 以源库（基准）为准，逐表/逐列/逐索引/逐外键对比目标库差异；
 * - 支持按表/按项勾选，高危删除项显式标红且默认提示；
 * - 一键生成可执行目标方言迁移 SQL，支持复制、新标签打开或经 L1/L2 风控弹窗直接执行。
 */
export function SchemaDiffModal({
  connections,
  initialSourceConn,
  initialSourceDb,
  onClose,
  onNotify,
  onCopyText,
  onOpenSqlInNewTab,
  onRequestRisk,
}: SchemaDiffModalProps) {
  const sqlConns = useMemo(
    () => connections.filter((c) => supportsSqlExecution(c.kind)),
    [connections],
  );

  const [sourceConnId, setSourceConnId] = useState(initialSourceConn.id);
  const [sourceDb, setSourceDb] = useState(
    initialSourceDb || initialSourceConn.database || (initialSourceConn.kind === "sqlite" ? "main" : ""),
  );
  const [targetConnId, setTargetConnId] = useState(initialSourceConn.id);
  const [targetDb, setTargetDb] = useState("");

  const [dbsByConn, setDbsByConn] = useState<Record<string, string[]>>({});
  const [loadingDbsFor, setLoadingDbsFor] = useState<Record<string, boolean>>({});

  const [comparing, setComparing] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SchemaDiffReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<"diff" | "sql" | "rollback" | "rows">("diff");
  const [comparedTableNames, setComparedTableNames] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<"all" | "changes" | "added" | "modified" | "removed">("changes");
  const [executing, setExecuting] = useState(false);

  const sourceConn = sqlConns.find((c) => c.id === sourceConnId) ?? initialSourceConn;
  const targetConn = sqlConns.find((c) => c.id === targetConnId) ?? initialSourceConn;

  const ensureConnDatabases = useCallback(async (conn: ConnectionSummary) => {
    if (conn.kind === "sqlite") {
      setDbsByConn((prev) => ({ ...prev, [conn.id]: ["main"] }));
      return ["main"];
    }
    setLoadingDbsFor((prev) => ({ ...prev, [conn.id]: true }));
    try {
      const tree = await oxiBridge.dbSchemaTree(conn.id);
      const names = tree.databases.map((d) => d.name);
      setDbsByConn((prev) => ({ ...prev, [conn.id]: names }));
      return names;
    } catch {
      const fallback = conn.database ? [conn.database] : [];
      setDbsByConn((prev) => ({ ...prev, [conn.id]: fallback }));
      return fallback;
    } finally {
      setLoadingDbsFor((prev) => ({ ...prev, [conn.id]: false }));
    }
  }, []);

  useEffect(() => {
    if (!sourceConn || dbsByConn[sourceConn.id]) return;
    let cancelled = false;
    void ensureConnDatabases(sourceConn).then((list) => {
      if (cancelled) return;
      setSourceDb((cur) => (cur ? cur : list[0] ?? ""));
    });
    return () => {
      cancelled = true;
    };
  }, [sourceConn, dbsByConn, ensureConnDatabases]);

  useEffect(() => {
    if (!targetConn || dbsByConn[targetConn.id]) return;
    let cancelled = false;
    void ensureConnDatabases(targetConn).then((list) => {
      if (cancelled) return;
      setTargetDb((cur) => {
        if (cur) return cur;
        const nonSys = list.filter(
          (n) =>
            !["information_schema", "performance_schema", "mysql", "sys", "system", "template0", "template1"].includes(
              n.toLowerCase(),
            ),
        );
        const preferred =
          nonSys.find((n) => n !== sourceDb) ??
          nonSys[0] ??
          list.find((n) => n !== sourceDb) ??
          list[0] ??
          "";
        return preferred;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [targetConn, dbsByConn, ensureConnDatabases, sourceDb]);

  const handleRunCompare = async () => {
    const sDb = sourceDb.trim() || (sourceConn.kind === "sqlite" ? "main" : "");
    const tDb = targetDb.trim() || (targetConn.kind === "sqlite" ? "main" : "");
    if (!sDb || !tDb) {
      setError("请先为源库与目标库选择数据库名称");
      return;
    }
    setComparing(true);
    setError(null);
    setReport(null);
    try {
      setProgressText(`读取源库 ${sourceConn.name}.${sDb}（并发加载表/视图/对象）...`);
      const srcDocs = await loadDbDocs(sourceConn.id, sDb, (p) =>
        setProgressText(`读取源库 ${p}`),
      );
      setProgressText(`读取目标库 ${targetConn.name}.${tDb}（并发加载表/视图/对象）...`);
      const tgtDocs = await loadDbDocs(targetConn.id, tDb, (p) =>
        setProgressText(`读取目标库 ${p}`),
      );

      const diff = computeSchemaDiff(srcDocs.tables, tgtDocs.tables, targetConn.kind, tDb, {
        sourceObjects: srcDocs.objects, targetObjects: tgtDocs.objects,
        sourceViewNames: srcDocs.views, targetViewNames: tgtDocs.views,
      });
      const targetNames = new Set(
        tgtDocs.tables.filter((t) => !isViewStructure(t)).map((t) => t.table.toLowerCase()),
      );
      setComparedTableNames(
        srcDocs.tables
          .filter((t) => !isViewStructure(t) && targetNames.has(t.table.toLowerCase()))
          .map((t) => t.table),
      );
      setReport(diff);

      // 默认勾选所有非破坏性新增/索引变更，破坏性删表/删列需用户显式勾选确认
      const safeDefaults = new Set<string>();
      for (const g of diff.groups) {
        for (const item of g.items) {
          if (!item.isDestructive) safeDefaults.add(item.id);
        }
      }
      setSelectedIds(safeDefaults);
      setActiveTab("diff");
      onNotify(
        diff.totalChanges === 0
          ? "结构对比完成：两库表结构完全一致"
          : `结构对比完成：发现 ${diff.totalChanges} 处差异`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setComparing(false);
      setProgressText("");
    }
  };

  const migration = useMemo(() => {
    if (!report) return { script: "", executableStatements: [] };
    return generateMigrationSql(report, selectedIds);
  }, [report, selectedIds]);

  const rollback = useMemo(() => {
    if (!report) return { script: "", executableStatements: [] };
    return generateRollbackSql(report, selectedIds);
  }, [report, selectedIds]);

  const handleSourceConnChange = (nextId: string) => {
    setSourceConnId(nextId);
    const nextConn = sqlConns.find((c) => c.id === nextId);
    setSourceDb(nextConn?.database ?? (nextConn?.kind === "sqlite" ? "main" : ""));
  };

  const handleTargetConnChange = (nextId: string) => {
    setTargetConnId(nextId);
    const nextConn = sqlConns.find((c) => c.id === nextId);
    setTargetDb(nextConn?.database ?? (nextConn?.kind === "sqlite" ? "main" : ""));
  };

  const visibleGroups = useMemo(() => {
    if (!report) return [];
    return report.groups.filter((g) => {
      if (statusFilter === "all") return true;
      if (statusFilter === "changes") return g.status !== "identical";
      return g.status === statusFilter;
    });
  }, [report, statusFilter]);

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExecuteMigration = async () => {
    if (targetConn.readOnly) {
      setError("目标连接已开启只读模式，禁止执行迁移脚本（可在连接设置中关闭只读）");
      return;
    }
    if (migration.executableStatements.length === 0) {
      setError("当前未选中可执行迁移 SQL 语句");
      return;
    }
    const combinedSql = migration.executableStatements.join("\n");
    const req: RiskAssessInput = {
      domain: "sql",
      command: combinedSql,
      env: targetConn.env,
      targetName: targetConn.name,
    };

    const runExec = async (confirmed: boolean, confirmPhrase?: string) => {
      setExecuting(true);
      setError(null);
      try {
        const res = await oxiBridge.dbExecuteBatchTx({
          connectionId: targetConn.id,
          database: targetDb.trim() || null,
          statements: migration.executableStatements,
          confirmed,
          confirmPhrase: confirmPhrase ?? null,
        });
        onNotify(`迁移脚本执行成功：${res.message}`);
        await handleRunCompare();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setExecuting(false);
      }
    };

    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      onRequestRisk(req, assessment, (phrase) => runExec(true, phrase));
      return;
    }
    await runExec(false);
  };

  const renderBadge = (item: SchemaDiffItem) => {
    if (item.kind.endsWith("_added")) {
      return (
        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
          新增
        </span>
      );
    }
    if (item.kind.endsWith("_removed")) {
      return (
        <span className="rounded bg-red-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-red-300">
          删除
        </span>
      );
    }
    return (
      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
        变更
      </span>
    );
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
    >
      <div
        role="dialog"
        aria-label="Schema Diff 结构对比"
        className="flex h-[88vh] w-[92vw] max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-panel shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 bg-elevated/55 px-4 py-3">
          <div className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold text-slate-100">Schema Diff 结构对比与迁移脚本</h2>
          </div>
          <button
            type="button"
            aria-label="关闭结构对比"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 源库 / 目标库选择条 */}
        <SchemaDiffConnectionBar
          sqlConns={sqlConns}
          sourceConnId={sourceConnId}
          sourceDb={sourceDb}
          targetConnId={targetConnId}
          targetDb={targetDb}
          targetConn={targetConn}
          dbsByConn={dbsByConn}
          loadingDbsFor={loadingDbsFor}
          comparing={comparing}
          onSourceConnChange={handleSourceConnChange}
          onSourceDbChange={setSourceDb}
          onTargetConnChange={handleTargetConnChange}
          onTargetDbChange={setTargetDb}
          onSwap={() => {
            setSourceConnId(targetConnId);
            setSourceDb(targetDb);
            setTargetConnId(sourceConnId);
            setTargetDb(sourceDb);
          }}
          onCompare={() => void handleRunCompare()}
        />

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

        {/* 主结果区 */}
        {comparing ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-accent" />
            <span>{progressText || "正在读取库表结构并逐列逐索引比对..."}</span>
          </div>
        ) : !report ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-slate-500">
            <GitCompare className="h-8 w-8 text-slate-600" />
            <p className="text-slate-300">选择「源库（基准）」与「目标库（待升级）」后点击「开始对比」</p>
            <p className="max-w-md text-2xs">
              支持跨连接与跨库对比（如开发库 → 测试/生产库），自动逐表逐列逐索引生成可执行迁移 SQL。
            </p>
          </div>
        ) : (
          <>
            {/* 统计摘要 + 视图切换条 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-elevated/35 px-4 py-2 text-2xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setActiveTab("diff")}
                  className={`rounded-md px-2.5 py-1 font-semibold ${activeTab === "diff" ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated hover:text-slate-100"}`}
                >
                  差异清单 ({report.totalChanges})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("sql")}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold ${activeTab === "sql" ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated hover:text-slate-100"}`}
                >
                  <Code2 className="h-3 w-3" />
                  迁移 SQL ({migration.executableStatements.length} 条)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("rollback")}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold ${activeTab === "rollback" ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated hover:text-slate-100"}`}
                >
                  回滚 SQL ({rollback.executableStatements.length} 条)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("rows")}
                  className={`rounded-md px-2.5 py-1 font-semibold ${activeTab === "rows" ? "bg-accent-soft text-accent" : "text-slate-400 hover:bg-elevated hover:text-slate-100"}`}
                >
                  数据行差异
                </button>

                <span className="mx-1 text-slate-700">|</span>
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-emerald-300">
                  +{report.tablesAdded} 新表
                </span>
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-300">
                  ~{report.tablesModified} 变更表
                </span>
                <span className="rounded bg-red-500/15 px-1.5 py-0.5 font-mono text-red-300">
                  -{report.tablesRemoved} 多余表
                </span>
                <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-slate-400">
                  ={report.tablesIdentical} 一致
                </span>
                {report.renamedCount > 0 && (
                  <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-sky-300">
                    ↻{report.renamedCount} 重命名
                  </span>
                )}
                {report.viewsAdded + report.viewsRemoved + report.viewsModified > 0 && (
                  <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-violet-300">
                    视图 +{report.viewsAdded}/~{report.viewsModified}/-{report.viewsRemoved}
                  </span>
                )}
                {report.objectsAdded + report.objectsRemoved + report.objectsModified > 0 && (
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-emerald-300">
                    对象 +{report.objectsAdded}/~{report.objectsModified}/-{report.objectsRemoved}
                  </span>
                )}
              </div>

              {activeTab === "diff" && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <select
                    aria-label="筛选表差异状态"
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(
                        e.target.value as "all" | "changes" | "added" | "modified" | "removed",
                      )
                    }
                    className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-200 outline-none focus:border-accent"
                  >
                    <option value="changes">仅看有差异表</option>
                    <option value="all">显示全部表</option>
                    <option value="added">仅新增表</option>
                    <option value="modified">仅结构变更表</option>
                    <option value="removed">仅多余表</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      const all = new Set<string>();
                      for (const g of report.groups) {
                        for (const i of g.items) all.add(i.id);
                      }
                      setSelectedIds(all);
                    }}
                    className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
                  >
                    全选全部
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                    className="rounded-md border border-slate-700 bg-panel px-2 py-1 text-slate-300 hover:bg-elevated"
                  >
                    全不选
                  </button>
                </div>
              )}
            </div>

            {/* 差异列表或迁移 SQL */}
            {activeTab === "diff" ? (
              <div className="flex-1 space-y-2.5 overflow-auto p-4">
                {report.totalChanges === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.06] p-8 text-xs text-emerald-300">
                    <CheckCircle2 className="h-7 w-7" />
                    <span className="font-semibold">
                      源库与目标库的表/视图/对象结构完全一致
                    </span>
                  </div>
                ) : visibleGroups.length === 0 ? (
                  <div className="rounded-xl border border-slate-800 p-6 text-center text-xs text-slate-500">
                    当前筛选条件下暂无表
                  </div>
                ) : (
                  visibleGroups.map((g) => (
                    <div
                      key={g.table}
                      className="overflow-hidden rounded-xl border border-slate-800 bg-elevated/30"
                    >
                      <div className="flex items-center justify-between border-b border-slate-800/80 bg-elevated/55 px-3.5 py-2 text-xs">
                        <span className="font-mono font-semibold text-slate-100">{g.objectLabel ?? g.table}</span>
                        <span className="font-mono text-2xs text-slate-400">
                          {g.status === "identical"
                            ? "结构一致"
                            : `${g.items.length} 项变更`}
                        </span>
                      </div>
                      {g.items.length > 0 && (
                        <div className="divide-y divide-slate-800/70">
                          {g.items.map((item) => (
                            <label
                              key={item.id}
                              className={`flex cursor-pointer items-start gap-2.5 px-3.5 py-2 text-2xs transition hover:bg-elevated/60 ${
                                item.isDestructive ? "bg-red-500/[0.04]" : ""
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={selectedIds.has(item.id)}
                                onChange={() => toggleItem(item.id)}
                                className="mt-0.5 accent-accent"
                              />
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {renderBadge(item)}
                                  <span className="font-medium text-slate-100">{item.summary}</span>
                                  {item.isDestructive && (
                                    <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-red-300">
                                      高危变更
                                    </span>
                                  )}
                                </div>
                                {(item.targetDetail || item.sourceDetail) && (
                                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                                    <span>目标: {item.targetDetail ?? "-"}</span>
                                    <span className="text-slate-600">→</span>
                                    <span className="text-emerald-300">
                                      源基准: {item.sourceDetail ?? "-"}
                                    </span>
                                  </div>
                                )}
                                {item.warning && (
                                  <div className="text-amber-300">⚠ {item.warning}</div>
                                )}
                              </div>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            ) : activeTab === "rows" ? (
              <SchemaDiffRowsPanel
                sourceConn={sourceConn}
                sourceDb={sDbFallback(sourceDb, sourceConn)}
                targetConn={targetConn}
                targetDb={sDbFallback(targetDb, targetConn)}
                tables={comparedTableNames}
              />
            ) : activeTab === "rollback" ? (
              <div className="flex-1 overflow-auto p-4">
                {rollback.script ? (
                  <>
                    <div className="mb-2 flex items-center justify-between text-2xs text-slate-400">
                      <span>按迁移逆序生成的回滚脚本（请人工核对数据丢失类变更的可逆性）</span>
                      <button
                        type="button"
                        onClick={() => void onCopyText(rollback.script, "回滚 SQL 脚本")}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-slate-200 hover:bg-elevated"
                      >
                        <Copy className="h-3 w-3" />
                        复制回滚脚本
                      </button>
                    </div>
                    <pre className="whitespace-pre-wrap break-all rounded-xl border border-slate-800 bg-code p-4 font-mono text-xs leading-relaxed text-slate-100">
                      {rollback.script}
                    </pre>
                  </>
                ) : (
                  <div className="rounded-xl border border-slate-800 p-8 text-center text-xs text-slate-500">
                    请先在「差异清单」中勾选变更项以生成对应回滚 SQL
                  </div>
                )}
              </div>
            ) : (
              <div className="flex-1 overflow-auto p-4">
                {migration.script ? (
                  <pre className="whitespace-pre-wrap break-all rounded-xl border border-slate-800 bg-code p-4 font-mono text-xs leading-relaxed text-slate-100">
                    {migration.script}
                  </pre>
                ) : (
                  <div className="rounded-xl border border-slate-800 p-8 text-center text-xs text-slate-500">
                    请先在「差异清单」中勾选需要生成的结构变更项
                  </div>
                )}
              </div>
            )}

            {/* 底栏迁移操作 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-elevated/45 px-4 py-2.5 text-2xs">
              <span className="text-slate-400">
                已勾选 <strong className="text-slate-100">{selectedIds.size}</strong> 项变更，共{" "}
                <strong className="text-accent">{migration.executableStatements.length}</strong>{" "}
                条可执行迁移语句（默认未勾选高危删表/删列项）
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!migration.script}
                  onClick={() => void onCopyText(migration.script, "迁移 SQL 脚本")}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-40"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制脚本
                </button>
                <button
                  type="button"
                  disabled={!migration.script}
                  onClick={() => {
                    onOpenSqlInNewTab(targetConn, targetDb, migration.script);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-40"
                >
                  <FilePlus2 className="h-3.5 w-3.5 text-accent" />
                  在目标库新建查询打开
                </button>
                <button
                  type="button"
                  disabled={executing || targetConn.readOnly || migration.executableStatements.length === 0}
                  title={targetConn.readOnly ? READ_ONLY_TOOLTIP : undefined}
                  onClick={() => void handleExecuteMigration()}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
                >
                  {executing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5 fill-current" />
                  )}
                  风控确认并执行迁移
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </ModalBackdrop>
  );
}
