import { invoke } from "@tauri-apps/api/core";
import type {
  AppOverview,
  ConnectionSummary,
  DbQueryInput,
  DbQueryResult,
  DbSchemaTree,
  DbTestResult,
  HttpRequestInput,
  HttpResponseResult,
  RedisCommandInput,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyEntry,
  RedisScanInput,
  RiskAssessInput,
  RiskAssessment,
  SaveConnectionInput,
  SaveHttpRequestInput,
  SavedHttpRequest,
  VaultStatus,
} from "../types/oxihelm";

/** 判断当前是否运行于原生 Tauri 2 桌面容器内。 */
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const DESKTOP_ONLY_MSG =
  "此功能依赖 Rust 原生引擎，请在本地终端运行 pnpm tauri:dev 打开桌面端使用。";

// ---------------------------------------------------------------------------
// 纯浏览器开发预览降级实现（仅在脱离 Tauri 容器单独运行 `vite` 时启用）
// ---------------------------------------------------------------------------
let mockInitialized = false;
let mockUnlocked = false;
let mockPassword = "";
let mockConnections: ConnectionSummary[] = [];

function getMockVaultStatus(): VaultStatus {
  return {
    initialized: mockInitialized,
    unlocked: mockUnlocked,
    dataDir: "[浏览器预览模式 - 仅内存模拟，真实加密落盘请使用 pnpm tauri:dev]",
    connectionCount: mockConnections.length,
  };
}

function mockAssessRisk(input: RiskAssessInput): RiskAssessment {
  const upper = input.command.toUpperCase();
  const isDestructive =
    upper.includes("DROP ") ||
    upper.includes("TRUNCATE ") ||
    upper.includes("RM -RF") ||
    upper.includes("FLUSHALL") ||
    (upper.includes("DELETE ") && !upper.includes("WHERE")) ||
    (upper.includes("UPDATE ") && !upper.includes("WHERE"));
  const isWrite =
    isDestructive ||
    upper.startsWith("UPDATE ") ||
    upper.startsWith("DELETE ") ||
    upper.startsWith("INSERT ") ||
    upper.startsWith("POST ") ||
    upper.startsWith("PUT ") ||
    upper.startsWith("SET ");

  let level: RiskAssessment["level"] = "l0_read_only";
  if (isDestructive || (isWrite && input.env === "prod")) {
    level = "l2_destructive";
  } else if (isWrite) {
    level = "l1_write_change";
  }

  return {
    level,
    summary:
      level === "l0_read_only"
        ? "只读安全操作（预览模式）"
        : level === "l1_write_change"
          ? "数据变更操作（需二次确认）"
          : "高危破坏性操作（红线拦截）",
    reasons: [
      level === "l2_destructive"
        ? "命中高危破坏关键词或生产环境红线保护"
        : level === "l1_write_change"
          ? "检测到写入或变更操作"
          : "未检测到数据变更操作",
    ],
    requiresConfirmation: level !== "l0_read_only",
    requiredConfirmPhrase:
      level === "l2_destructive" ? input.targetName || "CONFIRM" : null,
    detectedActions: [input.domain.toUpperCase()],
  };
}

