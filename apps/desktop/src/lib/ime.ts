import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * 中文/日文/韩文输入法组合态事件防误触工具。
 *
 * 在 Windows WebView2 与 macOS WebKit 中，部分输入法会在 `compositionend` 之后
 * 同帧补发一次 `Enter` 键的 `keydown` 事件（且此时 `isComposing` 已变为 `false`）。
 * 使用 `createImeGate(180)` 记录最近一次组合结束时间戳，可彻底拦截候选词回车误提交。
 */
export interface ImeGate {
  /** 在输入框 `onCompositionStart` 调用。 */
  onCompositionStart: () => void;
  /** 在输入框 `onCompositionEnd` 调用。 */
  onCompositionEnd: () => void;
  /** 判断当前键盘事件是否仍处于输入法选词保护窗口内。 */
  isComposingOrRecent: (e: ReactKeyboardEvent | KeyboardEvent) => boolean;
}

/** 快速判断单次键盘事件是否处于 IME 组合态（兼容旧版 `keyCode === 229`）。 */
export function isImeComposingEvent(e: ReactKeyboardEvent | KeyboardEvent): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  return Boolean(native.isComposing || (native as KeyboardEvent).keyCode === 229);
}

/** 创建带时间闸门的 IME 防误触控制器（默认保护窗口 180ms）。 */
export function createImeGate(windowMs = 180): ImeGate {
  let composing = false;
  let lastCompositionEndAt = 0;

  return {
    onCompositionStart() {
      composing = true;
    },
    onCompositionEnd() {
      composing = false;
      lastCompositionEndAt = Date.now();
    },
    isComposingOrRecent(e: ReactKeyboardEvent | KeyboardEvent): boolean {
      if (composing || isImeComposingEvent(e)) return true;
      return Date.now() - lastCompositionEndAt < windowMs;
    },
  };
}
