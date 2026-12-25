import { useCallback, useEffect, useState } from "react";
import { oxiBridge } from "../lib/bridge";

const AUTO_LOCK_STORAGE_KEY = "oxihelm.autoLockMinutes";

/**
 * 保险库闲置自动锁定 Hook：在解锁状态下监听键鼠活动并节流重置倒计时，超时自动擦除内存密钥。
 */
export function useAutoLock({
  unlocked,
  onAutoLocked,
  onNotify,
}: {
  unlocked: boolean;
  onAutoLocked: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [autoLockMinutes, setAutoLockMinutes] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem(AUTO_LOCK_STORAGE_KEY);
      const n = raw === null ? 15 : Number(raw);
      return [0, 5, 15, 30].includes(n) ? n : 15;
    } catch {
      return 15;
    }
  });

  const handleChangeAutoLockMinutes = useCallback(
    (mins: number) => {
      setAutoLockMinutes(mins);
      try {
        window.localStorage.setItem(AUTO_LOCK_STORAGE_KEY, String(mins));
      } catch {
        // 忽略受限存储环境
      }
      onNotify(mins === 0 ? "已关闭闲置自动锁定" : `已设置为闲置 ${mins} 分钟自动锁定`);
    },
    [onNotify],
  );

  useEffect(() => {
    if (!unlocked || autoLockMinutes <= 0) return;
    let timerId: number | undefined;
    let lastReset = Date.now();
    const timeoutMs = autoLockMinutes * 60 * 1000;

    const triggerLock = () => {
      void (async () => {
        await oxiBridge.vaultLock();
        await onAutoLocked();
        onNotify("长时间无操作，已自动锁定保险库并擦除内存密钥");
      })();
    };

    const schedule = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReset < 1000) return;
      lastReset = now;
      if (timerId !== undefined) window.clearTimeout(timerId);
      timerId = window.setTimeout(triggerLock, timeoutMs);
    };

    const onActivity = () => schedule(false);
    schedule(true);
    window.addEventListener("mousemove", onActivity);
    window.addEventListener("keydown", onActivity);
    window.addEventListener("mousedown", onActivity);
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      window.removeEventListener("mousemove", onActivity);
      window.removeEventListener("keydown", onActivity);
      window.removeEventListener("mousedown", onActivity);
    };
  }, [unlocked, autoLockMinutes, onAutoLocked, onNotify]);

  return { autoLockMinutes, handleChangeAutoLockMinutes };
}
