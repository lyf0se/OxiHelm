/**
 * 面板分割线拖拽结束事件：供终端等重型组件在松手后单次执行尺寸重算，避免拖拽期间高频 reflow。
 */
export const LAYOUT_RESIZE_END_EVENT = "oxihelm-layout-resize-end";

export interface PanelResizeDragOptions {
  /** 鼠标按下事件（仅需坐标、阻止默认选区及把手节点）。 */
  event: {
    clientX: number;
    clientY: number;
    preventDefault: () => void;
    currentTarget: EventTarget | null;
  };
  /** 拖拽方向轴：x 改写 width，y 改写 height。 */
  axis: "x" | "y";
  /** 起始像素尺寸。 */
  startSize: number;
  /** 允许的最小像素尺寸。 */
  min: number;
  /** 允许的最大像素尺寸。 */
  max: number;
  /** 增量方向符号：默认 1（右侧/下方增大）；右侧抽屉左侧把手传 -1。 */
  direction?: 1 | -1;
  /** 拖拽期间直接改写内联 style 的目标 DOM 容器（零 React 重渲染）。 */
  targetEl: HTMLElement | null;
  /** 拖拽结束时单次提交最终尺寸到 React 状态。 */
  onCommit: (nextSize: number) => void;
}

/**
 * 启动零 React 重渲染、rAF 合帧的面板拖拽。
 * 拖拽期间仅直接写入目标元素的 width/height 并标记 html[data-resizing="1"]，
 * 松手或窗口失焦时再单次提交 React 状态并派发 LAYOUT_RESIZE_END_EVENT。
 *
 * @returns 用于组件卸载兜底清理的取消函数（不提交状态、不派发结束事件）。
 */
export function startPanelResizeDrag({
  event,
  axis,
  startSize,
  min,
  max,
  direction = 1,
  targetEl,
  onCommit,
}: PanelResizeDragOptions): () => void {
  event.preventDefault();

  const rootEl = document.documentElement;
  const bodyEl = document.body;
  const handleEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const startCoord = axis === "x" ? event.clientX : event.clientY;
  const styleProp: "width" | "height" = axis === "x" ? "width" : "height";

  const prevCursor = bodyEl.style.cursor;
  const prevUserSelect = bodyEl.style.userSelect;
  rootEl.dataset.resizing = "1";
  bodyEl.style.cursor = axis === "x" ? "col-resize" : "row-resize";
  bodyEl.style.userSelect = "none";
  if (handleEl) {
    handleEl.dataset.dragging = "1";
  }

  let latestSize = startSize;
  let rafId: number | null = null;
  let finished = false;

  const applyDomSize = (size: number) => {
    if (targetEl) {
      targetEl.style[styleProp] = `${size}px`;
    }
  };

  const onMove = (ev: MouseEvent) => {
    if (finished) return;
    const coord = axis === "x" ? ev.clientX : ev.clientY;
    const delta = (coord - startCoord) * direction;
    const clamped = Math.min(max, Math.max(min, Math.round(startSize + delta)));
    if (clamped === latestSize) return;
    latestSize = clamped;

    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      applyDomSize(latestSize);
    });
  };

  const finish = (commit: boolean) => {
    if (finished) return;
    finished = true;

    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("blur", onBlur);

    delete rootEl.dataset.resizing;
    bodyEl.style.cursor = prevCursor;
    bodyEl.style.userSelect = prevUserSelect;
    if (handleEl) {
      delete handleEl.dataset.dragging;
    }

    if (commit) {
      applyDomSize(latestSize);
      onCommit(latestSize);
      if (latestSize !== startSize) {
        window.dispatchEvent(new Event(LAYOUT_RESIZE_END_EVENT));
      }
    }
  };

  const onMouseUp = () => finish(true);
  const onBlur = () => finish(true);

  window.addEventListener("mousemove", onMove, { passive: true });
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("blur", onBlur);

  return () => finish(false);
}
