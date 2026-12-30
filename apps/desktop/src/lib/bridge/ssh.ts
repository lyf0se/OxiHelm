/** SSH 终端、SFTP 文件管理与主机监控（Phase 1.2）。 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  HostMetricsSnapshot,
  LocalSshKeyInfo,
  SftpChmodInput,
  SftpDeleteInput,
  SftpListResult,
  SftpRenameInput,
  SftpWriteTextInput,
  SshExecInput,
  SshExecResult,
  SshTerminalOpened,
  SshTestResult,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, decodeBase64Bytes, encodeTextBase64, isTauriRuntime } from "./shared";

export const sshBridge = {
  async sshListLocalKeys(): Promise<LocalSshKeyInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<LocalSshKeyInfo[]>("ssh_list_local_keys");
  },

  async sshReadLocalKey(fileName: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("ssh_read_local_key", { fileName });
  },

  async sshTestConnection(connectionId: string): Promise<SshTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SshTestResult>("ssh_test_connection", { connectionId });
  },

  async sshOpenTerminal(
    connectionId: string,
    cols: number,
    rows: number,
  ): Promise<SshTerminalOpened> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SshTerminalOpened>("ssh_open_terminal", { connectionId, cols, rows });
  },

  async sshWriteTerminal(sessionId: string, text: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("ssh_write_terminal", {
      sessionId,
      dataB64: encodeTextBase64(text),
    });
  },

  async sshResizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    if (!isTauriRuntime()) return;
    return invoke<void>("ssh_resize_terminal", { sessionId, cols, rows });
  },

  async sshCloseTerminal(sessionId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    return invoke<void>("ssh_close_terminal", { sessionId });
  },

  async subscribeSshOutput(
    sessionId: string,
    onData: (chunk: Uint8Array) => void,
    onClosed: (reason: string) => void,
  ): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    const unOutput = await listen<string>(`ssh-output://${sessionId}`, (evt) => {
      onData(decodeBase64Bytes(evt.payload));
    });
    const unClosed = await listen<string>(`ssh-closed://${sessionId}`, (evt) => {
      onClosed(evt.payload);
    });
    // 监听建立完毕后再通知 Rust 冲刷建连初期缓存的 MOTD 欢迎页输出
    try {
      await invoke<void>("ssh_attach_terminal", { sessionId });
    } catch {
      // 会话若已提前关闭则忽略附着异常
    }
    return () => {
      unOutput();
      unClosed();
    };
  },

  async sshExecCommand(input: SshExecInput): Promise<SshExecResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SshExecResult>("ssh_exec_command", { input });
  },

  async sshHostMetrics(connectionId: string): Promise<HostMetricsSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HostMetricsSnapshot>("ssh_host_metrics", { connectionId });
  },

  async sftpListDir(connectionId: string, path: string): Promise<SftpListResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SftpListResult>("sftp_list_dir", { connectionId, path });
  },

  async sftpReadTextFile(connectionId: string, remotePath: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("sftp_read_text_file", { connectionId, remotePath });
  },

  async sftpWriteTextFile(input: SftpWriteTextInput): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("sftp_write_text_file", { input });
  },

  async sftpUploadFile(
    connectionId: string,
    localPath: string,
    remotePath: string,
  ): Promise<number> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<number>("sftp_upload_file", { connectionId, localPath, remotePath });
  },

  async sftpDownloadFile(
    connectionId: string,
    remotePath: string,
    localPath: string,
  ): Promise<number> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<number>("sftp_download_file", { connectionId, remotePath, localPath });
  },

  async sftpMkdir(connectionId: string, remotePath: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("sftp_mkdir", { connectionId, remotePath });
  },

  async sftpDelete(input: SftpDeleteInput): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("sftp_delete", { input });
  },

  async sftpRename(input: SftpRenameInput): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("sftp_rename", { input });
  },

  async sftpChmod(input: SftpChmodInput): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("sftp_chmod", { input });
  },
};
