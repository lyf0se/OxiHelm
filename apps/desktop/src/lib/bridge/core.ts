/** 保险库、连接管理与风控评估（通用底座）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  AppOverview,
  ConnectionSummary,
  DbTestResult,
  RiskAssessInput,
  RiskAssessment,
  SaveConnectionInput,
  VaultStatus,
} from "../../types/oxihelm";
import type {
  ExternalImportApplyInput,
  ExternalImportPreview,
} from "../../types/connectionImport";
import { getMockVaultStatus, mockAssessRisk, mockVaultState } from "./mockVault";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const coreBridge = {
  async getOverview(): Promise<AppOverview> {
    if (isTauriRuntime()) {
      return invoke<AppOverview>("get_app_overview");
    }
    return {
      appName: "OxiHelm（锈舵）",
      version: __APP_VERSION__,
      vault: getMockVaultStatus(),
      modules: [
        {
          id: "vault",
          name: "零知识加密保险库",
          category: "安全底座",
          ready: true,
          description: "Argon2id + AES-256-GCM 本地加密 SQLite 存储，内存密钥自动擦除",
        },
        {
          id: "ai-guard",
          name: "BYOK AI 助手与三级风控",
          category: "AI 风控",
          ready: true,
          description: "已接入 DeepSeek/OpenAI/Ollama 对话、建议代码块提取及 L0/L1/L2 强制风控",
        },
        {
          id: "dev-db",
          name: "开发工作台（数据库 & Redis）",
          category: "开发工作台",
          ready: true,
          description:
            "已接入 4 种高频引擎（MySQL / PostgreSQL / SQLite / Redis）连通探测、对象树、SQL 与键空间执行",
        },
        {
          id: "ops-ssh",
          name: "运维中枢（SSH / SFTP & Docker）",
          category: "运维中枢",
          ready: true,
          description: "已接入纯 Rust russh 终端、SFTP、主机监控及 bollard 本地 Docker 容器/镜像/日志",
        },
        {
          id: "test-api",
          name: "测试实验室（抓包 / API / 压测 / 用例）",
          category: "测试实验室",
          ready: true,
          description:
            "已打通 MITM 抓包 → API 调试 → 高并发压测 → AI/离线自动化用例与断言报告四步闭环",
        },
        {
          id: "toolbox",
          name: "本地离线工具箱",
          category: "实用工具箱",
          ready: true,
          description: "已接入端口查杀（风控守卫）、加密 2FA TOTP、JWT/哈希/密码生成与 TCP 探测",
        },
        {
          id: "runtime",
          name: "本地软件服务与环境中心",
          category: "软件服务",
          ready: true,
          description:
            "已接入 12 类运行环境巡检、快捷服务模板、静默进程守护/实时日志与一键建连",
        },
        {
          id: "cli",
          name: "统一命令行工具（oxh）",
          category: "生态集成",
          ready: true,
          description:
            "已提供 oxh CLI，共享内核与三级风控，支持数据库/SSH/HTTP/压测/用例/Docker/环境巡检与 --json 输出",
        },
        {
          id: "mcp",
          name: "内置 MCP Server 与配置同步",
          category: "生态集成",
          ready: true,
          description:
            "已接入本地 stdio MCP Server（默认只读安全模式，14 工具 + 3 资源）与 E2EE .oxhvault 加密备份/恢复",
        },
      ],
    };
  },

  async vaultInitialize(masterPassword: string): Promise<VaultStatus> {
    if (isTauriRuntime()) {
      return invoke<VaultStatus>("vault_initialize", { masterPassword });
    }
    if (masterPassword.length < 6) {
      throw new Error("主密码长度不能少于 6 位");
    }
    mockVaultState.initialized = true;
    mockVaultState.unlocked = true;
    mockVaultState.password = masterPassword;
    return getMockVaultStatus();
  },

  async vaultUnlock(masterPassword: string): Promise<VaultStatus> {
    if (isTauriRuntime()) {
      return invoke<VaultStatus>("vault_unlock", { masterPassword });
    }
    if (masterPassword !== mockVaultState.password) {
      throw new Error("主密码错误");
    }
    mockVaultState.unlocked = true;
    return getMockVaultStatus();
  },

  async vaultLock(): Promise<VaultStatus> {
    if (isTauriRuntime()) {
      return invoke<VaultStatus>("vault_lock");
    }
    mockVaultState.unlocked = false;
    return getMockVaultStatus();
  },

  async listConnections(): Promise<ConnectionSummary[]> {
    if (isTauriRuntime()) {
      return invoke<ConnectionSummary[]>("list_connections");
    }
    if (!mockVaultState.unlocked) throw new Error("安全保险库当前已锁定");
    return [...mockVaultState.connections];
  },

  async previewExternalConnections(filePath: string): Promise<ExternalImportPreview> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ExternalImportPreview>("connections_preview_external_import", { filePath });
  },

  async importExternalConnections(input: ExternalImportApplyInput): Promise<ConnectionSummary[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ConnectionSummary[]>("connections_import_external", { input });
  },

  async saveConnection(input: SaveConnectionInput): Promise<ConnectionSummary> {
    if (isTauriRuntime()) {
      return invoke<ConnectionSummary>("save_connection", { input });
    }
    const now = new Date().toISOString();
    const record: ConnectionSummary = {
      id: input.id || crypto.randomUUID(),
      name: input.name.trim(),
      kind: input.kind,
      env: input.env,
      host: input.host.trim(),
      port: input.port,
      username: input.username,
      database: input.database,
      color: input.color,
      notes: input.notes,
      sshTunnelConnectionId: input.sshTunnelConnectionId ?? null,
      sslMode: input.sslMode ?? null,
      hasSecret: Boolean(input.secretPayload),
      createdAt: now,
      updatedAt: now,
    };
    mockVaultState.connections = [
      record,
      ...mockVaultState.connections.filter((item) => item.id !== record.id),
    ];
    return record;
  },

  async testConnectionDraft(input: SaveConnectionInput): Promise<DbTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbTestResult>("test_connection_draft", { input });
  },

  async deleteConnection(connectionId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke<void>("delete_connection", { connectionId });
    }
    mockVaultState.connections = mockVaultState.connections.filter(
      (item) => item.id !== connectionId,
    );
  },

  async assessCommandRisk(input: RiskAssessInput): Promise<RiskAssessment> {
    if (isTauriRuntime()) {
      return invoke<RiskAssessment>("assess_command_risk", { input });
    }
    return mockAssessRisk(input);
  },
};
