import { useEffect, useRef, useState } from "react";
import { ChevronDown, Clock, Database, FileText, GitBranch, ArrowLeftRight, Wrench } from "lucide-react";
import type { ConnectionSummary, DbDatabaseNode, RiskAssessment, RiskAssessInput } from "../../types/oxihelm";
import { DatabaseDocsModal } from "./DatabaseDocsModal";
import { FieldLineageLoader } from "./FieldLineageLoader";
import { ObjectBrowserLoader } from "./ObjectBrowserLoader";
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
  { kind: "transfer", label: "数据传输", title: "跨连接/跨库表数据传输向导（经 L1/L2 风控确认）", icon: ArrowLeftRight },
  { kind: "backup", label: "定时备份", title: "数据库定时备份与恢复（自动清理旧备份）", icon: Clock },
];

/** SQL 工作台顶栏的独立「工具」下拉：收敛文档 / 血缘 / 对象浏览器 / 数据传输 / 定时备份入口，不再挤占标签栏。 */
export function DevAnalysisToolbarButtons({
  conn,
  database,
  focusTable,
  onOpen,
}: DevAnalysisToolbarButtonsProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center px-1">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title="数据库辅助工具：文档 / 字段血缘 / 对象浏览器 / 数据传输 / 定时备份"
        onClick={() => setOpen((value) => !value)}
        className="inline-flex shrink-0 items-center gap-1 self-center rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs font-medium text-slate-300 transition hover:border-accent/50 hover:bg-elevated hover:text-accent"
      >
        <Wrench className="h-3 w-3 text-accent" />
        <span>工具</span>
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="数据库工具"
          className="absolute right-0 top-full z-40 mt-1 w-48 overflow-hidden rounded-xl border border-slate-700/90 bg-surface py-1 text-xs shadow-xl"
        >
            {TOOL_META.map(({ kind, label, title, icon: Icon }) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                title={title}
                onClick={() => {
                  setOpen(false);
                  onOpen({ kind, conn, database, focusTable });
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-elevated"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span>{label}</span>
              </button>
            ))}
        </div>
      )}
    </div>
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
    return (
      <ObjectBrowserLoader
        connection={target.conn}
        database={target.database}
        schema={schema}
        onClose={onClose}
        onCopyText={onCopyText}
        onRequestRisk={onRequestRisk}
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
