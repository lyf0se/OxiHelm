import { useCallback, useEffect, useState } from "react";
import { FolderOpen, MessageSquare, Minus, Plus, RefreshCw, XCircle } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import type { WechatStatusInfo } from "../../types/oxihelm";

const QUICK_COUNTS = [2, 3, 4, 5];

interface WechatMultiPanelProps {
  onNotify: (msg: string) => void;
}

/**
 * 微信多开面板：支持自动检测安装路径、选择主程序、快捷数量多开与风控保护的关闭全部实例。
 */
export function WechatMultiPanel({ onNotify }: WechatMultiPanelProps) {
  const [status, setStatus] = useState<WechatStatusInfo>({
    installedPath: null,
    runningCount: 0,
    runningPaths: [],
    detectedHint: "正在检测本机微信安装路径...",
  });
  const [exePath, setExePath] = useState("");
  const [count, setCount] = useState(2);
  const [closeFirst, setCloseFirst] = useState(true);
  const [detecting, setDetecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const detectStatus = useCallback(async (overwritePath = false) => {
    setDetecting(true);
    setError(null);
    try {
      const info = await oxiBridge.toolboxWechatStatus();
      setStatus(info);
      if (info.installedPath && (overwritePath || !exePath)) {
        setExePath(info.installedPath);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetecting(false);
    }
  }, [exePath]);

  useEffect(() => {
    void detectStatus(false);
    // 仅在首次挂载时自动检测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePickExe = async () => {
    setError(null);
    try {
      const selected = await oxiBridge.toolboxWechatPickExe();
      if (selected) {
        setExePath(selected);
        onNotify("已选择微信程序路径");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const executeLaunch = async (confirmed: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await oxiBridge.toolboxWechatLaunch({
        exePath: exePath.trim(),
        count,
        closeExistingFirst: closeFirst,
        confirmed,
      });
      onNotify(res.message);
      await detectStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const executeCloseAll = async (confirmed: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await oxiBridge.toolboxWechatCloseAll(confirmed);
      onNotify(res.message);
      await detectStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchClick = async () => {
    if (!exePath.trim()) {
      setError("请先自动检测或手动选择 Weixin.exe / WeChat.exe 路径");
      return;
    }
    await executeLaunch(true);
  };

  const handleCloseAllClick = async () => {
    await executeCloseAll(true);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[#07C160] text-white">
              <MessageSquare className="h-4 w-4" />
            </span>
            微信多开
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            无需修改微信安装包，一键同时启动多个微信客户端，适合工作号与个人号并行。
          </p>
        </div>

        <span className="inline-flex items-center rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3 py-1 text-sm font-medium text-emerald-600 dark:text-emerald-400">
          当前运行: {status.runningCount} 实例
        </span>
      </div>

      {/* 双栏布局：左路径探测 / 右实例控制 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-6 lg:col-span-7">
          <div className="space-y-2">
            <div className="text-sm font-bold text-slate-200">微信程序路径</div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={exePath}
                onChange={(e) => setExePath(e.target.value)}
                placeholder="例如 D:\Apps\Weixin\Weixin.exe"
                className="min-w-52 flex-1 rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => void handlePickExe()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择文件
              </button>
              <button
                type="button"
                onClick={() => void detectStatus(true)}
                disabled={detecting}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`} />
                自动检测
              </button>
            </div>
            <div className="text-xs text-slate-500">{status.detectedHint}</div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 border-t border-slate-800/80 pt-4 text-sm text-slate-200">
            <input
              type="checkbox"
              checked={closeFirst}
              onChange={(e) => setCloseFirst(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-accent"
            />
            <span>
              启动前清理已有微信进程
              <span className="text-slate-500">
                （若已登录单实例，建议保留勾选以确保弹出多个登录框）
              </span>
            </span>
          </label>
        </div>

        <div className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-800 bg-surface p-6 lg:col-span-5">
          <div className="space-y-3">
            <div className="text-sm font-bold text-slate-200">启动实例数量</div>
            <div className="flex flex-wrap items-center gap-2">
              {QUICK_COUNTS.map((n) => {
                const active = count === n;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setCount(n)}
                    className={`rounded-lg border px-3 py-1.5 text-sm font-medium transition ${
                      active
                        ? "border-accent bg-accent-soft font-semibold text-accent"
                        : "border-slate-800 bg-panel text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    {n} 个微信
                  </button>
                );
              })}

              <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel">
                <input
                  type="number"
                  aria-label="自定义微信多开数量"
                  min={1}
                  max={10}
                  value={count}
                  onChange={(e) => setCount(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                  className="w-12 bg-transparent py-1.5 pl-2.5 text-center font-mono text-sm text-slate-100 outline-none"
                />
                <button
                  type="button"
                  aria-label="减少多开数量"
                  onClick={() => setCount((c) => Math.max(1, c - 1))}
                  className="border-l border-slate-800 px-2 py-1.5 text-slate-300 hover:bg-elevated"
                >
                  <Minus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label="增加多开数量"
                  onClick={() => setCount((c) => Math.min(10, c + 1))}
                  className="border-l border-slate-800 px-2 py-1.5 text-slate-300 hover:bg-elevated"
                >
                  <Plus className="h-3 w-3" />
                </button>
              </div>
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-sm text-red-500">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleLaunchClick()}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-55"
            >
              <MessageSquare className="h-4 w-4" />
              启动 {count} 个微信实例
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCloseAllClick()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-sm font-semibold text-rose-500 transition hover:bg-rose-500/20 disabled:opacity-55"
            >
              <XCircle className="h-4 w-4" />
              关闭全部微信
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
