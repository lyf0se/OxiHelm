import { aiBridge } from "./bridge/ai";
import { backupBridge } from "./bridge/backup";
import { txMultiBridge } from "./bridge/txMulti";
import { coreBridge } from "./bridge/core";
import { desktopBridge } from "./bridge/desktop";
import { devBridge } from "./bridge/dev";
import { dockerBridge } from "./bridge/docker";
import { httpBridge } from "./bridge/http";
import { integrationBridge } from "./bridge/integration";
import { loadTestBridge } from "./bridge/loadtest";
import { mitmBridge } from "./bridge/mitm";
import { opsBridge } from "./bridge/ops";
import { runtimeBridge } from "./bridge/runtime";
import { sshBridge } from "./bridge/ssh";
import { testSuiteBridge } from "./bridge/testSuite";
import { toolboxBridge } from "./bridge/toolbox";
import { transferBridge } from "./bridge/transfer";
import { updateBridge } from "./bridge/update";
import { vaultBridge } from "./bridge/vault";

export { decodeBase64Bytes, encodeTextBase64, isTauriRuntime } from "./bridge/shared";

/** OxiHelm 统一后端调用桥接层：优先调用 Rust Tauri IPC，浏览器预览自动优雅降级。 */
export const oxiBridge = {
  ...coreBridge,
  ...devBridge,
  ...httpBridge,
  ...sshBridge,
  ...aiBridge,
  ...toolboxBridge,
  ...dockerBridge,
  ...opsBridge,
  ...loadTestBridge,
  ...mitmBridge,
  ...testSuiteBridge,
  ...runtimeBridge,
  ...vaultBridge,
  ...desktopBridge,
  ...updateBridge,
  ...integrationBridge,
  ...backupBridge,
  ...txMultiBridge,
  ...transferBridge,
};
