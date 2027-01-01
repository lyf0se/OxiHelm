import type {
  ConnectionSummary,
  DbColumnMeta,
  DbObjectNode,
  DbTableStructure,
  RedisKeyDetail,
  RiskAssessInput,
  RiskAssessment,
} from "../../types/oxihelm";
import type { CellEditorDraft } from "../devSqlMutation";
import type { TableViewerTab } from "./helpers";

/**
 * 开发工作台的共享状态类型：由 DevWorkbench 持有状态，拆分出的子组件通过 props 复用同一份类型定义。
 */

/** 风控口令确认弹窗状态（L2 高危操作）。 */
export interface PendingRiskState {
  req: RiskAssessInput;
  assessment: RiskAssessment;
  run: (confirmPhrase?: string) => Promise<void>;
}

/** 表数据新增 / 修改弹窗状态。 */
export interface RowEditorState {
  mode: "insert" | "edit";
  conn: ConnectionSummary;
  tabId: string;
  database: string;
  tableName: string;
  columns: string[];
  colMetaMap: Map<string, DbColumnMeta>;
  originalRow?: unknown[];
  originalColumns?: string[];
  structure: DbTableStructure | null;
  focusColumn?: string | null;
}

/** 行内编辑态：既有行的单元格草稿。 */
export interface ExistingInlineCellEdit {
  kind: "existing";
  tabId: string;
  rowIndex: number;
  colIndex: number;
  colName: string;
  value: string;
  isNull: boolean;
  originalDraft: CellEditorDraft;
}

/** 行内编辑态：新增草稿行的单元格录入。 */
export interface InsertInlineCellEdit {
  kind: "insert";
  tabId: string;
  tempId: string;
  colIndex: number;
  colName: string;
  value: string;
  isNull: boolean;
  useDefault: boolean;
}

/** 当前正在编辑的单元格（既有行或新增草稿行）。 */
export type ActiveInlineCell = ExistingInlineCellEdit | InsertInlineCellEdit;

/** 当前页列值筛选弹窗状态。 */
export interface ColumnFilterState {
  tabId: string;
  colName: string;
  colIndex: number;
  search: string;
}

/** Redis 键值文本视图模式。 */
export type RedisValueViewMode = "decoded" | "text" | "hex";

/** Redis 图形化新增 / 编辑键弹窗状态。 */
export interface RedisEditorState {
  mode: "create" | "edit";
  conn: ConnectionSummary;
  dbIndex: number;
  detail?: RedisKeyDetail | null;
}

/** SQL 流式导入 / 转储弹窗状态。 */
export interface SqlIoModalState {
  mode: "dump" | "import";
  conn: ConnectionSummary;
  database: string;
  initialTables?: string[];
}

/** 表数据网格右键菜单命中的既有行单元格。 */
export interface TableContextMenuExistingTarget {
  kind: "existing";
  rowIndex: number;
  colIndex: number;
  colName: string;
  cellText: string;
  cellRaw: unknown;
  meta?: DbColumnMeta;
  row: unknown[];
  hasPending: boolean;
}

/** 表数据网格右键菜单命中的新增草稿行。 */
export interface TableContextMenuInsertTarget {
  kind: "insert";
  tempId: string;
}

/** 表数据网格右键菜单目标。 */
export type TableContextMenuTarget =
  | TableContextMenuExistingTarget
  | TableContextMenuInsertTarget;

/** 表数据网格右键菜单状态。 */
export interface TableContextMenuState {
  x: number;
  y: number;
  conn: ConnectionSummary;
  tab: TableViewerTab;
  target: TableContextMenuTarget;
}

/** SQL 编辑器自动补全候选（前缀位置 + 候选词）。 */
export interface SqlCompletionInfo {
  start: number;
  prefix: string;
  items: string[];
}

/** 表查看器右侧单元格详情抽屉状态。 */
export interface InspectedCellState {
  tabId: string;
  rowIndex: number;
  colIndex: number;
  colName: string;
  originalRaw: unknown;
  currentValue: string;
  currentIsNull: boolean;
  meta?: DbColumnMeta;
}

/** 左侧对象树右键菜单目标（库节点、表/视图节点或例程/触发器/序列/事件对象节点）。 */
export type SchemaContextMenuTarget =
  | { kind: "database"; database: string }
  | { kind: "table"; database: string; tableName: string; tableType: string }
  | { kind: "object"; database: string; object: DbObjectNode };

/** 左侧对象树右键菜单状态。 */
export interface SchemaContextMenuState {
  x: number;
  y: number;
  conn: ConnectionSummary;
  target: SchemaContextMenuTarget;
}

/** 可视化表结构设计器弹窗状态。 */
export interface TableDesignerState {
  mode: "create" | "alter";
  conn: ConnectionSummary;
  database: string;
  structure?: DbTableStructure | null;
}

/** CSV / JSON 向导式数据导入弹窗状态。 */
export interface DataImportModalState {
  conn: ConnectionSummary;
  database: string;
  tableName: string;
  structure?: DbTableStructure | null;
}
