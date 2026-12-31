import type { ConnectionSummary } from "../../types/oxihelm";

/** 只读连接写操作禁用提示（按钮 Tooltip 与拦截提示统一复用）。 */
export const READ_ONLY_TOOLTIP =
  "当前连接已开启只读模式，写操作已禁用；如需写入请在连接设置中关闭「只读连接」";

/** 判断连接是否开启只读模式。 */
export function isReadOnlyConnection(
  conn: Pick<ConnectionSummary, "readOnly"> | null | undefined,
): boolean {
  return Boolean(conn?.readOnly);
}

/** 只读连接拦截写动作：返回 true 表示已拦截并通过 onNotify 提示原因。 */
export function blockReadOnlyWrite(
  conn: Pick<ConnectionSummary, "readOnly"> | null | undefined,
  actionLabel: string,
  onNotify: (msg: string) => void,
): boolean {
  if (!isReadOnlyConnection(conn)) return false;
  onNotify(`当前连接为只读模式，已禁止${actionLabel}（可在连接设置中关闭只读）`);
  return true;
}

/** 写按钮 Tooltip：只读连接返回统一禁用原因，否则返回原提示文案。 */
export function writeActionTitle(
  conn: Pick<ConnectionSummary, "readOnly"> | null | undefined,
  normalTitle: string | undefined,
): string | undefined {
  return isReadOnlyConnection(conn) ? READ_ONLY_TOOLTIP : normalTitle;
}
