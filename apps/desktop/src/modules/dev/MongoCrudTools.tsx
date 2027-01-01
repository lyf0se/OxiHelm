import { useRef, useState } from "react";
import { Database, FileUp, FolderOpen, Loader2, PencilLine, Plus, Trash2 } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { blockReadOnlyWrite, READ_ONLY_TOOLTIP } from "./readOnly";
import {
  buildMongoBulkRiskSql,
  buildMongoCollectionRiskSql,
  buildMongoRestoreRiskSql,
  validateBulkDocumentsJson,
  validateNonEmptyObjectJson,
  validateUpdateOperatorJson,
} from "./mongoCrudUi";
import type {
  ConnectionSummary,
  DbSqlIoProgress,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";

export interface MongoCrudToolsProps {
  connection: ConnectionSummary;
  database: string;
  collection: string;
  onNotify: (msg: string) => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
  onRefreshSchema?: () => Promise<void> | void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INPUT_CLASS =
  "w-full rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 font-mono text-2xs text-slate-100 outline-none focus:border-accent";
const BUTTON_CLASS =
  "inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1.5 text-2xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45";
const DANGER_CLASS =
  "inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-2xs font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-45";

/**
 * MongoDB 集合管理 / 批量文档 CRUD / 流式 BSON 恢复工具区。
 *
 * 所有写操作均先调用 `assessCommandRisk` 预评估，再经父级统一风控弹窗（`onRequestRisk`）
 * 二次确认口令后携带 confirmed/confirmPhrase 调用后端强制复核。
 */
export function MongoCrudTools({
  connection,
  database,
  collection,
  onNotify,
  onRequestRisk,
  onRefreshSchema,
}: MongoCrudToolsProps) {
  const [busy, setBusy] = useState(false);
  const [newCollection, setNewCollection] = useState("");
  const [renameTo, setRenameTo] = useState("");
  const [renameDropTarget, setRenameDropTarget] = useState(false);
  const [insertDocs, setInsertDocs] = useState('[{"name": "示例 A"}, {"name": "示例 B"}]');
  const [insertOrdered, setInsertOrdered] = useState(false);
  const [updateFilter, setUpdateFilter] = useState("");
  const [updateDoc, setUpdateDoc] = useState('{"$set": {"status": "done"}}');
  const [deleteFilter, setDeleteFilter] = useState("");
  const [bsonPath, setBsonPath] = useState("");
  const [dropBefore, setDropBefore] = useState(false);
  const [batchSize, setBatchSize] = useState("500");
  const [progress, setProgress] = useState<DbSqlIoProgress | null>(null);
  const taskIdRef = useRef<string | null>(null);

  const hasTarget = Boolean(database.trim() && collection.trim());

  const runWithRisk = async (
    label: string,
    riskSql: string,
    run: (confirmed: boolean, phrase?: string) => Promise<string>,
  ) => {
    if (blockReadOnlyWrite(connection, label, onNotify)) return;
    const request: RiskAssessInput = {
      domain: "sql",
      command: riskSql,
      env: connection.env,
      targetName: connection.name,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(request);
      const execute = async (phrase?: string) => {
        setBusy(true);
        try {
          const message = await run(true, phrase);
          onNotify(message);
          await onRefreshSchema?.();
        } catch (e) {
          onNotify(`${label}失败：${errorText(e)}`);
        } finally {
          setBusy(false);
        }
      };
      if (assessment.requiresConfirmation) {
        onRequestRisk(request, assessment, execute);
      } else {
        await execute();
      }
    } catch (e) {
      onNotify(`${label}预评估失败：${errorText(e)}`);
    }
  };

  const handleCreateCollection = async () => {
    const name = newCollection.trim();
    if (!database.trim() || !name) {
      onNotify("请先选择数据库并填写新集合名");
      return;
    }
    const riskSql = buildMongoCollectionRiskSql("create", database, name);
    await runWithRisk("新建集合", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoCreateCollection({
        connectionId: connection.id,
        database,
        collection: name,
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      setNewCollection("");
      return res.message;
    });
  };

  const handleRenameCollection = async () => {
    const next = renameTo.trim();
    if (!hasTarget || !next) {
      onNotify("请先选择集合并填写新集合名");
      return;
    }
    const riskSql = buildMongoCollectionRiskSql("rename", database, collection, {
      newName: next,
      dropTarget: renameDropTarget,
    });
    await runWithRisk("重命名集合", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoRenameCollection({
        connectionId: connection.id,
        database,
        collection,
        newName: next,
        dropTarget: renameDropTarget,
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      setRenameTo("");
      return res.message;
    });
  };

  const handleDropCollection = async () => {
    if (!hasTarget) return;
    const riskSql = buildMongoCollectionRiskSql("drop", database, collection);
    await runWithRisk("删除集合", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoDropCollection({
        connectionId: connection.id,
        database,
        collection,
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      return res.message;
    });
  };

  const handleBulkInsert = async () => {
    if (!hasTarget) return;
    const valid = validateBulkDocumentsJson(insertDocs);
    if (!valid.ok) {
      onNotify(valid.error ?? "批量文档 JSON 无效");
      return;
    }
    const riskSql = buildMongoBulkRiskSql("insert", database, collection);
    await runWithRisk("批量插入文档", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoBulkInsert({
        connectionId: connection.id,
        database,
        collection,
        documentsJson: insertDocs.trim(),
        ordered: insertOrdered,
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      return res.message;
    });
  };

  const handleBulkUpdate = async () => {
    if (!hasTarget) return;
    const filterCheck = validateNonEmptyObjectJson(updateFilter, "更新筛选条件");
    if (!filterCheck.ok) {
      onNotify(filterCheck.error ?? "更新筛选条件无效");
      return;
    }
    const updateCheck = validateUpdateOperatorJson(updateDoc);
    if (!updateCheck.ok) {
      onNotify(updateCheck.error ?? "更新文档无效");
      return;
    }
    const riskSql = buildMongoBulkRiskSql("update", database, collection, updateFilter);
    await runWithRisk("批量更新文档", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoBulkUpdate({
        connectionId: connection.id,
        database,
        collection,
        filterJson: updateFilter.trim(),
        updateJson: updateDoc.trim(),
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      return res.message;
    });
  };

  const handleBulkDelete = async () => {
    if (!hasTarget) return;
    const filterCheck = validateNonEmptyObjectJson(deleteFilter, "删除筛选条件");
    if (!filterCheck.ok) {
      onNotify(filterCheck.error ?? "删除筛选条件无效");
      return;
    }
    const riskSql = buildMongoBulkRiskSql("delete", database, collection, deleteFilter);
    await runWithRisk("批量删除文档", riskSql, async (confirmed, phrase) => {
      const res = await oxiBridge.mongoBulkDelete({
        connectionId: connection.id,
        database,
        collection,
        filterJson: deleteFilter.trim(),
        confirmed,
        confirmPhrase: phrase ?? null,
      });
      return res.message;
    });
  };

  const pickBsonFile = async () => {
    const picked = await oxiBridge.pickOpenFile({
      title: "选择 MongoDB BSON 文件",
      filterName: "MongoDB BSON（.bson / .bson.gz）",
      filterSpec: "bson,gz",
    });
    if (picked) setBsonPath(picked);
  };

  const handleRestoreBson = async () => {
    if (!hasTarget) return;
    const filePath = bsonPath.trim();
    if (!filePath) {
      onNotify("请先选择 .bson 或 .bson.gz 文件");
      return;
    }
    const parsedBatch = Number.parseInt(batchSize, 10);
    const batch = Number.isFinite(parsedBatch) && parsedBatch > 0 ? parsedBatch : 500;
    const riskSql = buildMongoRestoreRiskSql(database, collection, dropBefore);
    if (blockReadOnlyWrite(connection, "BSON 恢复", onNotify)) return;
    const request: RiskAssessInput = {
      domain: "sql",
      command: riskSql,
      env: connection.env,
      targetName: connection.name,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(request);
      const execute = async (phrase?: string) => {
        const taskId = `mongo-restore-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        taskIdRef.current = taskId;
        setBusy(true);
        setProgress(null);
        try {
          const res = await oxiBridge.mongoRestoreBson(
            {
              connectionId: connection.id,
              database,
              collection,
              filePath,
              dropBefore,
              batchSize: batch,
              confirmed: true,
              confirmPhrase: phrase ?? null,
            },
            taskId,
            setProgress,
          );
          onNotify(res.message);
          await onRefreshSchema?.();
        } catch (e) {
          onNotify(`BSON 恢复失败：${errorText(e)}`);
        } finally {
          taskIdRef.current = null;
          setBusy(false);
        }
      };
      if (assessment.requiresConfirmation) {
        onRequestRisk(request, assessment, execute);
      } else {
        await execute();
      }
    } catch (e) {
      onNotify(`BSON 恢复预评估失败：${errorText(e)}`);
    }
  };

  const cancelRestore = async () => {
    const taskId = taskIdRef.current;
    if (taskId) await oxiBridge.mongoCancelTask(taskId).catch(() => false);
  };

  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : null;

  return (
    <div className="space-y-3 rounded-xl border border-slate-800 bg-elevated/25 p-3.5 text-xs">
      <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
        <Database className="h-3.5 w-3.5 text-emerald-400" />
        <span>集合管理与批量文档</span>
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />}
        {connection.readOnly && (
          <span className="text-2xs font-normal text-amber-400">{READ_ONLY_TOOLTIP}</span>
        )}
      </div>

      {/* 集合管理 */}
      <div className="rounded-lg border border-slate-800 bg-panel/60 p-2.5">
        <div className="mb-2 text-2xs font-semibold text-slate-300">
          集合管理（当前库：{database || "-"}；当前集合：{collection || "-"}）
        </div>
        <div className="grid gap-2 md:grid-cols-2">
          <div className="flex gap-1.5">
            <input
              aria-label="新建集合名称"
              type="text"
              disabled={busy || connection.readOnly}
              value={newCollection}
              onChange={(e) => setNewCollection(e.target.value)}
              placeholder="新集合名（如 events）"
              className={INPUT_CLASS}
            />
            <button
              type="button"
              disabled={busy || connection.readOnly || !database.trim() || !newCollection.trim()}
              onClick={() => void handleCreateCollection()}
              className={BUTTON_CLASS}
            >
              <Plus className="h-3 w-3" />
              新建
            </button>
          </div>
          <div className="flex gap-1.5">
            <input
              aria-label="重命名集合名称"
              type="text"
              disabled={busy || connection.readOnly || !hasTarget}
              value={renameTo}
              onChange={(e) => setRenameTo(e.target.value)}
              placeholder="重命名为…"
              className={INPUT_CLASS}
            />
            <label className="inline-flex shrink-0 items-center gap-1 text-2xs text-slate-400">
              <input
                type="checkbox"
                disabled={busy || connection.readOnly || !hasTarget}
                checked={renameDropTarget}
                onChange={(e) => setRenameDropTarget(e.target.checked)}
                className="h-3 w-3 accent-accent"
              />
              覆盖目标
            </label>
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget || !renameTo.trim()}
              onClick={() => void handleRenameCollection()}
              className={BUTTON_CLASS}
            >
              <PencilLine className="h-3 w-3" />
              重命名
            </button>
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget}
              onClick={() => void handleDropCollection()}
              className={DANGER_CLASS}
            >
              <Trash2 className="h-3 w-3" />
              删集合
            </button>
          </div>
        </div>
      </div>

      {/* 批量 CRUD */}
      <div className="grid gap-2 lg:grid-cols-3">
        <div className="rounded-lg border border-slate-800 bg-panel/60 p-2.5">
          <div className="mb-1.5 text-2xs font-semibold text-slate-300">批量插入（JSON 数组）</div>
          <textarea
            aria-label="批量插入文档 JSON"
            rows={4}
            disabled={busy || connection.readOnly}
            value={insertDocs}
            onChange={(e) => setInsertDocs(e.target.value)}
            className={`${INPUT_CLASS} resize-y leading-relaxed`}
          />
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <label className="inline-flex items-center gap-1 text-2xs text-slate-400">
              <input
                type="checkbox"
                disabled={busy || connection.readOnly}
                checked={insertOrdered}
                onChange={(e) => setInsertOrdered(e.target.checked)}
                className="h-3 w-3 accent-accent"
              />
              顺序写入（遇错即停）
            </label>
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget}
              onClick={() => void handleBulkInsert()}
              className={BUTTON_CLASS}
            >
              批量插入
            </button>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-panel/60 p-2.5">
          <div className="mb-1.5 text-2xs font-semibold text-slate-300">
            批量更新（update_many，需操作符）
          </div>
          <input
            aria-label="批量更新筛选条件"
            type="text"
            disabled={busy || connection.readOnly}
            value={updateFilter}
            onChange={(e) => setUpdateFilter(e.target.value)}
            placeholder='筛选条件，如 {"status": "pending"}'
            className={`${INPUT_CLASS} mb-1.5`}
          />
          <textarea
            aria-label="批量更新文档 JSON"
            rows={2}
            disabled={busy || connection.readOnly}
            value={updateDoc}
            onChange={(e) => setUpdateDoc(e.target.value)}
            className={`${INPUT_CLASS} resize-y leading-relaxed`}
          />
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget}
              onClick={() => void handleBulkUpdate()}
              className={BUTTON_CLASS}
            >
              批量更新
            </button>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-panel/60 p-2.5">
          <div className="mb-1.5 text-2xs font-semibold text-slate-300">
            批量删除（delete_many，必须带筛选）
          </div>
          <input
            aria-label="批量删除筛选条件"
            type="text"
            disabled={busy || connection.readOnly}
            value={deleteFilter}
            onChange={(e) => setDeleteFilter(e.target.value)}
            placeholder='筛选条件，如 {"status": "expired"}'
            className={`${INPUT_CLASS} mb-1.5`}
          />
          <p className="text-2xs text-slate-500">
            禁止空筛选（{"{}"}）全集合删除；经服务端风控确认后执行。
          </p>
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget}
              onClick={() => void handleBulkDelete()}
              className={DANGER_CLASS}
            >
              批量删除
            </button>
          </div>
        </div>
      </div>

      {/* BSON 恢复 */}
      <div className="rounded-lg border border-slate-800 bg-panel/60 p-2.5">
        <div className="mb-1.5 flex items-center gap-1.5 text-2xs font-semibold text-slate-300">
          <FileUp className="h-3.5 w-3.5 text-sky-400" />
          <span>流式 BSON 恢复（.bson / .bson.gz → {database}.{collection}）</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            aria-label="BSON 文件路径"
            type="text"
            disabled={busy || connection.readOnly}
            value={bsonPath}
            onChange={(e) => setBsonPath(e.target.value)}
            placeholder="选择或输入 .bson / .bson.gz 文件路径"
            className={`${INPUT_CLASS} min-w-48 flex-1`}
          />
          <button
            type="button"
            disabled={busy || connection.readOnly}
            onClick={() => void pickBsonFile()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-surface px-2.5 py-1.5 text-2xs text-slate-200 hover:bg-elevated disabled:opacity-45"
          >
            <FolderOpen className="h-3 w-3" />
            选择文件
          </button>
          <input
            aria-label="BSON 恢复批大小"
            type="number"
            min={1}
            max={5000}
            disabled={busy || connection.readOnly}
            value={batchSize}
            onChange={(e) => setBatchSize(e.target.value)}
            className="w-20 rounded-lg border border-slate-700 bg-surface px-2 py-1.5 font-mono text-2xs text-slate-100 outline-none focus:border-accent"
          />
          <label className="inline-flex items-center gap-1 text-2xs text-slate-400">
            <input
              type="checkbox"
              disabled={busy || connection.readOnly}
              checked={dropBefore}
              onChange={(e) => setDropBefore(e.target.checked)}
              className="h-3 w-3 accent-accent"
            />
            恢复前清空集合
          </label>
          {busy && taskIdRef.current ? (
            <button
              type="button"
              onClick={() => void cancelRestore()}
              className="rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-2xs text-red-300 hover:bg-red-500/20"
            >
              取消恢复
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || connection.readOnly || !hasTarget || !bsonPath.trim()}
              onClick={() => void handleRestoreBson()}
              className={BUTTON_CLASS}
            >
              开始恢复
            </button>
          )}
        </div>
        {progress && busy && (
          <div className="mt-2 space-y-1 rounded-lg border border-slate-800 bg-surface px-2.5 py-2 text-2xs text-slate-300">
            <div className="flex items-center gap-2">
              <Loader2 className="h-3 w-3 animate-spin text-accent" />
              <span className="min-w-0 flex-1 truncate">{progress.message}</span>
              {percent !== null && <span className="tabular-nums text-accent">{percent}%</span>}
            </div>
            {percent !== null && (
              <div className="h-1 overflow-hidden rounded-full bg-elevated">
                <div className="h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
