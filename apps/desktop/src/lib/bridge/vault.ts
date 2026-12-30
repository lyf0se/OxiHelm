/** E2EE 加密保险库备份/恢复（.oxhvault）、主密码轮换与安全审计（Phase 3.3 / 3.4）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  AuditLogEntry,
  VaultChangePasswordInput,
  VaultExportResult,
  VaultImportInput,
  VaultImportResult,
  VaultStatus,
} from "../../types/oxihelm";
import { getMockVaultStatus, mockVaultState } from "./mockVault";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const vaultBridge = {
  async vaultExportBundle(backupPassword: string): Promise<VaultExportResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<VaultExportResult>("vault_export_bundle", { backupPassword });
  },

  async vaultImportBundle(input: VaultImportInput): Promise<VaultImportResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<VaultImportResult>("vault_import_bundle", { input });
  },

  async vaultChangePassword(input: VaultChangePasswordInput): Promise<VaultStatus> {
    if (!isTauriRuntime()) {
      if (input.oldPassword !== mockVaultState.password) {
        throw new Error("主密码错误或密文校验失败");
      }
      if (input.newPassword.length < 6) throw new Error("新主密码长度不能少于 6 位");
      mockVaultState.password = input.newPassword;
      return getMockVaultStatus();
    }
    return invoke<VaultStatus>("vault_change_password", { input });
  },

  async auditListLogs(limit = 30): Promise<AuditLogEntry[]> {
    if (!isTauriRuntime()) return [];
    return invoke<AuditLogEntry[]>("audit_list_logs", { limit });
  },
};
