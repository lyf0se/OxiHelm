import { useRef, type ReactNode } from "react";

interface ModalBackdropProps {
  onClose: () => void;
  className: string;
  children: ReactNode;
}

/**
 * 防误关弹窗遮罩：
 * - 只有 mousedown 直接发生在遮罩层本身才进入「可关闭」状态（弹窗内拖选文本滑出边界不关闭）；
 * - 真实鼠标序列中 mouseup 若落在弹窗内部（从遮罩按下、拖入弹窗内释放），即使 click 目标为遮罩也不关闭；
 * - 仅 mousedown 与 click（以及已触发的 mouseup）均落在遮罩层本身时才调用 onClose。
 */
export function ModalBackdrop({ onClose, className, children }: ModalBackdropProps) {
  const startedOnBackdropRef = useRef(false);
  const mouseUpSeenRef = useRef(false);
  const endedOnBackdropRef = useRef(false);

  return (
    <div
      className={className}
      onMouseDown={(e) => {
        startedOnBackdropRef.current = e.target === e.currentTarget;
        mouseUpSeenRef.current = false;
        endedOnBackdropRef.current = false;
      }}
      onMouseUp={(e) => {
        mouseUpSeenRef.current = true;
        endedOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const endedInsideDialog = mouseUpSeenRef.current && !endedOnBackdropRef.current;
        if (
          startedOnBackdropRef.current &&
          e.target === e.currentTarget &&
          !endedInsideDialog
        ) {
          onClose();
        }
        startedOnBackdropRef.current = false;
        mouseUpSeenRef.current = false;
        endedOnBackdropRef.current = false;
      }}
    >
      {children}
    </div>
  );
}
