import { Clock, Database, FileText, GitBranch, ArrowLeftRight } from "lucide-react";
import type { ConnectionSummary, DbDatabaseNode, RiskAssessment, RiskAssessInput } from "../../types/oxihelm";
import { DatabaseDocsModal } from "./DatabaseDocsModal";
import { FieldLineageLoader } from "./FieldLineageLoader";
import { ObjectBrowserModal } from "./ObjectBrowserModal";
import { DataTransferModal } from "./DataTransferModal";
import { DbBackupModal } from "./DbBackupModal";

export type DevAnalysisKind = "docs" | "lineage" | "objects" | "transfer" | "backup";

export interface DevAnalysisTarget {
  kind: DevAnalysisKind;
  conn: ConnectionSummary;
  database: string;
  focusTable?: string;
}

export interface DevAnalysisToolbarButtonsProps {
  conn: ConnectionSummary;
  database: string;
  focusTable?: string;
  onOpen: (target: DevAnalysisTarget) => void;
}

const TOOL_META: Array<{ kind: DevAnalysisKind; label: string; title: string; icon: typeof FileText }> = [
  { kind: "docs", label: "数据库文档", title: "一键生成数据字典文档（Markdown / HTML / DBML，只读）", icon: FileText },
  { kind: "lineage", label: "字段血缘", title: "查看字段血缘与表依赖影响（只读）", icon: GitBranch },
  { kind: "objects", label: "对象浏览器", title: "列表/网格浏览与筛选全部对象（只读）", icon: Database },
];

/** SQL 工作台顶栏的只读/辅助分析工具入口。 */
export function DevAnalysisToolbarButtons({
  conn,
  database,
  focusTable,
  onOpen,
}: DevAnalysisToolbarButtonsProps) {
  return (
    <>
      {TOOL_META.map(({ kind, label, title, icon: Icon }) => (
        <button
          key={kind}
          type="button"
          title={title}
          onClick={() => onOpen({ kind, conn, database, focusTable })}
          className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
        >
          <Icon className="h-3 w-3 text-accent" />
          <span>{label}</span>
        </button>
      ))}
      <button
        type="button"
        title="跨连接/跨库表数据传输向导（经 L1/L2 风控确认）"
        onClick={() => onOpen({ kind: "transfer", conn, database })}
        className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
      >
        <ArrowLeftRight className="h-3 w-3 text-accent" />
        <span>数据传输</span>
      </button>
      <button type="button" title="数据库定时备份与恢复（自动清理旧备份）" onClick={() => onOpen({ kind: "backup", conn, database })} className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"><Clock className="h-3 w-3 text-accent" /><span>定时备份</span></button>
    </>
  );
}

export interface DevAnalysisModalsProps {
  target: DevAnalysisTarget | null;
  schema?: DbDatabaseNode;
  connections?: ConnectionSummary[];
  onClose: () => void;
  onNotify: (msg: string) => void;
  onCopyText?: (text: string, label: string) => Promise<void>;
  onJumpToTable: (conn: ConnectionSummary, database: string, tableName: string) => void;
  onRequestRisk?: (req: RiskAssessInput, assessment: RiskAssessment, run: (phrase?: string) => Promise<void>) => void;
}

/** 与顶栏入口配套的弹窗集合。 */
export function DevAnalysisModals({
  target,
  schema,
  connections = [],
  onClose,
  onNotify,
  onCopyText,
  onJumpToTable,
  onRequestRisk,
}: DevAnalysisModalsProps) {
  if (!target) return null;
  if (target.kind === "docs") {
    return (
      <DatabaseDocsModal
        connection={target.conn}
        database={target.database}
        onClose={onClose}
        onNotify={onNotify}
      />
    );
  }
  if (target.kind === "lineage") {
    return (
      <FieldLineageLoader
        connection={target.conn}
        database={target.database}
        focusTable={target.focusTable}
        onClose={onClose}
        onJumpToTable={(tableName) => {
          onClose();
          onJumpToTable(target.conn, target.database, tableName);
        }}
      />
    );
  }
  if (target.kind === "objects") {
    if (!schema) return null;
    return (
      <ObjectBrowserModal
        connName={target.conn.name}
        database={target.database}
        schema={schema}
        onClose={onClose}
        onCopyText={onCopyText}
        onOpenTable={(tableName) => {
          onClose();
          onJumpToTable(target.conn, target.database, tableName);
        }}
      />
    );
  }
  if (target.kind === "backup") {
    return (
      <DbBackupModal
        connections={connections.length > 0 ? connections : [target.conn]}
        defaultConnectionId={target.conn.id}
        onClose={onClose}
        onNotify={onNotify}
        onRequestRisk={onRequestRisk}
      />
    );
  }
  return (
    <DataTransferModal
      connections={connections.length > 0 ? connections : [target.conn]}
      onClose={onClose}
      onNotify={onNotify}
      onRequestRisk={onRequestRisk}
    />
  );
}
