import { useEffect } from "react";
import { Clock, RefreshCw, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { RiskConfirmModal } from "../../components/RiskConfirmModal";
import {
  describeSlowlogCommand,
  formatSlowlogDuration,
  formatSlowlogTimestamp,
} from "./redisAdmin";
import type { RedisPanelAdmin } from "./useRedisPanelAdmin";
import type { RedisSlowlogEntry } from "../../types/redisAdmin";

const SLOWLOG_COUNT_OPTIONS = [10, 20, 50, 128];

export interface RedisSlowlogDrawerProps {
  count: number;
  onCountChange: (count: number) => void;
  entries: RedisSlowlogEntry[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onClose: () => void;
}

/** Redis SLOWLOG GET 慢日志抽屉：id / 时间 / 耗时 / 客户端 / 命令摘要。 */
export function RedisSlowlogDrawer({
  count,
  onCountChange,
  entries,
  loading,
  error,
  onRefresh,
  onClose,
}: RedisSlowlogDrawerProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex justify-end bg-black/45 p-0 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Redis 慢日志"
        className="flex h-full w-full max-w-3xl flex-col overflow-hidden border-l border-slate-700/90 bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Clock className="h-4 w-4 text-accent" />
            <span>Redis 慢日志（SLOWLOG GET）</span>
          </div>
          <div className="flex items-center gap-1.5">
            <select
              aria-label="慢日志条数"
              value={count}
              onChange={(e) => onCountChange(Number(e.target.value))}
              className="rounded-md border border-slate-700 bg-panel px-2 py-1 font-mono text-2xs text-slate-200 outline-none focus:border-accent"
            >
              {SLOWLOG_COUNT_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  最近 {option} 条
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-1 text-2xs text-slate-300 hover:bg-elevated disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              aria-label="关闭慢日志"
              onClick={onClose}
              className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        {error && (
          <div
            role="alert"
            className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-2xs text-red-300"
          >
            读取慢日志失败：{error}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto p-3">
          {loading && entries.length === 0 ? (
            <div className="flex h-32 items-center justify-center gap-2 text-xs text-slate-400">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>正在读取慢日志...</span>
            </div>
          ) : entries.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-slate-500">
              暂无慢日志记录（或 slowlog-log-slower-than 未触发）
            </div>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-xs">
              <thead className="sticky top-0 bg-elevated text-2xs text-slate-300">
                <tr>
                  <th className="border-b border-slate-800 px-2.5 py-1.5">ID</th>
                  <th className="border-b border-slate-800 px-2.5 py-1.5">时间（UTC）</th>
                  <th className="border-b border-slate-800 px-2.5 py-1.5">耗时</th>
                  <th className="border-b border-slate-800 px-2.5 py-1.5">客户端</th>
                  <th className="border-b border-slate-800 px-2.5 py-1.5">命令摘要</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry, idx) => (
                  <tr key={`${entry.id}-${idx}`} className="border-b border-slate-800/60 align-top">
                    <td className="px-2.5 py-1.5 text-slate-400">{entry.id}</td>
                    <td className="whitespace-nowrap px-2.5 py-1.5 text-slate-300">
                      {formatSlowlogTimestamp(entry.timestamp)}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-1.5 text-amber-300">
                      {formatSlowlogDuration(entry.durationMicros)}
                    </td>
                    <td className="max-w-[140px] truncate px-2.5 py-1.5 text-slate-400" title={`${entry.clientAddr}${entry.clientName ? ` (${entry.clientName})` : ""}`}>
                      {entry.clientAddr || "-"}
                    </td>
                    <td className="px-2.5 py-1.5 text-slate-100" title={entry.command.join(" ")}>
                      {describeSlowlogCommand(entry.command) || "(空命令)"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}

/** Redis 面板管理浮层：风控确认弹窗 + 慢日志抽屉。 */
export function RedisAdminOverlays({ admin }: { admin: RedisPanelAdmin }) {
  return (
    <>
      {admin.pendingRisk && (
        <RiskConfirmModal
          request={admin.pendingRisk.request}
          assessment={admin.pendingRisk.assessment}
          onCancel={admin.cancelRisk}
          onConfirm={(phrase) => admin.resolveRisk(true, phrase)}
        />
      )}
      {admin.slowlogOpen && (
        <RedisSlowlogDrawer
          count={admin.slowlogCount}
          onCountChange={admin.setSlowlogCount}
          entries={admin.slowlogEntries}
          loading={admin.slowlogLoading}
          error={admin.slowlogError}
          onRefresh={() => void admin.refreshSlowlog()}
          onClose={admin.closeSlowlog}
        />
      )}
    </>
  );
}
