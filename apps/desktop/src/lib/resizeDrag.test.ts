import { afterEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_RESIZE_END_EVENT, startPanelResizeDrag } from "./resizeDrag";

describe("startPanelResizeDrag", () => {
  afterEach(() => {
    delete document.documentElement.dataset.resizing;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  function setupRaf() {
    let nextId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      queue.delete(id);
    });
    const flush = () => {
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };
    return { flush };
  }

  it("拖拽期间仅直接写入 DOM style 且不触发 onCommit，松手后单次提交并派发结束事件", () => {
    const { flush } = setupRaf();
    const target = document.createElement("aside");
    const handle = document.createElement("div");
    document.body.append(target, handle);

    const onCommit = vi.fn();
    const onResizeEnd = vi.fn();
    window.addEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);

    const preventDefault = vi.fn();
    startPanelResizeDrag({
      event: { clientX: 200, clientY: 100, preventDefault, currentTarget: handle },
      axis: "x",
      startSize: 240,
      min: 200,
      max: 360,
      targetEl: target,
      onCommit,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.resizing).toBe("1");
    expect(handle.dataset.dragging).toBe("1");
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    // 多次高频移动合并至单次 rAF，期间不触发 React 提交
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 260 }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 300 }));
    expect(onCommit).not.toHaveBeenCalled();

    flush();
    expect(target.style.width).toBe("340px");
    expect(onCommit).not.toHaveBeenCalled();

    // 超出最大值时夹紧到 max
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 500 }));
    flush();
    expect(target.style.width).toBe("360px");

    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(360);
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.resizing).toBeUndefined();
    expect(handle.dataset.dragging).toBeUndefined();
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    window.removeEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);
  });

  it("支持 direction=-1 与 y 轴夹紧至最小值", () => {
    const { flush } = setupRaf();
    const drawer = document.createElement("aside");
    const box = document.createElement("div");
    const onDrawerCommit = vi.fn();
    const onBoxCommit = vi.fn();

    startPanelResizeDrag({
      event: { clientX: 800, clientY: 0, preventDefault: vi.fn(), currentTarget: null },
      axis: "x",
      direction: -1,
      startSize: 400,
      min: 320,
      max: 620,
      targetEl: drawer,
      onCommit: onDrawerCommit,
    });
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 700 }));
    flush();
    expect(drawer.style.width).toBe("500px");
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(onDrawerCommit).toHaveBeenCalledWith(500);

    startPanelResizeDrag({
      event: { clientX: 0, clientY: 300, preventDefault: vi.fn(), currentTarget: null },
      axis: "y",
      startSize: 210,
      min: 110,
      max: 480,
      targetEl: box,
      onCommit: onBoxCommit,
    });
    window.dispatchEvent(new MouseEvent("mousemove", { clientY: 50 }));
    flush();
    expect(box.style.height).toBe("110px");
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(onBoxCommit).toHaveBeenCalledWith(110);
  });

  it("未发生尺寸变化时松手不派发结束事件", () => {
    setupRaf();
    const onCommit = vi.fn();
    const onResizeEnd = vi.fn();
    window.addEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);

    startPanelResizeDrag({
      event: { clientX: 200, clientY: 0, preventDefault: vi.fn(), currentTarget: null },
      axis: "x",
      startSize: 240,
      min: 200,
      max: 380,
      targetEl: null,
      onCommit,
    });
    window.dispatchEvent(new MouseEvent("mouseup"));

    expect(onCommit).toHaveBeenCalledWith(240);
    expect(onResizeEnd).not.toHaveBeenCalled();

    window.removeEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);
  });

  it("blur 提交并清理全局状态，卸载取消函数仅清理不提交", () => {
    const { flush } = setupRaf();
    const target = document.createElement("aside");
    const handle = document.createElement("div");
    const onBlurCommit = vi.fn();
    const onResizeEnd = vi.fn();
    window.addEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);

    startPanelResizeDrag({
      event: { clientX: 200, clientY: 0, preventDefault: vi.fn(), currentTarget: handle },
      axis: "x",
      startSize: 260,
      min: 200,
      max: 380,
      targetEl: target,
      onCommit: onBlurCommit,
    });
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 230 }));
    window.dispatchEvent(new Event("blur"));

    expect(target.style.width).toBe("290px");
    expect(onBlurCommit).toHaveBeenCalledWith(290);
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.resizing).toBeUndefined();
    expect(handle.dataset.dragging).toBeUndefined();

    const onCancelCommit = vi.fn();
    const cancel = startPanelResizeDrag({
      event: { clientX: 200, clientY: 0, preventDefault: vi.fn(), currentTarget: handle },
      axis: "x",
      startSize: 260,
      min: 200,
      max: 380,
      targetEl: target,
      onCommit: onCancelCommit,
    });
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 250 }));
    cancel();
    flush();

    expect(onCancelCommit).not.toHaveBeenCalled();
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.resizing).toBeUndefined();
    expect(handle.dataset.dragging).toBeUndefined();
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    window.removeEventListener(LAYOUT_RESIZE_END_EVENT, onResizeEnd);
  });
});
