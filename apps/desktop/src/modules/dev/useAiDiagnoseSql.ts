import { useCallback, useRef } from "react";
import { oxiBridge } from "../../lib/bridge";
import type { ConnectionSummary, DbSchemaTree } from "../../types/oxihelm";

/** SQL 报错的一键 AI 诊断上下文（仅作用于报错所在标签）。 */
export interface AiDiagnoseSqlArgs {
  connection: ConnectionSummary | null;
  lastFailedSql: {
    connId: string;
    tabId: string;
    sql: string;
    error: string;
  } | null;
  activeTabId: string;
  currentSchema: DbSchemaTree | null;
  updateActiveSql: (sql: string) => void;
  setError: (message: string | null) => void;
  setLastFailedSql: (value: null) => void;
  setAiDiagnosing: (value: boolean) => void;
  onNotify: (message: string) => void;
}

/**
 * 生成「AI 诊断修复 SQL」回调：仅当报错属于当前活动查询标签时生效，
 * 携带错误详情与当前库表 Schema 请求 AI 诊断并回填修复后的 SQL。
 */
export function useAiDiagnoseSql(args: AiDiagnoseSqlArgs): () => Promise<void> {
  const latestRef = useRef(args);
  latestRef.current = args;
  return useCallback(async () => {
    const {
      connection,
      lastFailedSql,
      activeTabId,
      currentSchema,
      updateActiveSql,
      setError,
      setLastFailedSql,
      setAiDiagnosing,
      onNotify,
    } = latestRef.current;
    if (
      !connection ||
      !lastFailedSql ||
      lastFailedSql.connId !== connection.id ||
      lastFailedSql.tabId !== activeTabId
    ) {
      return;
    }
    setAiDiagnosing(true);
    try {
      const schemaHint = currentSchema
        ? currentSchema.databases
            .slice(0, 3)
            .map((d) => `${d.name}(${d.tables.map((t) => t.name).slice(0, 12).join(",")})`)
            .join("; ")
        : "";
      const reply = await oxiBridge.aiChat({
        messages: [
          {
            role: "user",
            content: `以下 ${connection.kind.toUpperCase()} SQL 执行报错，请定位原因并给出修复后的可执行 SQL 代码块：\n\n报错信息：${lastFailedSql.error}\n\n原始 SQL：\n\`\`\`sql\n${lastFailedSql.sql}\n\`\`\``,
          },
        ],
        connectionId: connection.id,
        extraContext: schemaHint || null,
      });
      const sqlAction = reply.actions.find((a) => a.domain === "sql");
      const codeMatch = reply.reply.match(/```(?:sql)?\s*([\s\S]*?)```/i);
      const fixedSql = (sqlAction?.command ?? codeMatch?.[1] ?? "").trim();
      if (fixedSql) {
        updateActiveSql(fixedSql);
        setError(null);
        setLastFailedSql(null);
        onNotify("AI 已诊断并回填修复后的 SQL，请复核后执行");
      } else {
        onNotify(reply.reply.slice(0, 120) || "AI 未返回可直接执行的修复 SQL");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiDiagnosing(false);
    }
  }, []);
}
