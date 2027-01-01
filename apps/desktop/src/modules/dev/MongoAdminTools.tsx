import { useCallback, useEffect, useState } from "react";
import { Layers, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { MongoAggregateResultView } from "./MongoAggregateResultView";
import { MongoCrudTools } from "./MongoCrudTools";
import { buildMongoCreateIndexRiskSql } from "./mongoAggregateTable";
import type { ConnectionSummary, RiskAssessInput, RiskAssessment } from "../../types/oxihelm";
import { blockReadOnlyWrite, isReadOnlyConnection, READ_ONLY_TOOLTIP } from "./readOnly";

export interface MongoAdminToolsProps {
  connection: ConnectionSummary;
  database: string;
  collection: string;
  onNotify: (msg: string) => void;
  onRequestRisk: (
    req: RiskAssessInput,
    assessment: RiskAssessment,
    run: (confirmPhrase?: string) => Promise<void>,
  ) => void;
  /** 集合/文档结构变更后刷新对象树（由 MongoPanel 注入）。 */
  onRefreshSchema?: () => Promise<void> | void;
}

interface MongoIndexItem {
  name: string;
  keysText: string;
  unique: boolean;
}

/** MongoDB 聚合管道与索引管理扩展面板（挂载在「字段与索引」视图下方）。 */
export function MongoAdminTools({
  connection,
  database,
  collection,
  onNotify,
  onRequestRisk,
  onRefreshSchema,
}: MongoAdminToolsProps) {
  const [pipeline, setPipeline] = useState('[{"$match": {}}, {"$limit": 20}]');
  const [aggResult, setAggResult] = useState<unknown[]>([]);
  const [aggLoading, setAggLoading] = useState(false);
  const [aggError, setAggError] = useState<string | null>(null);
  const [indexes, setIndexes] = useState<MongoIndexItem[]>([]);
  const [idxLoading, setIdxLoading] = useState(false);
  const [idxError, setIdxError] = useState<string | null>(null);
  const [keysJson, setKeysJson] = useState('{"email": 1}');
  const [unique, setUnique] = useState(false);
  const [indexName, setIndexName] = useState("");
  const readOnly = isReadOnlyConnection(connection);

  const loadIndexes = useCallback(async () => {
    if (!database.trim() || !collection.trim()) return;
    setIdxLoading(true);
    setIdxError(null);
    try {
      const raw = await oxiBridge.mongoListIndexes(connection.id, database, collection);
      const parsed = raw.map((item) => ({
        name: String(item.name ?? ""),
        keysText: JSON.stringify(item.keys ?? {}),
        unique: Boolean(item.unique),
      }));
      setIndexes(parsed);
    } catch (e) {
      setIdxError(e instanceof Error ? e.message : String(e));
    } finally {
      setIdxLoading(false);
    }
  }, [connection.id, database, collection]);

  useEffect(() => {
    void loadIndexes();
  }, [loadIndexes]);

  const runAggregate = async () => {
    setAggLoading(true);
    setAggError(null);
    try {
      const res = await oxiBridge.mongoAggregate({
        connectionId: connection.id,
        database,
        collection,
        pipelineJson: pipeline,
        limit: 200,
      });
      const docs = Array.isArray(res.documents) ? res.documents : [];
      setAggResult(docs);
    } catch (e) {
      setAggError(e instanceof Error ? e.message : String(e));
    } finally {
      setAggLoading(false);
    }
  };

  const handleCreateIndex = async () => {
    if (blockReadOnlyWrite(connection, "创建 MongoDB 索引", onNotify)) return;
    const target = `${database.trim()}.${collection.trim()}`;
    // 风控伪 SQL 需覆盖全部复合键方向、UNIQUE 与索引名，与后端 build_mongo_create_index_risk_sql 口径一致
    const built = buildMongoCreateIndexRiskSql(keysJson, unique, indexName, target);
    if (!built.ok) {
      setIdxError(built.error);
      return;
    }
    const riskSql = built.sql;
    const req: RiskAssessInput = {
      domain: "sql",
      command: riskSql,
      env: connection.env,
      targetName: connection.name,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      const run = async (confirmPhrase?: string) => {
        try {
          await oxiBridge.mongoCreateIndex({
            connectionId: connection.id,
            database,
            collection,
            keysJson,
            unique,
            indexName: indexName.trim() || null,
            confirmed: true,
            confirmPhrase: confirmPhrase ?? null,
          });
          onNotify(`已创建索引${indexName.trim() ? ` ${indexName.trim()}` : ""}`);
          setIndexName("");
          await loadIndexes();
        } catch (e) {
          setIdxError(e instanceof Error ? e.message : String(e));
        }
      };
      if (assessment.requiresConfirmation) {
        onRequestRisk(req, assessment, run);
      } else {
        await run();
      }
    } catch (e) {
      setIdxError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDropIndex = async (name: string) => {
    if (blockReadOnlyWrite(connection, "删除 MongoDB 索引", onNotify)) return;
    const target = `${database.trim()}.${collection.trim()}`;
    const riskSql = `DROP INDEX ${name} ON ${target}`;
    const req: RiskAssessInput = {
      domain: "sql",
      command: riskSql,
      env: connection.env,
      targetName: connection.name,
    };
    try {
      const assessment = await oxiBridge.assessCommandRisk(req);
      const run = async (confirmPhrase?: string) => {
        try {
          await oxiBridge.mongoDropIndex({
            connectionId: connection.id,
            database,
            collection,
            indexName: name,
            confirmed: true,
            confirmPhrase: confirmPhrase ?? null,
          });
          onNotify(`已删除索引 ${name}`);
          await loadIndexes();
        } catch (e) {
          setIdxError(e instanceof Error ? e.message : String(e));
        }
      };
      if (assessment.requiresConfirmation) {
        onRequestRisk(req, assessment, run);
      } else {
        await run();
      }
    } catch (e) {
      setIdxError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div id="mongo-admin-tools" className="space-y-4">
      <MongoCrudTools
        connection={connection}
        database={database}
        collection={collection}
        onNotify={onNotify}
        onRequestRisk={onRequestRisk}
        onRefreshSchema={onRefreshSchema}
      />
      <section className="rounded-xl border border-slate-800 bg-elevated/20 p-3.5">
        <div className="mb-2 flex items-center justify-between">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
            <Layers className="h-3.5 w-3.5 text-accent" />
            聚合管道（只读，禁止 $out/$merge）
          </h4>
          <button
            type="button"
            disabled={aggLoading}
            onClick={() => void runAggregate()}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-fg disabled:opacity-50"
          >
            {aggLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            执行聚合
          </button>
        </div>
        <textarea
          id="mongo-aggregate-pipeline"
          aria-label="MongoDB 聚合管道 JSON"
          value={pipeline}
          onChange={(e) => setPipeline(e.target.value)}
          rows={3}
          className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
        />
        {aggError && <p className="mt-2 text-2xs text-red-400">{aggError}</p>}
        {aggResult.length > 0 && <MongoAggregateResultView documents={aggResult} />}
      </section>

      <section className="rounded-xl border border-slate-800 bg-elevated/20 p-3.5">
        <div className="mb-2 flex items-center justify-between">
          <h4 className="text-xs font-semibold text-slate-100">索引管理（增删经风控确认）</h4>
          <button
            type="button"
            onClick={() => void loadIndexes()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2 py-1 text-2xs text-slate-300 hover:bg-elevated"
          >
            <RefreshCw className={`h-3 w-3 ${idxLoading ? "animate-spin" : ""}`} />
            刷新索引
          </button>
        </div>
        {idxError && <p className="mb-2 text-2xs text-red-400">{idxError}</p>}
        {indexes.length > 0 && (
          <ul className="mb-3 space-y-1.5">
            {indexes.map((idx) => (
              <li
                key={idx.name}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-panel px-3 py-1.5 text-2xs"
              >
                <span className="font-mono text-slate-200">
                  {idx.name} <span className="text-slate-400">({idx.keysText})</span>
                  {idx.unique && <span className="ml-1.5 text-amber-400">UNIQUE</span>}
                </span>
                {idx.name !== "_id_" && (
                  <button
                    type="button"
                    disabled={readOnly}
                    title={readOnly ? READ_ONLY_TOOLTIP : undefined}
                    onClick={() => void handleDropIndex(idx.name)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-red-400 hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" />
                    删除
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          <input
            aria-label="索引键 JSON"
            value={keysJson}
            onChange={(e) => setKeysJson(e.target.value)}
            className="rounded-lg border border-slate-700 bg-code px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent md:col-span-2"
          />
          <input
            aria-label="索引名称（可选）"
            placeholder="索引名称（可选）"
            value={indexName}
            onChange={(e) => setIndexName(e.target.value)}
            className="rounded-lg border border-slate-700 bg-code px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
          />
        </div>
        <div className="mt-2 flex items-center justify-between">
          <label className="flex items-center gap-1.5 text-2xs text-slate-300">
            <input
              type="checkbox"
              checked={unique}
              onChange={(e) => setUnique(e.target.checked)}
            />
            唯一索引（UNIQUE）
          </label>
          <button
            type="button"
            disabled={readOnly}
            title={readOnly ? READ_ONLY_TOOLTIP : undefined}
            onClick={() => void handleCreateIndex()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-2xs font-medium text-slate-100 hover:border-accent/50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3 w-3 text-accent" />
            新增索引
          </button>
        </div>
      </section>
    </div>
  );
}
