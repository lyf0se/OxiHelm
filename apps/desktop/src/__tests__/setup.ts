import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";
import { vi } from "vitest";

// 并行跑全量用例时事件循环/渲染明显变慢：放宽 findBy/waitFor 的默认 1000ms 异步等待上限，
// 避免新增用例在负载下出现假失败（仍受单测 15s 总超时约束）。
configure({ asyncUtilTimeout: 5000 });

// jsdom 缺少 ResizeObserver，补齐轻量占位实现
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom 缺少 matchMedia，补齐默认实现
if (typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

// jsdom 缺少剪贴板 API，提供可断言 mock
if (!navigator.clipboard) {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: vi.fn().mockResolvedValue(undefined),
      readText: vi.fn().mockResolvedValue(""),
    },
    configurable: true,
  });
}

// mock @xterm/xterm 与 @xterm/addon-fit，避免 jsdom 缺少 Canvas 上下文报错
vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 100;
    rows = 28;
    options: { theme: Record<string, unknown> } = { theme: {} };
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    selectAll() {}
    clearSelection() {}
    clear() {}
    onData() {
      return { dispose: () => {} };
    }
    write() {}
    writeln() {}
    focus() {}
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    proposeDimensions() {
      return { cols: 100, rows: 28 };
    }
    fit() {}
  },
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
