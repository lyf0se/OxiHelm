import { RedisKeyEditorModal } from "../../components/RedisKeyEditorModal";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import { SqlIoModal } from "../../components/SqlIoModal";
import { TableRowEditorModal } from "../../components/TableRowEditorModal";
import type { RedisKeyEditorSubmitPayload } from "../../components/RedisKeyEditorModal";
import type { ConnectionSummary, DbSchemaTree } from "../../types/oxihelm";
import type { PendingRiskState, RedisEditorState, RowEditorState, SqlIoModalState } from "./types";
import type { Dispatch, SetStateAction } from "react";

/**
 * 开发工作台的写操作弹窗集合：SQL 导入/转储、Redis 键编辑、行编辑器与风控口令确认。
 *
 * 由 DevWorkbench 拆分出的子组件，状态与副作用仍由 DevWorkbench 统一编排。
 */
export interface WorkbenchModalsProps {
  onNotify: (msg: string) => void;
  schemasByConn: Record<string, DbSchemaTree>;
  redisEditor: RedisEditorState | null;
  setRedisEditor: Dispatch<SetStateAction<RedisEditorState | null>>;
  redisEditorSubmitting: boolean;
  redisEditorError: string | null;
  setRedisEditorError: Dispatch<SetStateAction<string | null>>;
  pendingRisk: PendingRiskState | null;
  setPendingRisk: Dispatch<SetStateAction<PendingRiskState | null>>;
  rowEditor: RowEditorState | null;
  setRowEditor: Dispatch<SetStateAction<RowEditorState | null>>;
  rowEditorSubmitting: boolean;
  rowEditorError: string | null;
  setRowEditorError: Dispatch<SetStateAction<string | null>>;
  sqlIoModal: SqlIoModalState | null;
  setSqlIoModal: Dispatch<SetStateAction<SqlIoModalState | null>>;
  loadSchemaForConn: (conn: ConnectionSummary, isInitialOpen: boolean) => Promise<void>;
  handleSubmitRowEditor: (sql: string) => Promise<void>;
  handleCopyText: (text: string, label: string) => Promise<void>;
  handleSubmitRedisKeyEditor: (payload: RedisKeyEditorSubmitPayload) => Promise<void>;
}

export function WorkbenchModals({
  onNotify,
  schemasByConn,
  redisEditor,
  setRedisEditor,
  redisEditorSubmitting,
  redisEditorError,
  setRedisEditorError,
  pendingRisk,
  setPendingRisk,
  rowEditor,
  setRowEditor,
  rowEditorSubmitting,
  rowEditorError,
  setRowEditorError,
  sqlIoModal,
  setSqlIoModal,
  loadSchemaForConn,
  handleSubmitRowEditor,
  handleCopyText,
  handleSubmitRedisKeyEditor,
}: WorkbenchModalsProps) {
  return (
    <>
      {sqlIoModal && (
        <SqlIoModal
          mode={sqlIoModal.mode}
          connection={sqlIoModal.conn}
          database={sqlIoModal.database}
          availableTables={
            (schemasByConn[sqlIoModal.conn.id]?.databases.find(
              (d) => d.name === (sqlIoModal.database || "main"),
            )?.tables ?? [])
              .filter((t) => t.tableType.toUpperCase() === "TABLE")
              .map((t) => t.name)
          }
          initialTables={sqlIoModal.initialTables}
          onClose={() => setSqlIoModal(null)}
          onRequestRisk={(req, assessment, run) => setPendingRisk({ req, assessment, run })}
          onSuccess={(msg, refresh) => {
            onNotify(msg);
            if (refresh) {
              void loadSchemaForConn(sqlIoModal.conn, false);
            }
          }}
        />
      )}

      {redisEditor && (
        <RedisKeyEditorModal
          mode={redisEditor.mode}
          dbIndex={redisEditor.dbIndex}
          initialDetail={redisEditor.detail}
          submitting={redisEditorSubmitting}
          error={redisEditorError}
          onClose={() => {
            if (!redisEditorSubmitting) {
              setRedisEditor(null);
              setRedisEditorError(null);
            }
          }}
          onSubmit={(payload) => void handleSubmitRedisKeyEditor(payload)}
        />
      )}

      {rowEditor && (
        <TableRowEditorModal
          mode={rowEditor.mode}
          connection={rowEditor.conn}
          database={rowEditor.database}
          tableName={rowEditor.tableName}
          columns={rowEditor.columns}
          colMetaMap={rowEditor.colMetaMap}
          originalRow={rowEditor.originalRow}
          originalColumns={rowEditor.originalColumns}
          structure={rowEditor.structure}
          focusColumn={rowEditor.focusColumn}
          submitting={rowEditorSubmitting}
          error={rowEditorError}
          onClose={() => {
            if (!rowEditorSubmitting) {
              setRowEditor(null);
              setRowEditorError(null);
            }
          }}
          onSubmit={(sql) => void handleSubmitRowEditor(sql)}
          onCopySql={(sql) => void handleCopyText(sql, "预览 SQL")}
        />
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消拦截操作");
          }}
          onConfirm={(phrase) => {
            const action = pendingRisk.run;
            setPendingRisk(null);
            void action(phrase);
          }}
        />
      )}
    </>
  );
}
