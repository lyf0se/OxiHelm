import { startPanelResizeDrag } from "../../lib/resizeDrag";
import type { RefObject } from "react";

const VERTICAL_HANDLE_CLASS =
  "relative w-px shrink-0 cursor-col-resize bg-slate-800 before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-y-0 after:-left-px after:z-10 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent";

const HORIZONTAL_HANDLE_CLASS =
  "relative h-px shrink-0 cursor-row-resize bg-slate-800 before:absolute before:inset-x-0 before:-top-1.5 before:-bottom-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-x-0 after:-top-px after:z-10 after:h-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent";

/** 侧栏宽度拖拽分割条（从 DevWorkbench 拆出，避免主文件继续膨胀）。 */
export function SidebarResizeHandle({
  sidebarWidth,
  sidebarAsideRef,
  dragCleanupRef,
  onCommit,
}: {
  sidebarWidth: number;
  sidebarAsideRef: RefObject<HTMLElement | null>;
  dragCleanupRef: RefObject<(() => void) | null>;
  onCommit: (width: number) => void;
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整连接栏宽度"
      title="拖动调整宽度"
      onMouseDown={(e) => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = startPanelResizeDrag({
          event: e,
          axis: "x",
          startSize: sidebarWidth,
          min: 210,
          max: 420,
          targetEl: sidebarAsideRef.current,
          onCommit,
        });
      }}
      className={VERTICAL_HANDLE_CLASS}
    />
  );
}

/** 编辑器与结果区上下拖拽分割条。 */
export function EditorResizeHandle({
  editorHeight,
  editorBoxRef,
  dragCleanupRef,
  onCommit,
}: {
  editorHeight: number;
  editorBoxRef: RefObject<HTMLDivElement | null>;
  dragCleanupRef: RefObject<(() => void) | null>;
  onCommit: (height: number) => void;
}) {
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="调整编辑器高度"
      title="拖动调整编辑器高度"
      onMouseDown={(e) => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = startPanelResizeDrag({
          event: e,
          axis: "y",
          startSize: editorHeight,
          min: 110,
          max: 480,
          targetEl: editorBoxRef.current,
          onCommit,
        });
      }}
      className={HORIZONTAL_HANDLE_CLASS}
    />
  );
}
