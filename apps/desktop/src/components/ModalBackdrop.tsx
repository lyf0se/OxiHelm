import { useRef, type ReactNode } from "react";

interface ModalBackdropProps {
  onClose: () => void;
  className: string;
  children: ReactNode;
}

/**
 * 防误关弹窗遮罩：仅当 mousedown 与 click 均直接发生在遮罩层本身时才关闭，
 * 彻底解决在弹窗输入框内鼠标拖选文本滑出弹窗边界后释放导致弹窗意外关闭的 Bug。
 */
export function ModalBackdrop({ onClose, className, children }: ModalBackdropProps) {
  const startedOnBackdropRef = useRef(false);

  return (
    <div
      className={className}
      onMouseDown={(e) => {
        startedOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (startedOnBackdropRef.current && e.target === e.currentTarget) {
          onClose();
        }
        startedOnBackdropRef.current = false;
      }}
    >
      {children}
    </div>
  );
}