/** OxiHelm 统一后端调用桥接层：优先调用 Rust Tauri IPC，浏览器预览自动优雅降级。 */
export const oxiBridge = {
  async getOverview(): Promise<AppOverview> {
    if (isTauriRuntime()) {
      return invoke<AppOverview>("get_app_overview");
    }
    return {
      appName: "OxiHelm（锈舵）",
      version: "0.1.0-alpha.0",
      vault: getMockVaultStatus(),
      modules: [
        {
          id: "vault",
          name: "零知识加密保险库",
          phase: "Phase 0",
          ready: true,
          description: "Argon2id + AES-256-GCM 本地加密 SQLite 存储，内存密钥自动擦除",
        },
        {
          id: "ai-guard",
          name: "AI 三级风控护栏",
          phase: "Phase 0",
          ready: true,
          description: "基于 SQL AST 与 Shell 规则实现 L0 只读 / L1 变更确认 / L2 红线拦截",
        },
        {
          id: "dev-db",
          name: "开发工作台（数据库 & Redis）",
          phase: "Phase 1.1",
          ready: true,
          description: "已接入 SQLite / MySQL / Redis 连通探测、对象树、SQL 与键空间执行",
        },
        {
          id: "ops-ssh",
          name: "运维中枢（SSH & SFTP）",
          phase: "Phase 1.2",
          ready: false,
          description: "基于 russh 的多标签分屏终端、并排 SFTP 传输与本地端口转发",
        },
        {
          id: "test-api",
          name: "测试实验室（HTTP API & cURL）",
          phase: "Phase 1.1",
          ready: true,
          description: "已接入真实 HTTP 请求执行、cURL 导入导出与加密集合，后续叠加抓包与压测",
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
    mockInitialized = true;
    mockUnlocked = true;
    mockPassword = masterPassword;
    return getMockVaultStatus();
  },

  async vaultUnlock(masterPassword: string): Promise<VaultStatus> {
    if (isTauriRuntime()) {
      return invoke<VaultStatus>("vault_unlock", { masterPassword });
    }
    if (masterPassword !== mockPassword) {
      throw new Error("主密码错误");
    }
    mockUnlocked = true;
    return getMockVaultStatus();
  },

  async vaultLock(): Promise<VaultStatus> {
    if (isTauriRuntime()) {
      return invoke<VaultStatus>("vault_lock");
    }
    mockUnlocked = false;
    return getMockVaultStatus();
  },

  async listConnections(): Promise<ConnectionSummary[]> {
    if (isTauriRuntime()) {
      return invoke<ConnectionSummary[]>("list_connections");
    }
    if (!mockUnlocked) throw new Error("安全保险库当前已锁定");
    return [...mockConnections];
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
      hasSecret: Boolean(input.secretPayload),
      createdAt: now,
      updatedAt: now,
    };
    mockConnections = [
      record,
      ...mockConnections.filter((item) => item.id !== record.id),
    ];
    return record;
  },

  async deleteConnection(connectionId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke<void>("delete_connection", { connectionId });
    }
    mockConnections = mockConnections.filter((item) => item.id !== connectionId);
  },

  async assessCommandRisk(input: RiskAssessInput): Promise<RiskAssessment> {
    if (isTauriRuntime()) {
      return invoke<RiskAssessment>("assess_command_risk", { input });
    }
    return mockAssessRisk(input);
  },

  // -------------------------------------------------------------------------
  // 数据库与 Redis 真实驱动调用
  // -------------------------------------------------------------------------
  async dbTestConnection(connectionId: string): Promise<DbTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbTestResult>("db_test_connection", { connectionId });
  },

  async dbSchemaTree(connectionId: string): Promise<DbSchemaTree> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbSchemaTree>("db_schema_tree", { connectionId });
  },

  async dbExecuteQuery(input: DbQueryInput): Promise<DbQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbQueryResult>("db_execute_query", { input });
  },

  async redisScanKeys(input: RedisScanInput): Promise<RedisKeyEntry[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyEntry[]>("redis_scan_keys", { input });
  },

  async redisKeyDetail(connectionId: string, key: string): Promise<RedisKeyDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyDetail>("redis_key_detail", { connectionId, key });
  },

  async redisExecuteCommand(input: RedisCommandInput): Promise<RedisCommandResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisCommandResult>("redis_execute_command", { input });
  },

  // -------------------------------------------------------------------------
  // HTTP API、cURL 与加密请求集合
  // -------------------------------------------------------------------------
  async httpSendRequest(input: HttpRequestInput): Promise<HttpResponseResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HttpResponseResult>("http_send_request", { input });
  },

  async httpParseCurl(raw: string): Promise<HttpRequestInput> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HttpRequestInput>("http_parse_curl", { raw });
  },

  async httpExportCurl(input: HttpRequestInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("http_export_curl", { input });
  },

  async listHttpRequests(): Promise<SavedHttpRequest[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SavedHttpRequest[]>("list_http_requests");
  },

  async saveHttpRequest(input: SaveHttpRequestInput): Promise<SavedHttpRequest> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SavedHttpRequest>("save_http_request", { input });
  },

  async deleteHttpRequest(id: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("delete_http_request", { id });
  },
};
