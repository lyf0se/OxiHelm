import { useEffect, useState } from "react";
import { Braces, Check, Clock, Copy, KeyRound, Minimize2, Save, X } from "lucide-react";
import { isBinaryPlaceholder, isBinarySqlType } from "../devSqlMutation";
import { detectUnixTimestamp, inspectJsonCell, measureUtf8Size } from "./gridFormatters";
import { READ_ONLY_TOOLTIP } from "./readOnly";
import type { InspectedCellState } from "./types";

/**
 * 表查看器右侧单元格详情与 JSON / 长文本编辑器抽屉。
 *
 * - 支持自动识别并格式化 / 压缩 JSON；
 * - 自动识别 Unix 秒/毫秒时间戳并换算本地与 UTC 时间；
 * - 非只读视图与非二进制列时，可直接编辑并暂存到待提交行内修改（走事务批量提交与风控）。
 */
export interface CellInspectorDrawerProps {
  cell: InspectedCellState;
  isView: boolean;
  /** 连接是否处于只读模式（只读连接下禁用「暂存修改」）。 */
  readOnlyConnection?: boolean;
  onClose: () => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onStageEdit: (
    tabId: string,
    rowIndex: number,
    colName: string,
    originalRaw: unknown,
    nextValue: string,
    nextIsNull: boolean,
  ) => void;
}

