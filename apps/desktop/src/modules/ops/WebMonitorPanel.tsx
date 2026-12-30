import { useCallback, useEffect, useState } from "react";
import { Activity, Bell, Plus, RefreshCw, Send, Trash2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type {
  MonitorChannelKind,
  WebMonitorSnapshot,
  WebMonitorTask,
} from "../../types/oxihelm";

interface WebMonitorPanelProps {
  onNotify: (msg: string) => void;
}

/**
 * 运维 → 网页监控面板：支持多任务可用性探测、响应耗时、20 格历史条及飞书 / 自定义 Webhook 告警通知。
 */
export function WebMonitorPanel({ onNotify }: WebMonitorPanelProps) {
  const [snapshot, setSnapshot] = useState<WebMonitorSnapshot>({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 添加/编辑监控弹窗
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("https://");
  const [intervalSecs, setIntervalSecs] = useState(60);
  const [timeoutSecs, setTimeoutSecs] = useState(10);
  const [failThreshold, setFailThreshold] = useState(2);
  const [keyword, setKeyword] = useState("");
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);

  // 通知设置弹窗
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [addingChannel, setAddingChannel] = useState(false);
  const [chName, setChName] = useState("");
  const [chKind, setChKind] = useState<MonitorChannelKind>("feishu");
  const [chUrl, setChUrl] = useState("");

  const loadSnapshot = useCallback(async () => {
    setError(null);
    try {
      const snap = await oxiBridge.opsMonitorSnapshot();
      setSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const handleCheckAll = async (taskId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const snap = await oxiBridge.opsMonitorCheckNow(taskId ?? null);
      setSnapshot(snap);
      onNotify(taskId ? "已完成单项监控检测" : "已完成全部启用任务检测");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const openAddTask = () => {
    setEditingId(null);
    setName("");
    setUrl("https://");
    setIntervalSecs(60);
    setTimeoutSecs(10);
    setFailThreshold(2);
    setKeyword("");
    setChannelIds([]);
    setEnabled(true);
    setTaskModalOpen(true);
  };

  const openEditTask = (task: WebMonitorTask) => {
    setEditingId(task.id);
    setName(task.name);
    setUrl(task.url);
    setIntervalSecs(task.intervalSecs);
    setTimeoutSecs(task.timeoutSecs);
    setFailThreshold(task.failThreshold);
    setKeyword(task.keyword ?? "");
    setChannelIds(task.channelIds);
    setEnabled(task.enabled);
    setTaskModalOpen(true);
  };

  const handleSaveTask = async () => {
    setError(null);
    try {
      const snap = await oxiBridge.opsMonitorSaveTask({
        id: editingId,
        name: name.trim(),
        url: url.trim(),
        intervalSecs,
        timeoutSecs,
        failThreshold,
        keyword: keyword.trim() || null,
        channelIds,
        enabled,
      });
      setSnapshot(snap);
      setTaskModalOpen(false);
      onNotify("监控任务已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTask = async (id: string) => {
    try {
      const snap = await oxiBridge.opsMonitorDeleteTask(id);
      setSnapshot(snap);
      onNotify("已删除监控任务");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleTask = async (task: WebMonitorTask) => {
    try {
      const snap = await oxiBridge.opsMonitorSaveTask({
        id: task.id,
        name: task.name,
        url: task.url,
        intervalSecs: task.intervalSecs,
        timeoutSecs: task.timeoutSecs,
        failThreshold: task.failThreshold,
        keyword: task.keyword,
        channelIds: task.channelIds,
        enabled: !task.enabled,
      });
      setSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveChannel = async () => {
    setError(null);
    try {
      const snap = await oxiBridge.opsMonitorSaveChannel({
        name: chName.trim(),
        kind: chKind,
        webhookUrl: chUrl.trim(),
        enabled: true,
      });
      setSnapshot(snap);
      setAddingChannel(false);
      setChName("");
      setChUrl("");
      onNotify("通知通道已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteChannel = async (id: string) => {
    try {
      const snap = await oxiBridge.opsMonitorDeleteChannel(id);
      setSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTestChannel = async (id: string) => {
    try {
      const msg = await oxiBridge.opsMonitorTestChannel(id);
      onNotify(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleChannelSelection = (id: string) => {
    setChannelIds((prev) => (prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]));
  };

  return (
    <div className="flex-1 overflow-y-auto bg-canvas/45 p-7">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
                <Activity className="h-6 w-6 text-accent" />
                网页监控
              </h2>
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                正常 {snapshot.upCount}
              </span>
              <span className="rounded-full border border-rose-500/35 bg-rose-500/12 px-2.5 py-0.5 text-xs font-medium text-rose-500">
                异常 {snapshot.downCount}
              </span>
              <span className="rounded-full border border-slate-700 bg-panel px-2.5 py-0.5 text-xs text-slate-400">
                共 {snapshot.totalCount} 项
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={loading}
                onClick={() => void handleCheckAll()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
                刷新
              </button>
              <button
                type="button"
                onClick={() => setNotifyOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated"
              >
                <Bell className="h-4 w-4" />
                通知设置
              </button>
              <button
                type="button"
                onClick={openAddTask}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <Plus className="h-4 w-4" />
                添加监控
              </button>
            </div>
          </div>
          <p className="text-sm text-slate-500">
            从本机手动或按需检查，连续失败达到阈值或恢复时通过 Webhook 或飞书通知。
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-500"
          >
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => setError(null)}
              className="shrink-0 rounded-md p-0.5 text-red-500/80 transition hover:bg-red-500/15 hover:text-red-500"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {snapshot.tasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-800 bg-surface px-6 py-16 text-center">
            <Activity className="h-9 w-9 text-slate-400" />
            <div className="text-base font-bold text-slate-100">暂无监控任务</div>
            <p className="text-sm text-slate-500">添加网页地址后，可查看可用性、响应时间和最近检查记录</p>
          </div>
        ) : (
          <div className="space-y-3">
            {snapshot.tasks.map((task) => {
              const badgeCls =
                task.status === "up"
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                  : task.status === "down"
                    ? "bg-rose-500/15 text-rose-500"
                    : "bg-elevated text-slate-500";
              const statusLabel =
                task.status === "up" ? "正常" : task.status === "down" ? "异常" : "待检测";
              const bars = Array.from({ length: 20 }, (_, idx) => {
                const histOffset = task.history.length - 20 + idx;
                return histOffset >= 0 ? task.history[histOffset] : null;
              });

              return (
                <div
                  key={task.id}
                  className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-bold text-slate-100">{task.name}</span>
                        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${badgeCls}`}>
                          {statusLabel}
                        </span>
                        {task.lastLatencyMs !== null && (
                          <span className="font-mono text-xs text-slate-400">{task.lastLatencyMs} ms</span>
                        )}
                        <span className="font-mono text-xs text-slate-500">可用率 {task.uptimePercent}%</span>
                      </div>
                      <div className="truncate font-mono text-xs text-slate-400">{task.url}</div>
                      {task.lastMessage && (
                        <div className="text-xs text-slate-500">{task.lastMessage}</div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-400">
                        <input
                          type="checkbox"
                          checked={task.enabled}
                          onChange={() => void handleToggleTask(task)}
                          className="accent-accent"
                        />
                        启用
                      </label>
                      <button
                        type="button"
                        onClick={() => void handleCheckAll(task.id)}
                        className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
                      >
                        立即检测
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditTask(task)}
                        className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${task.name}`}
                        onClick={() => void handleDeleteTask(task.id)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-500"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {/* 20 格最近检查历史状态条 */}
                  <div className="grid grid-cols-20 gap-1">
                    {bars.map((rec, i) => (
                      <div
                        key={i}
                        title={rec ? `${rec.checkedAt} · ${rec.latencyMs}ms · ${rec.message}` : "暂无记录"}
                        className={`h-2.5 rounded-sm ${
                          !rec ? "bg-elevated" : rec.ok ? "bg-emerald-500" : "bg-rose-500"
                        }`}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 添加/编辑监控任务弹窗 */}
      {taskModalOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          onClose={() => setTaskModalOpen(false)}
        >
          <div
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">
                {editingId ? "编辑监控" : "添加监控"}
              </h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setTaskModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">名称</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="官网"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs text-slate-400">地址</span>
                <input
                  type="text"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
                />
              </label>

              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">间隔（秒）</span>
                  <input
                    type="number"
                    min={10}
                    value={intervalSecs}
                    onChange={(e) => setIntervalSecs(Number(e.target.value) || 60)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">超时（秒）</span>
                  <input
                    type="number"
                    min={2}
                    max={60}
                    value={timeoutSecs}
                    onChange={(e) => setTimeoutSecs(Number(e.target.value) || 10)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">连续失败告警</span>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={failThreshold}
                    onChange={(e) => setFailThreshold(Number(e.target.value) || 2)}
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-xs text-slate-400">关键字（可选，页面里必须包含）</span>
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder="留空则只看能否打开，HTTP 2xx/3xx 视为正常"
                  className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
                />
              </label>

              <div className="space-y-1.5">
                <span className="text-xs text-slate-400">通知</span>
                {snapshot.channels.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-700 bg-panel px-3 py-2 text-xs text-slate-500">
                    先在「通知设置」里添加飞书或 Webhook
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {snapshot.channels.map((ch) => (
                      <label key={ch.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs text-slate-200">
                        <input
                          type="checkbox"
                          checked={channelIds.includes(ch.id)}
                          onChange={() => toggleChannelSelection(ch.id)}
                          className="accent-accent"
                        />
                        {ch.name}
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="accent-accent"
                />
                启用
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setTaskModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-sm text-slate-300"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveTask()}
                className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg"
              >
                保存
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* 通知设置弹窗 */}
      {notifyOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          onClose={() => setNotifyOpen(false)}
        >
          <div
            className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">通知</h3>
              <button
                type="button"
                aria-label="关闭通知弹窗"
                onClick={() => setNotifyOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-elevated"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs text-slate-500">
              飞书填机器人 Webhook。自定义 Webhook 会收到 JSON：monitor、url、status、message、time。
            </p>

            {!addingChannel ? (
              <button
                type="button"
                onClick={() => setAddingChannel(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-sm font-semibold text-accent-fg"
              >
                <Plus className="h-4 w-4" />
                添加通知
              </button>
            ) : (
              <div className="space-y-2.5 rounded-xl border border-slate-800 bg-panel p-4 text-sm">
                <div className="grid grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={chName}
                    onChange={(e) => setChName(e.target.value)}
                    placeholder="通道名称（如 飞书运维群）"
                    className="rounded-lg border border-slate-700 bg-surface px-3 py-1.5 text-slate-100 outline-none focus:border-accent"
                  />
                  <select
                    aria-label="通知类型"
                    value={chKind}
                    onChange={(e) => setChKind(e.target.value as MonitorChannelKind)}
                    className="rounded-lg border border-slate-700 bg-surface px-3 py-1.5 text-slate-100"
                  >
                    <option value="feishu">飞书机器人</option>
                    <option value="webhook">自定义 Webhook</option>
                  </select>
                </div>
                <input
                  type="text"
                  value={chUrl}
                  onChange={(e) => setChUrl(e.target.value)}
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                  className="w-full rounded-lg border border-slate-700 bg-surface px-3 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setAddingChannel(false)}
                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveChannel()}
                    className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg"
                  >
                    保存通道
                  </button>
                </div>
              </div>
            )}

            {snapshot.channels.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-sm text-slate-500">
                还没有通知通道
              </div>
            ) : (
              <div className="space-y-2">
                {snapshot.channels.map((ch) => (
                  <div
                    key={ch.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-panel px-4 py-2.5 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-100">
                        {ch.name}{" "}
                        <span className="ml-1 rounded bg-elevated px-1.5 py-0.5 text-xs text-slate-400">
                          {ch.kind === "feishu" ? "飞书" : "Webhook"}
                        </span>
                      </div>
                      <div className="truncate font-mono text-xs text-slate-500">{ch.webhookUrl}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleTestChannel(ch.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-elevated"
                      >
                        <Send className="h-3 w-3" />
                        测试
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteChannel(ch.id)}
                        className="rounded-lg p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
}
