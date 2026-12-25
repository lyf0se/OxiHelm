import { useEffect, useRef, type RefObject } from "react";
import { startPanelResizeDrag } from "../../lib/resizeDrag";
import { cn } from "./cn";

export interface ResizeHandleProps {
  axis?: "x" | "y";
  size: number;
  min: number;
  max: number;
  direction?: 1 | -1;
  targetRef: RefObject<HTMLElement | null>;
  onCommit: (nextSize: number) => void;
  ariaLabel?: string;
  className?: string;
}

/**
 * 统一面板拖拽分割线：内置 60-120fps 跟手拖拽清理与悬停/拖拽态强调色指示。
 */
export function ResizeHandle({
  axis = "x",
  size,
  min,
  max,
  direction = 1,
  targetRef,
  onCommit,
  ariaLabel = "调整面板尺寸",
  className,
}: ResizeHandleProps) {
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const isHorizontal = axis === "x";

  return (
    <div
      role="separator"
      aria-orientation={isHorizontal ? "vertical" : "horizontal"}
      aria-label={ariaLabel}
      title="拖动调整尺寸"
      onMouseDown={(e) => {
        cleanupRef.current?.();
        cleanupRef.current = startPanelResizeDrag({
          event: e,
          axis,
          startSize: size,
          min,
          max,
          direction,
          targetEl: targetRef.current,
          onCommit,
        });
      }}
      className={cn(
        "relative shrink-0 bg-slate-800/90",
        isHorizontal
          ? "w-px cursor-col-resize before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-y-0 after:-left-px after:z-10 after:w-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent"
          : "h-px cursor-row-resize before:absolute before:inset-x-0 before:-top-1.5 before:-bottom-1.5 before:z-10 before:content-[''] after:pointer-events-none after:absolute after:inset-x-0 after:-top-px after:z-10 after:h-[3px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-accent/55 data-[dragging=1]:after:bg-accent",
        className,
      )}
    />
  );
}
