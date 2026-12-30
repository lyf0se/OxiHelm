/** 本地离线工具箱（Phase 2.1）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  HashDigestResult,
  HttpSpeedTestResult,
  JwtDecodeResult,
  KillProcessInput,
  KillProcessResult,
  NetworkDiagnoseResult,
  NetworkEgressInfo,
  ParsedOtpAuthUri,
  PasswordGenOptions,
  PortProcessInfo,
  SaveTotpInput,
  TcpProbeResult,
  TotpAccountView,
  TotpCodeSnapshot,
  TotpEphemeralResult,
  UrlTimingResult,
  WechatActionResult,
  WechatLaunchInput,
  WechatStatusInfo,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const toolboxBridge = {
  async toolboxListPorts(filterPort?: number | null, query?: string): Promise<PortProcessInfo[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<PortProcessInfo[]>("toolbox_list_ports", {
      filterPort: filterPort ?? null,
      query: query ?? null,
    });
  },

  async toolboxKillProcess(input: KillProcessInput): Promise<KillProcessResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<KillProcessResult>("toolbox_kill_process", { input });
  },

  async toolboxListTotpCodes(): Promise<TotpCodeSnapshot[]> {
    if (!isTauriRuntime()) return [];
    return invoke<TotpCodeSnapshot[]>("toolbox_list_totp_codes");
  },

  async toolboxSaveTotp(input: SaveTotpInput): Promise<TotpAccountView> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<TotpAccountView>("toolbox_save_totp", { input });
  },

  async toolboxDeleteTotp(id: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("toolbox_delete_totp", { id });
  },

  async toolboxParseOtpAuthUri(uri: string): Promise<ParsedOtpAuthUri> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ParsedOtpAuthUri>("toolbox_parse_otpauth_uri", { uri });
  },

  async toolboxDecodeJwt(token: string): Promise<JwtDecodeResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<JwtDecodeResult>("toolbox_decode_jwt", { token });
  },

  async toolboxComputeHashes(text: string): Promise<HashDigestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HashDigestResult>("toolbox_compute_hashes", { text });
  },

  async toolboxGeneratePasswords(opts: PasswordGenOptions): Promise<string[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string[]>("toolbox_generate_passwords", { opts });
  },

  async toolboxGenerateUuids(count: number): Promise<string[]> {
    if (!isTauriRuntime()) {
      return Array.from({ length: Math.min(Math.max(count, 1), 20) }, () => crypto.randomUUID());
    }
    return invoke<string[]>("toolbox_generate_uuids", { count });
  },

  async toolboxProbeTcp(host: string, port: number, timeoutMs = 3000): Promise<TcpProbeResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<TcpProbeResult>("toolbox_probe_tcp", { host, port, timeoutMs });
  },

  async toolboxWechatStatus(): Promise<WechatStatusInfo> {
    if (!isTauriRuntime()) {
      return {
        installedPath: null,
        runningCount: 0,
        runningPaths: [],
        detectedHint: DESKTOP_ONLY_MSG,
      };
    }
    return invoke<WechatStatusInfo>("toolbox_wechat_status");
  },

  async toolboxWechatPickExe(): Promise<string | null> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string | null>("toolbox_wechat_pick_exe");
  },

  async toolboxWechatLaunch(input: WechatLaunchInput): Promise<WechatActionResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WechatActionResult>("toolbox_wechat_launch", { input });
  },

  async toolboxWechatCloseAll(confirmed: boolean): Promise<WechatActionResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<WechatActionResult>("toolbox_wechat_close_all", { confirmed });
  },

  async toolboxComputeTotpEphemeral(rawInput: string): Promise<TotpEphemeralResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<TotpEphemeralResult>("toolbox_compute_totp_ephemeral", { rawInput });
  },

  async toolboxNetworkEgress(): Promise<NetworkEgressInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<NetworkEgressInfo>("toolbox_network_egress");
  },

  async toolboxNetworkDiagnose(host: string, port?: number | null): Promise<NetworkDiagnoseResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<NetworkDiagnoseResult>("toolbox_network_diagnose", {
      host,
      port: port ?? null,
    });
  },

  async toolboxHttpSpeedTest(url: string): Promise<HttpSpeedTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HttpSpeedTestResult>("toolbox_http_speed_test", { url });
  },

  async toolboxUrlTiming(url: string): Promise<UrlTimingResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<UrlTimingResult>("toolbox_url_timing", { url });
  },
};
