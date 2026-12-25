import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  CheckSquare,
  ClipboardPaste,
  Copy,
  Eraser,
  Maximize2,
  Plus,
} from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import { LAYOUT_RESIZE_END_EVENT } from "../../lib/resizeDrag";
import { extractTerminalCwd } from "../../lib/termCwd";
import {
  THEME_CHANGE_EVENT,
  getTerminalTheme,
  loadSavedTheme,
  type ThemeDefinition,
} from "../../lib/theme";

const IS_MAC_PLATFORM =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

export const TERM_SHORTCUTS = {
  copy: IS_MAC_PLATFORM ? "⌘⇧C" : "Ctrl+Shift+C",
  paste: IS_MAC_PLATFORM ? "⌘⇧V" : "Ctrl+Shift+V",
  selectAll: IS_MAC_PLATFORM ? "⌘⇧A" : "Ctrl+Shift+A",
  clear: IS_MAC_PLATFORM ? "⌘K / Ctrl+L" : "Ctrl+L",
  newTab: IS_MAC_PLATFORM ? "⌘⇧T" : "Ctrl+Shift+T",
};

interface TerminalContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

export interface SshTerminalPaneProps {
  sessionId: string;
  active: boolean;
  homeDir?: string;
  onCwdDetected?: (cwd: string) => void;
  onClosed: (reason: string) => void;
  onNotify: (msg: string) => void;
  onNewTerminal: () => void;
}

/**
 * 单个 xterm.js 终端渲染窗格：订阅 Rust russh 输出事件、拦截网页默认右键菜单并绑定常用终端快捷键。
 */
