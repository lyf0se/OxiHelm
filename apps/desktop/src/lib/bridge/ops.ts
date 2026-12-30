/** 运维扩展：网站部署 / SSL 证书 / 网页监控 / 内网穿透。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  DeploySiteInput,
  DeploySiteResult,
  IntranetTunnelOverview,
  IssueSslCertInput,
  IssueSslCertResult,
  RemoteSitesOverview,
  SaveIntranetTunnelInput,
  SaveMonitorChannelInput,
  SaveWebMonitorInput,
  SslCertInfo,
  WebMonitorSnapshot,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const opsBridge = {
  async opsListRemoteSites(connectionId: string): Promise<RemoteSitesOverview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RemoteSitesOverview>("ops_list_remote_sites", { connectionId });
  },

  async opsDeploySite(input: DeploySiteInput): Promise<DeploySiteResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DeploySiteResult>("ops_deploy_site", { input });
  },

  async opsInspectDomainSsl(domain: string, port?: number | null): Promise<SslCertInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SslCertInfo>("ops_inspect_domain_ssl", { domain, port: port ?? null });
  },

  async opsListRemoteCerts(connectionId: string): Promise<SslCertInfo[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SslCertInfo[]>("ops_list_remote_certs", { connectionId });
  },

  async opsIssueOrRenewCert(input: IssueSslCertInput): Promise<IssueSslCertResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<IssueSslCertResult>("ops_issue_or_renew_cert", { input });
  },

  async opsMonitorSnapshot(): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) {
      return { upCount: 0, downCount: 0, totalCount: 0, tasks: [], channels: [] };
    }
    return invoke<WebMonitorSnapshot>("ops_monitor_snapshot");
  },

  async opsMonitorSaveTask(input: SaveWebMonitorInput): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WebMonitorSnapshot>("ops_monitor_save_task", { input });
  },

  async opsMonitorDeleteTask(id: string): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WebMonitorSnapshot>("ops_monitor_delete_task", { id });
  },

  async opsMonitorSaveChannel(input: SaveMonitorChannelInput): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WebMonitorSnapshot>("ops_monitor_save_channel", { input });
  },

  async opsMonitorDeleteChannel(id: string): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WebMonitorSnapshot>("ops_monitor_delete_channel", { id });
  },

  async opsMonitorTestChannel(id: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("ops_monitor_test_channel", { id });
  },

  async opsMonitorCheckNow(taskId?: string | null): Promise<WebMonitorSnapshot> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WebMonitorSnapshot>("ops_monitor_check_now", { taskId: taskId ?? null });
  },

  async opsTunnelOverview(): Promise<IntranetTunnelOverview> {
    if (!isTauriRuntime()) {
      return { tunnels: [], tools: { cloudflared: false, ssh: false, cpolar: false } };
    }
    return invoke<IntranetTunnelOverview>("ops_tunnel_overview");
  },

  async opsTunnelSave(input: SaveIntranetTunnelInput): Promise<IntranetTunnelOverview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<IntranetTunnelOverview>("ops_tunnel_save", { input });
  },

  async opsTunnelDelete(id: string): Promise<IntranetTunnelOverview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<IntranetTunnelOverview>("ops_tunnel_delete", { id });
  },

  async opsTunnelStart(id: string): Promise<IntranetTunnelOverview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<IntranetTunnelOverview>("ops_tunnel_start", { id });
  },

  async opsTunnelStop(id: string): Promise<IntranetTunnelOverview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<IntranetTunnelOverview>("ops_tunnel_stop", { id });
  },
};
