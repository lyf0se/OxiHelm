import { useCallback, useEffect, useRef, useState } from "react";
import type { ToastItem, ToastTone } from "../components/ui";

/** 根据中文提示语自动推断语义级别，兼容旧版单参 onNotify(msg) 调用。 */
function inferToastTone(message: string): ToastTone {
  if (/失败|错误|无效|异常|拒绝|越界|不能为空/.test(message)) return "error";
  if (/警告|锁定|红线|高危|取消|未找到/.test(message)) return "warning";
  return "success";
}

/**
 * 全局多条堆叠 Toast 队列 Hook：支持语义自动推断、显式 tone 覆盖与最多 3 条平滑堆叠。
 */
export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextIdRef = useRef(1);
  const timersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  const dismissToast = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    (message: string, tone?: ToastTone) => {
      const id = nextIdRef.current++;
      const resolvedTone = tone ?? inferToastTone(message);
      setToasts((prev) => {
        // 避免完全相同文案瞬间重复堆积
        const deduped = prev.filter((item) => item.message !== message);
        return [...deduped.slice(-2), { id, message, tone: resolvedTone }];
      });
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 3000);
      timersRef.current.set(id, timerId);
    },
    [],
  );

  return { toasts, showToast, dismissToast };
}