export function CellInspectorDrawer({
  cell,
  isView,
  readOnlyConnection = false,
  onClose,
  onCopyText,
  onStageEdit,
}: CellInspectorDrawerProps) {
  const [draftValue, setDraftValue] = useState(cell.currentValue);
  const [draftIsNull, setDraftIsNull] = useState(cell.currentIsNull);
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    setDraftValue(cell.currentValue);
    setDraftIsNull(cell.currentIsNull);
    setJsonError(null);
  }, [cell.tabId, cell.rowIndex, cell.colName, cell.currentValue, cell.currentIsNull]);

  const isBinary =
    isBinaryPlaceholder(cell.originalRaw) || isBinarySqlType(cell.meta?.dataType);
  const readOnly = isView || isBinary || readOnlyConnection;
  const jsonInfo = draftIsNull ? null : inspectJsonCell(draftValue);
  const tsInfo = draftIsNull ? null : detectUnixTimestamp(draftValue);
  const sizeInfo = draftIsNull ? { chars: 0, bytes: 0 } : measureUtf8Size(draftValue);
  const isDirty = draftValue !== cell.currentValue || draftIsNull !== cell.currentIsNull;

  const handleFormatJson = () => {
    if (draftIsNull) return;
    try {
      const parsed: unknown = JSON.parse(draftValue);
      setDraftValue(JSON.stringify(parsed, null, 2));
      setJsonError(null);
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : "非法 JSON 格式");
    }
  };

  const handleMinifyJson = () => {
    if (draftIsNull) return;
    try {
      const parsed: unknown = JSON.parse(draftValue);
      setDraftValue(JSON.stringify(parsed));
      setJsonError(null);
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : "非法 JSON 格式");
    }
  };

  const handleSaveToPending = () => {
    if (readOnly) return;
    onStageEdit(
      cell.tabId,
      cell.rowIndex,
      cell.colName,
      cell.originalRaw,
      draftValue,
      draftIsNull,
    );
  };

  return (
    <aside
      aria-label="单元格详情查看器"
      className="flex w-80 shrink-0 flex-col border-l border-slate-800 bg-surface lg:w-96"
    >
      {/* 标题栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
            <span className="truncate font-mono">{cell.colName}</span>
            <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-2xs text-slate-400">
              #{cell.rowIndex + 1}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-2xs text-slate-400">
            {cell.meta?.dataType && (
              <span className="rounded bg-elevated px-1.5 py-0.5 font-mono">
                {cell.meta.dataType}
              </span>
            )}
            {cell.meta?.isPrimaryKey && (
              <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-300">
                <KeyRound className="h-2.5 w-2.5" />
                PK
              </span>
            )}
            {cell.meta?.nullable && (
              <span className="rounded bg-slate-800/70 px-1.5 py-0.5 text-slate-400">
                NULLABLE
              </span>
            )}
            {!draftIsNull && (
              <span className="font-mono text-slate-500">
                {sizeInfo.chars} 字符 · {sizeInfo.bytes} B
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          title="关闭单元格详情"
          onClick={onClose}
          className="rounded-md p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 字段注释与时间戳提示 */}
      {cell.meta?.comment && (
        <div className="border-b border-slate-800/80 bg-elevated/30 px-3 py-1.5 text-2xs text-slate-400">
          注释：{cell.meta.comment}
        </div>
      )}

      {tsInfo && (
        <div className="flex items-start gap-2 border-b border-slate-800/80 bg-accent-soft/20 px-3 py-2 text-2xs">
          <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold text-slate-200">
              识别为 Unix 时间戳（{tsInfo.unit === "ms" ? "毫秒" : "秒"}）
            </div>
            <div className="font-mono text-slate-300">本地：{tsInfo.localText}</div>
            <div className="truncate font-mono text-slate-400" title={tsInfo.isoUtc}>
              UTC：{tsInfo.isoUtc}
            </div>
          </div>
        </div>
      )}

      {/* 工具条 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-slate-800 px-3 py-1.5 text-2xs">
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={draftIsNull}
            onClick={handleFormatJson}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-slate-200 hover:bg-elevated disabled:opacity-40"
          >
            <Braces className="h-3 w-3 text-accent" />
            <span>格式化 JSON</span>
          </button>
          <button
            type="button"
            disabled={draftIsNull}
            onClick={handleMinifyJson}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-slate-300 hover:bg-elevated disabled:opacity-40"
          >
            <Minimize2 className="h-3 w-3" />
            <span>压缩</span>
          </button>
          {jsonInfo?.valid && jsonInfo.isStructured && (
            <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-400">
              <Check className="h-2.5 w-2.5" />
              JSON
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() =>
            void onCopyText(draftIsNull ? "NULL" : draftValue, `单元格 ${cell.colName}`)
          }
          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-panel px-2 py-0.5 text-slate-300 hover:bg-elevated hover:text-slate-100"
        >
          <Copy className="h-3 w-3" />
          <span>复制</span>
        </button>
      </div>

      {/* 主体文本区 */}
      <div className="flex min-h-0 flex-1 flex-col p-3">
        {draftIsNull ? (
          <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-slate-800 bg-code/60 text-center text-xs text-slate-500">
            <span className="rounded bg-elevated px-2 py-0.5 font-mono text-slate-400">NULL</span>
            {!readOnly && (
              <button
                type="button"
                onClick={() => {
                  setDraftIsNull(false);
                  setDraftValue("");
                }}
                className="mt-2 rounded-md border border-slate-700 bg-panel px-2.5 py-1 text-2xs text-slate-200 hover:bg-elevated"
              >
                转为文本编辑
              </button>
            )}
          </div>
        ) : (
          <textarea
            aria-label="单元格详情内容"
            title={readOnlyConnection ? READ_ONLY_TOOLTIP : undefined}
            value={draftValue}
            readOnly={readOnly}
            onChange={(e) => {
              setDraftValue(e.target.value);
              if (jsonError) setJsonError(null);
            }}
            spellCheck={false}
            className="min-h-[180px] flex-1 resize-none rounded-lg border border-slate-800 bg-code p-2.5 font-mono text-xs leading-relaxed text-slate-100 outline-none focus:border-accent"
          />
        )}

        {jsonError && (
          <div className="mt-2 rounded-md border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-2xs text-red-400">
            JSON 解析失败：{jsonError}
          </div>
        )}
      </div>

      {/* 底部操作栏 */}
      {!readOnly && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-800 px-3 py-2 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-slate-300">
            <input
              type="checkbox"
              checked={draftIsNull}
              onChange={(e) => {
                setDraftIsNull(e.target.checked);
                setJsonError(null);
              }}
              className="h-3.5 w-3.5 accent-accent"
            />
            <span>设为 NULL</span>
          </label>
          <button
            type="button"
            disabled={!isDirty}
            onClick={handleSaveToPending}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-45"
          >
            <Save className="h-3.5 w-3.5" />
            <span>暂存修改</span>
          </button>
        </div>
      )}
    </aside>
  );
}