export function SshTerminalPane({
  sessionId,
  active,
  homeDir,
  onCwdDetected,
  onClosed,
  onNotify,
  onNewTerminal,
}: SshTerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const homeDirRef = useRef(homeDir);
  homeDirRef.current = homeDir;
  const onCwdDetectedRef = useRef(onCwdDetected);
  onCwdDetectedRef.current = onCwdDetected;
  const lastCwdRef = useRef<string | null>(null);
  // 记录最近一次实际下发的终端尺寸，避免切换可见性时无意义重复发送 SIGWINCH 导致 bash 重绘提示符
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>({ cols: 100, rows: 28 });
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState | null>(null);

  // 用 ref 持有最新回调，防止父组件重渲染（如 Toast 自动消失或切页）触发终端销毁重建而清空内容
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const onNewTerminalRef = useRef(onNewTerminal);
  onNewTerminalRef.current = onNewTerminal;

  const copySelection = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const selected = typeof term.getSelection === "function" ? term.getSelection() : "";
    if (!selected) {
      onNotifyRef.current("当前未选中任何文本");
      return;
    }
    try {
      await navigator.clipboard.writeText(selected);
      term.clearSelection?.();
      onNotifyRef.current("已复制选中文本");
    } catch {
      onNotifyRef.current("复制失败，请检查系统剪贴板权限");
    }
  }, []);

  const pasteClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        onNotifyRef.current("剪贴板为空");
        return;
      }
      await oxiBridge.sshWriteTerminal(sessionId, text);
      termRef.current?.focus();
    } catch {
      onNotifyRef.current("读取剪贴板失败，请检查系统权限");
    }
  }, [sessionId]);

  const syncTerminalSize = useCallback(
    (opts?: { focus?: boolean; force?: boolean }) => {
      const el = containerRef.current;
      const fitAddon = fitRef.current;
      const term = termRef.current;
      if (!el || !fitAddon || !term) return;
      // 容器隐藏或过小时严禁 fit/resize，防止缩成极窄列宽触发 bash 折行并残留 prompt 碎片行
      if (!activeRef.current || el.clientWidth < 40 || el.clientHeight < 24) return;
      try {
        if (typeof fitAddon.proposeDimensions === "function") {
          const proposed = fitAddon.proposeDimensions();
          if (!proposed || proposed.cols < 20 || proposed.rows < 4) return;
          if (opts?.force || proposed.cols !== term.cols || proposed.rows !== term.rows) {
            fitAddon.fit();
          }
        } else {
          fitAddon.fit();
        }
        const cols = term.cols;
        const rows = term.rows;
        if (cols < 20 || rows < 4) return;
        const last = lastSentSizeRef.current;
        if (opts?.force || !last || last.cols !== cols || last.rows !== rows) {
          lastSentSizeRef.current = { cols, rows };
          void oxiBridge.sshResizeTerminal(sessionId, cols, rows);
        }
        if (opts?.focus) {
          term.focus();
        }
      } catch {
        // 容器暂不可见时忽略测量异常
      }
    },
    [sessionId],
  );
  const syncTerminalSizeRef = useRef(syncTerminalSize);
  syncTerminalSizeRef.current = syncTerminalSize;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "Cascadia Mono, JetBrains Mono, Consolas, monospace",
      fontSize: 14,
      fontWeight: "400",
      fontWeightBold: "600",
      lineHeight: 1.35,
      theme: getTerminalTheme(loadSavedTheme()),
    });
    const onThemeChange = (ev: Event) => {
      const detail = (ev as CustomEvent<ThemeDefinition>).detail;
      if (detail?.xtermTheme) {
        term.options.theme = detail.xtermTheme;
      }
    };
    window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    fitRef.current = fitAddon;
    termRef.current = term;

    // 绑定常用复制、粘贴、全选与新建终端快捷键（无选区时 Ctrl+C 仍正常透传 SIGINT）
    if (typeof term.attachCustomKeyEventHandler === "function") {
      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== "keydown") return true;
        const key = ev.key.toLowerCase();
        const mod = IS_MAC_PLATFORM ? ev.metaKey : ev.ctrlKey;
        if (!mod) return true;

        const hasSel = typeof term.hasSelection === "function" ? term.hasSelection() : false;
        if ((ev.shiftKey && key === "c") || (!ev.shiftKey && key === "c" && hasSel)) {
          ev.preventDefault();
          void copySelection();
          return false;
        }
        if (key === "v" && (ev.shiftKey || !IS_MAC_PLATFORM || ev.metaKey)) {
          ev.preventDefault();
          void pasteClipboard();
          return false;
        }
        if (ev.shiftKey && key === "a") {
          ev.preventDefault();
          term.selectAll?.();
          return false;
        }
        if (ev.shiftKey && key === "t") {
          ev.preventDefault();
          onNewTerminalRef.current();
          return false;
        }
        return true;
      });
    }

    const doFit = () => {
      syncTerminalSizeRef.current();
    };

    const dataDisposable = term.onData((data) => {
      void oxiBridge.sshWriteTerminal(sessionId, data);
    });

    let unlisten: (() => void) | null = null;
    let disposed = false;
    let fitTimer20: number | null = null;
    const clearResizeTimer = () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
    const cwdDecoder = new TextDecoder("utf-8", { fatal: false });
    void oxiBridge
      .subscribeSshOutput(
        sessionId,
        (chunk) => {
          term.write(chunk);
          const text =
            typeof chunk === "string" ? chunk : cwdDecoder.decode(chunk, { stream: true });
          const detected = extractTerminalCwd(text, homeDirRef.current);
          if (detected && detected !== lastCwdRef.current) {
            lastCwdRef.current = detected;
            onCwdDetectedRef.current?.(detected);
          }
        },
        (reason) => {
          term.writeln(`\r\n\x1b[33m[OxiHelm] ${reason}\x1b[0m`);
          onClosedRef.current(reason);
        },
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
          fitTimer20 = window.setTimeout(doFit, 20);
        }
      });

    // 拖拽分割线期间跳过高频 ResizeObserver，普通窗口缩放做 80ms 尾缘防抖，松手后单次精准贴合
    const observer = new ResizeObserver(() => {
      if (document.documentElement.dataset.resizing === "1") return;
      clearResizeTimer();
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        doFit();
      }, 80);
    });
    observer.observe(el);
    const onLayoutResizeEnd = () => {
      clearResizeTimer();
      doFit();
    };
    window.addEventListener(LAYOUT_RESIZE_END_EVENT, onLayoutResizeEnd);
    const fitTimer60 = window.setTimeout(doFit, 60);

    return () => {
      disposed = true;
      if (fitTimer20 !== null) window.clearTimeout(fitTimer20);
      window.clearTimeout(fitTimer60);
      clearResizeTimer();
      window.removeEventListener(LAYOUT_RESIZE_END_EVENT, onLayoutResizeEnd);
      window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
      observer.disconnect();
      dataDisposable.dispose();
      if (unlisten) unlisten();
      term.dispose();
      fitRef.current = null;
      termRef.current = null;
    };
  }, [sessionId, copySelection, pasteClipboard]);

  useEffect(() => {
    if (!active) {
      setContextMenu(null);
      return;
    }
    if (fitRef.current && termRef.current) {
      const raf = window.requestAnimationFrame(() => {
        syncTerminalSizeRef.current({ focus: true });
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [active]);

  // 右键菜单打开时，监听外部点击、Escape、失焦与窗口尺寸变化自动收起
  useEffect(() => {
    if (!contextMenu) return;
    const closeMenu = () => setContextMenu(null);
    const onMouseDown = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        closeMenu();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") closeMenu();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("blur", closeMenu);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("blur", closeMenu);
    };
  }, [contextMenu]);

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const term = termRef.current;
    const hasSelection = term && typeof term.hasSelection === "function" ? term.hasSelection() : false;
    const menuWidth = 224;
    const menuHeight = 236;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, hasSelection });
  };

  return (
    <div
      data-testid="ssh-terminal-pane"
      onContextMenu={handleContextMenu}
      className={`relative h-full w-full ${active ? "block" : "hidden"}`}
    >
      <div ref={containerRef} className="h-full w-full" />
      {contextMenu && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="终端右键菜单"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="oxi-shadow-popover fixed z-50 w-56 rounded-xl border border-slate-700/90 bg-panel p-1.5 text-xs text-slate-200"
        >
          <button
            type="button"
            role="menuitem"
            disabled={!contextMenu.hasSelection}
            onClick={() => {
              setContextMenu(null);
              void copySelection();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="inline-flex items-center gap-2">
              <Copy className="h-3.5 w-3.5 text-slate-400" />
              复制
            </span>
            <kbd className="font-mono text-2xs text-slate-500">{TERM_SHORTCUTS.copy}</kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void pasteClipboard();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <ClipboardPaste className="h-3.5 w-3.5 text-slate-400" />
              粘贴
            </span>
            <kbd className="font-mono text-2xs text-slate-500">{TERM_SHORTCUTS.paste}</kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              termRef.current?.selectAll?.();
              termRef.current?.focus();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <CheckSquare className="h-3.5 w-3.5 text-slate-400" />
              全选
            </span>
            <kbd className="font-mono text-2xs text-slate-500">{TERM_SHORTCUTS.selectAll}</kbd>
          </button>

          <div className="my-1 border-t border-slate-800" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              termRef.current?.clear?.();
              void oxiBridge.sshWriteTerminal(sessionId, "\x0c");
              termRef.current?.focus();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <Eraser className="h-3.5 w-3.5 text-slate-400" />
              清屏
            </span>
            <kbd className="font-mono text-2xs text-slate-500">{TERM_SHORTCUTS.clear}</kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              onNewTerminalRef.current();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <Plus className="h-3.5 w-3.5 text-slate-400" />
              新建终端
            </span>
            <kbd className="font-mono text-2xs text-slate-500">{TERM_SHORTCUTS.newTab}</kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              syncTerminalSize({ focus: true, force: true });
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          >
            <span className="inline-flex items-center gap-2">
              <Maximize2 className="h-3.5 w-3.5 text-slate-400" />
              重置终端尺寸
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
