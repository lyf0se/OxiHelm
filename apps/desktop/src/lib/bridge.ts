import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AiChatInput,
  AiChatReply,
  AiChatStreamChunk,
  AiConfigView,
  AppOverview,
  AppUpdateCheckResult,
  AppUpdateDownloadResult,
  AppUpdateProgress,
  AuditLogEntry,
  CapturedHttpDetail,
  CapturedHttpSummary,
  ConnectionSummary,
  DbBatchTxInput,
  DbBatchTxResult,
  DbDumpSqlInput,
  DbDumpSqlResult,
  DbImportSqlInput,
  DbImportSqlResult,
  DbQueryInput,
  DbQueryResult,
  DbSchemaTree,
  DbSqlIoProgress,
  DbTableNode,
  DbTableStructure,
  DbTestResult,
  DeploySiteInput,
  DeploySiteResult,
  DesktopSettings,
  DockerContainerActionInput,
  DockerContainerLogsInput,
  DockerContainerLogsResult,
  DockerContainerSummary,
  DockerImageSummary,
  DockerOverview,
  DockerRemoveImageInput,
  GenerateTestCasesInput,
  GenerateTestCasesResult,
  HashDigestResult,
  HostMetricsSnapshot,
  HttpRequestInput,
  HttpResponseResult,
  HttpSpeedTestResult,
  IntranetTunnelOverview,
  IssueSslCertInput,
  IssueSslCertResult,
  JwtDecodeResult,
  KillProcessInput,
  KillProcessResult,
  LoadTestInput,
  LoadTestResult,
  LocalRuntimeInfo,
  LocalSshKeyInfo,
  ManagedServiceConfig,
  ManagedServiceStatus,
  McpClientConfigInfo,
  MitmCaInfo,
  MitmListFilter,
  MitmProxyStatus,
  MitmStartInput,
  NetworkDiagnoseResult,
  NetworkEgressInfo,
  ParsedOtpAuthUri,
  PasswordGenOptions,
  PortProcessInfo,
  RedisCommandInput,
  RedisCommandResult,
  RedisDeleteKeyInput,
  RedisKeyDetail,
  RedisKeyEntry,
  RedisSaveKeyInput,
  RedisScanInput,
  RegisterServiceConnectionInput,
  RemoteSitesOverview,
  RiskAssessInput,
  RiskAssessment,
  RunTestSuiteInput,
  RuntimeDeleteServiceInput,
  RuntimeServiceActionInput,
  RuntimeServiceLogsResult,
  SaveAiConfigInput,
  SaveConnectionInput,
  SaveHttpRequestInput,
  SaveIntranetTunnelInput,
  SaveManagedServiceInput,
  SaveMonitorChannelInput,
  SaveTotpInput,
  SaveWebMonitorInput,
  SavedHttpRequest,
  ServiceTemplateItem,
  SftpChmodInput,
  SftpDeleteInput,
  SftpListResult,
  SftpRenameInput,
  SftpWriteTextInput,
  SoftwareCatalogItem,
  SoftwareConfigFile,
  SoftwareInstallDirInfo,
  SoftwareInstallInput,
  SoftwareInstallResult,
  SoftwareInstallTaskState,
  SoftwareLogsResult,
  SshExecInput,
  SshExecResult,
  SshTerminalOpened,
  SshTestResult,
  SslCertInfo,
  TcpProbeResult,
  TestSuiteRunResult,
  TotpAccountView,
  TotpCodeSnapshot,
  TotpEphemeralResult,
  UrlTimingResult,
  VaultChangePasswordInput,
  VaultExportResult,
  VaultImportInput,
  VaultImportResult,
  VaultStatus,
  WebMonitorSnapshot,
  WechatActionResult,
  WechatLaunchInput,
  WechatStatusInfo,
} from "../types/oxihelm";

/** UTF-8 文本编码为 Base64（用于 SSH 终端输入传输）。 */
export function encodeTextBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Base64 解码为字节数组（用于 xterm.js 渲染远端 SSH 字节流）。 */
export function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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
  const tokens = input.command.trim().split(/\s+/);
  const first = (tokens[0] || "").toUpperCase();

  // 完整镜像 Rust 侧 LOADTEST 风控红线规则
  if (first === "LOADTEST") {
    const httpMethod = (tokens[1] || "GET").toUpperCase();
    const vuToken = tokens.find((t) => t.toUpperCase().startsWith("VU="));
    const concurrency = vuToken ? Number(vuToken.slice(3)) || 1 : 1;
    const isReadonly = httpMethod === "GET" || httpMethod === "HEAD" || httpMethod === "OPTIONS";
    const highRisk =
      concurrency >= 50 || (!isReadonly && concurrency >= 20) || input.env === "prod";
    const level: RiskAssessment["level"] = highRisk ? "l2_destructive" : "l1_write_change";
    const reasons = [
      `高并发接口压测（${concurrency} 并发 ${httpMethod}）会产生突发流量冲击，至少需要二次确认`,
    ];
    if (concurrency >= 50) {
      reasons.push(`并发数 ${concurrency} >= 50 触发高并发压测红线，必须输入目标名称口令解锁`);
    }
    if (!isReadonly && concurrency >= 20) {
      reasons.push(`非只读方法 ${httpMethod} 在中高并发下可能产生大量数据写入或破坏`);
    }
    if (input.env === "prod") {
      reasons.push("生产环境（PROD）红线保护已激活：所有变更操作必须手动输入确认口令");
    }
    return {
      level,
      summary: highRisk ? "高危破坏性操作（红线拦截）" : "数据变更操作（需二次确认）",
      reasons,
      requiresConfirmation: true,
      requiredConfirmPhrase: highRisk ? input.targetName || "CONFIRM" : null,
      detectedActions: ["LOADTEST", httpMethod],
    };
  }

  // 完整镜像 Rust 侧 TESTSUITE 风控红线规则
  if (first === "TESTSUITE") {
    const modeTok = (tokens[1] || "READONLY").toUpperCase();
    const isWrite = modeTok === "WRITE";
    let level: RiskAssessment["level"] = "l0_read_only";
    const reasons: string[] = [];
    if (isWrite) {
      level = "l1_write_change";
      reasons.push("批量自动化用例包含非只读写入接口，需二次确认");
    }
    if (input.env === "prod") {
      level = "l2_destructive";
      reasons.push("禁止在生产环境（PROD）未授权直接运行批量自动化测试套件");
    }
    return {
      level,
      summary:
        level === "l2_destructive"
          ? "高危破坏性操作（红线拦截）"
          : level === "l1_write_change"
            ? "数据变更操作（需二次确认）"
            : "只读安全操作（预览模式）",
      reasons: reasons.length > 0 ? reasons : ["全部用例均为非生产环境只读请求"],
      requiresConfirmation: level !== "l0_read_only",
      requiredConfirmPhrase:
        level === "l2_destructive" ? input.targetName || "CONFIRM" : null,
      detectedActions: ["TESTSUITE", modeTok],
    };
  }

  const upper = input.command.toUpperCase();
  const isDestructive =
    upper.includes("DROP ") ||
    upper.includes("TRUNCATE ") ||
    upper.includes("RM -RF") ||
    upper.includes("KILL -9") ||
    upper.includes("DOCKER RM") ||
    upper.includes("DOCKER RMI") ||
    upper.includes("RUNTIME DELETE") ||
    upper.includes("VAULT IMPORT REPLACE") ||
    upper.includes("FLUSHALL") ||
    (upper.includes("DELETE ") && !upper.includes("WHERE")) ||
    (upper.includes("UPDATE ") && !upper.includes("WHERE"));
  const isWrite =
    isDestructive ||
    upper.startsWith("UPDATE ") ||
    upper.startsWith("DELETE ") ||
    upper.startsWith("INSERT ") ||
    upper.startsWith("KILL ") ||
    upper.startsWith("DOCKER START") ||
    upper.startsWith("DOCKER STOP") ||
    upper.startsWith("DOCKER RESTART") ||
    upper.startsWith("RUNTIME START") ||
    upper.startsWith("RUNTIME STOP") ||
    upper.startsWith("RUNTIME RESTART") ||
    upper.startsWith("VAULT IMPORT") ||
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

  async testConnectionDraft(input: SaveConnectionInput): Promise<DbTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbTestResult>("test_connection_draft", { input });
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

  async dbListDatabaseTables(connectionId: string, database: string): Promise<DbTableNode[]> {
    if (!isTauriRuntime()) return [];
    return invoke<DbTableNode[]>("db_list_database_tables", { connectionId, database });
  },

  async dbTableStructure(
    connectionId: string,
    database: string | null,
    table: string,
  ): Promise<DbTableStructure> {
    if (!isTauriRuntime()) {
      return { database: database ?? "main", table, columns: [], ddl: null };
    }
    return invoke<DbTableStructure>("db_table_structure", {
      connectionId,
      database,
      table,
    });
  },

  async dbExecuteQuery(input: DbQueryInput, queryId?: string | null): Promise<DbQueryResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbQueryResult>("db_execute_query", {
      input,
      ...(queryId ? { queryId } : {}),
    });
  },

  async dbCancelQuery(queryId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_cancel_query", { queryId });
  },

  async dbExecuteBatchTx(input: DbBatchTxInput): Promise<DbBatchTxResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DbBatchTxResult>("db_execute_batch_tx", { input });
  },

  async dbDumpSql(
    input: DbDumpSqlInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbDumpSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<DbDumpSqlResult>("db_dump_sql", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbImportSql(
    input: DbImportSqlInput,
    taskId: string,
    onProgress?: (p: DbSqlIoProgress) => void,
  ): Promise<DbImportSqlResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = onProgress
      ? await listen<DbSqlIoProgress>("db-sql-io-progress", (evt) => {
          if (evt.payload.taskId === taskId) onProgress(evt.payload);
        })
      : null;
    try {
      return await invoke<DbImportSqlResult>("db_import_sql", { input, taskId });
    } finally {
      unlisten?.();
    }
  },

  async dbCancelSqlIo(taskId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("db_cancel_sql_io", { taskId });
  },

  async pickOpenFile(options?: {
    title?: string;
    filterName?: string;
    filterSpec?: string;
  }): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_open_file", {
      title: options?.title ?? null,
      filterName: options?.filterName ?? null,
      filterSpec: options?.filterSpec ?? null,
    });
  },

  async pickSaveFile(options?: {
    title?: string;
    defaultName?: string;
    filterName?: string;
    filterSpec?: string;
  }): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_save_file", {
      title: options?.title ?? null,
      defaultName: options?.defaultName ?? null,
      filterName: options?.filterName ?? null,
      filterSpec: options?.filterSpec ?? null,
    });
  },

  async redisScanKeys(input: RedisScanInput): Promise<RedisKeyEntry[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyEntry[]>("redis_scan_keys", { input });
  },

  async redisKeyDetail(
    connectionId: string,
    key: string,
    db?: number | null,
  ): Promise<RedisKeyDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyDetail>("redis_key_detail", {
      connectionId,
      key,
      ...(typeof db === "number" ? { db } : {}),
    });
  },

  async redisExecuteCommand(input: RedisCommandInput): Promise<RedisCommandResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisCommandResult>("redis_execute_command", { input });
  },

  async redisSaveKey(input: RedisSaveKeyInput): Promise<RedisKeyDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<RedisKeyDetail>("redis_save_key", { input });
  },

  async redisDeleteKey(input: RedisDeleteKeyInput): Promise<number> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<number>("redis_delete_key", { input });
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

  // -------------------------------------------------------------------------
  // SSH 终端、SFTP 文件管理与主机监控（Phase 1.2）
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // BYOK AI 服务商配置与对话闭环（Phase 1.2）
  // -------------------------------------------------------------------------
  async aiGetConfig(): Promise<AiConfigView> {
    if (!isTauriRuntime()) {
      return {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        temperature: 0.2,
        hasApiKey: false,
        apiKeyMasked: null,
      };
    }
    return invoke<AiConfigView>("ai_get_config");
  },

  async aiSaveConfig(input: SaveAiConfigInput): Promise<AiConfigView> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<AiConfigView>("ai_save_config", { input });
  },

  async aiTestConfig(): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("ai_test_config");
  },

  async aiChat(input: AiChatInput): Promise<AiChatReply> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<AiChatReply>("ai_chat", { input });
  },

  async aiChatStream(
    input: AiChatInput,
    options: { streamId: string; onChunk: (chunk: AiChatStreamChunk) => void },
  ): Promise<AiChatReply> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = await listen<AiChatStreamChunk>(
      `ai-chat-stream://${options.streamId}`,
      (event) => options.onChunk(event.payload),
    );
    try {
      return await invoke<AiChatReply>("ai_chat_stream", {
        streamId: options.streamId,
        input,
      });
    } finally {
      unlisten();
    }
  },

  async aiChatCancelStream(streamId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("ai_chat_cancel_stream", { streamId });
  },

  // -------------------------------------------------------------------------
  // 本地离线工具箱（Phase 2.1）
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // 本地与远端 SSH Docker 容器与镜像运维中心（Phase 2.2 / Wave 2）
  // -------------------------------------------------------------------------
  async dockerOverview(connectionId?: string | null): Promise<DockerOverview> {
    if (!isTauriRuntime()) {
      return {
        available: false,
        endpoint: "browser-preview",
        serverVersion: "",
        osInfo: "",
        arch: "",
        containersRunning: 0,
        containersStopped: 0,
        imagesCount: 0,
        message: DESKTOP_ONLY_MSG,
      };
    }
    return invoke<DockerOverview>("docker_overview", {
      connectionId: connectionId ?? null,
    });
  },

  async dockerListContainers(
    includeAll = true,
    query?: string,
    connectionId?: string | null,
  ): Promise<DockerContainerSummary[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerContainerSummary[]>("docker_list_containers", {
      includeAll,
      query: query ?? null,
      connectionId: connectionId ?? null,
    });
  },

  async dockerInspectContainer(
    containerId: string,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_inspect_container", {
      containerId,
      connectionId: connectionId ?? null,
    });
  },

  async dockerContainerLogs(
    input: DockerContainerLogsInput,
    connectionId?: string | null,
  ): Promise<DockerContainerLogsResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerContainerLogsResult>("docker_container_logs", {
      input,
      connectionId: connectionId ?? null,
    });
  },

  async dockerContainerAction(
    input: DockerContainerActionInput,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_container_action", {
      input,
      connectionId: connectionId ?? null,
    });
  },

  async dockerListImages(
    query?: string,
    connectionId?: string | null,
  ): Promise<DockerImageSummary[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerImageSummary[]>("docker_list_images", {
      query: query ?? null,
      connectionId: connectionId ?? null,
    });
  },

  async dockerRemoveImage(
    input: DockerRemoveImageInput,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_remove_image", {
      input,
      connectionId: connectionId ?? null,
    });
  },

  // -------------------------------------------------------------------------
  // 运维扩展：网站部署 / SSL 证书 / 网页监控 / 内网穿透
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // 高并发 HTTP 压测引擎（Phase 2.3）
  // -------------------------------------------------------------------------
  async testRunLoadTest(input: LoadTestInput): Promise<LoadTestResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<LoadTestResult>("test_run_load_test", { input });
  },

  async testStopLoadTest(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("test_stop_load_test");
  },

  // -------------------------------------------------------------------------
  // 本地 MITM HTTPS 抓包与一键回放（Phase 2.4）
  // -------------------------------------------------------------------------
  async mitmStatus(): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) {
      return {
        running: false,
        listenAddr: "browser-preview",
        port: 0,
        capturedCount: 0,
        totalSeen: 0,
        allowInsecureUpstream: false,
        ca: {
          certPath: "",
          fingerprintSha256: "",
          subjectCn: "OxiHelm Local MITM Root CA",
          notBefore: "",
          notAfter: "",
          certPem: "",
        },
      };
    }
    return invoke<MitmProxyStatus>("mitm_status");
  },

  async mitmStart(input: MitmStartInput): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmProxyStatus>("mitm_start", { input });
  },

  async mitmStop(): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmProxyStatus>("mitm_stop");
  },

  async mitmRegenerateCa(): Promise<MitmCaInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmCaInfo>("mitm_regenerate_ca");
  },

  async mitmInstallCaCert(confirmed: boolean, confirmPhrase?: string | null): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("mitm_install_ca_cert", {
      confirmed,
      confirmPhrase: confirmPhrase ?? null,
    });
  },

  async subscribeMitmCaptures(
    onEntry: (summary: CapturedHttpSummary) => void,
  ): Promise<() => void> {
    if (!isTauriRuntime()) return () => {};
    const unlisten = await listen<CapturedHttpSummary>("mitm-entry-captured", (event) => {
      onEntry(event.payload);
    });
    return () => {
      unlisten();
    };
  },

  async mitmListEntries(filter?: MitmListFilter): Promise<CapturedHttpSummary[]> {
    if (!isTauriRuntime()) return [];
    return invoke<CapturedHttpSummary[]>("mitm_list_entries", { filter: filter ?? null });
  },

  async mitmGetEntryDetail(id: string): Promise<CapturedHttpDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<CapturedHttpDetail>("mitm_get_entry_detail", { id });
  },

  async mitmClearEntries(): Promise<number> {
    if (!isTauriRuntime()) return 0;
    return invoke<number>("mitm_clear_entries");
  },

  // -------------------------------------------------------------------------
  // AI / 离线自动化测试用例生成与断言执行器（Phase 2.5）
  // -------------------------------------------------------------------------
  async testGenerateCases(input: GenerateTestCasesInput): Promise<GenerateTestCasesResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<GenerateTestCasesResult>("test_generate_cases", { input });
  },

  async testRunSuite(input: RunTestSuiteInput): Promise<TestSuiteRunResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<TestSuiteRunResult>("test_run_suite", { input });
  },

  // -------------------------------------------------------------------------
  // 本地软件服务管理与本机环境巡检（Phase 3.1）
  // -------------------------------------------------------------------------
  async runtimeDetectEnvironments(): Promise<LocalRuntimeInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<LocalRuntimeInfo[]>("runtime_detect_environments");
  },

  async runtimeServiceTemplates(): Promise<ServiceTemplateItem[]> {
    if (!isTauriRuntime()) return [];
    return invoke<ServiceTemplateItem[]>("runtime_service_templates");
  },

  async runtimeListServices(): Promise<ManagedServiceStatus[]> {
    if (!isTauriRuntime()) return [];
    return invoke<ManagedServiceStatus[]>("runtime_list_services");
  },

  async runtimeSaveService(input: SaveManagedServiceInput): Promise<ManagedServiceConfig> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ManagedServiceConfig>("runtime_save_service", { input });
  },

  async runtimeServiceAction(input: RuntimeServiceActionInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_service_action", { input });
  },

  async runtimeDeleteService(input: RuntimeDeleteServiceInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_delete_service", { input });
  },

  async runtimeServiceLogs(serviceId: string, tail = 200): Promise<RuntimeServiceLogsResult> {
    if (!isTauriRuntime()) return { serviceId, lines: [], truncated: false };
    return invoke<RuntimeServiceLogsResult>("runtime_service_logs", { serviceId, tail });
  },

  async runtimeRegisterConnection(
    input: RegisterServiceConnectionInput,
  ): Promise<ConnectionSummary> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ConnectionSummary>("runtime_register_connection", { input });
  },

  async runtimeSoftwareCatalog(): Promise<SoftwareCatalogItem[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SoftwareCatalogItem[]>("runtime_software_catalog");
  },

  async runtimeGetInstallDir(): Promise<SoftwareInstallDirInfo> {
    if (!isTauriRuntime()) {
      return {
        installDir: "./oxihelm-data/soft-services/apps",
        defaultInstallDir: "./oxihelm-data/soft-services/apps",
        exists: false,
      };
    }
    return invoke<SoftwareInstallDirInfo>("runtime_get_install_dir");
  },

  async runtimeSetInstallDir(installDir: string): Promise<SoftwareInstallDirInfo> {
    if (!isTauriRuntime()) {
      return {
        installDir,
        defaultInstallDir: "./oxihelm-data/soft-services/apps",
        exists: true,
      };
    }
    return invoke<SoftwareInstallDirInfo>("runtime_set_install_dir", { installDir });
  },

  async runtimeOpenInstallDir(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_install_dir");
  },

  async runtimeInstallSoftware(input: SoftwareInstallInput): Promise<SoftwareInstallResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareInstallResult>("runtime_install_software", { input });
  },

  async runtimeStartSoftwareInstall(
    input: SoftwareInstallInput,
  ): Promise<SoftwareInstallTaskState> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareInstallTaskState>("runtime_start_software_install", { input });
  },

  async runtimeCancelSoftwareInstall(softwareId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("runtime_cancel_software_install", { softwareId });
  },

  async runtimeListInstallTasks(): Promise<SoftwareInstallTaskState[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SoftwareInstallTaskState[]>("runtime_list_install_tasks");
  },

  async runtimeDismissInstallTask(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_dismiss_install_task", { softwareId });
  },

  async subscribeSoftwareInstallProgress(
    onProgress: (task: SoftwareInstallTaskState) => void,
  ): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<SoftwareInstallTaskState>("software-install-progress", (evt) => {
      onProgress(evt.payload);
    });
  },

  async runtimeReadSoftwareConfig(softwareId: string): Promise<SoftwareConfigFile> {
    if (!isTauriRuntime()) {
      return {
        softwareId,
        filePath: `[浏览器预览模式] ${softwareId}`,
        exists: false,
        content: "",
        language: "ini",
      };
    }
    return invoke<SoftwareConfigFile>("runtime_read_software_config", { softwareId });
  },

  async runtimeWriteSoftwareConfig(
    softwareId: string,
    content: string,
  ): Promise<SoftwareConfigFile> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareConfigFile>("runtime_write_software_config", {
      softwareId,
      content,
    });
  },

  async runtimeOpenHomepage(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_homepage", { softwareId });
  },

  async runtimeOpenSoftwareDir(
    softwareId: string,
    scope: "install" | "config" | "logs",
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_software_dir", { softwareId, scope });
  },

  async runtimeSoftwareLogs(softwareId: string): Promise<SoftwareLogsResult> {
    if (!isTauriRuntime()) {
      return { softwareId, logDir: "", stdoutLines: [], stderrLines: [] };
    }
    return invoke<SoftwareLogsResult>("runtime_software_logs", { softwareId });
  },

  async runtimeClearSoftwareLogs(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_clear_software_logs", { softwareId });
  },

  async runtimeUninstallSoftwareVersion(softwareId: string, version: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_uninstall_software_version", { softwareId, version });
  },

  async runtimeQuickStartSoftware(
    softwareId: string,
    version?: string | null,
    port?: number | null,
  ): Promise<ManagedServiceStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ManagedServiceStatus>("runtime_quick_start_software", {
      softwareId,
      version: version ?? null,
      port: port ?? null,
    });
  },

  async runtimeActivateSoftwareVersion(softwareId: string, version: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_activate_software_version", { softwareId, version });
  },

  async runtimePickDirectory(initialDir?: string | null): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("runtime_pick_directory", { initialDir: initialDir ?? null });
  },

  // -------------------------------------------------------------------------
  // E2EE 加密保险库备份/恢复（.oxhvault）与内置 MCP Server（Phase 3.3）
  // -------------------------------------------------------------------------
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
      if (input.oldPassword !== mockPassword) throw new Error("主密码错误或密文校验失败");
      if (input.newPassword.length < 6) throw new Error("新主密码长度不能少于 6 位");
      mockPassword = input.newPassword;
      return getMockVaultStatus();
    }
    return invoke<VaultStatus>("vault_change_password", { input });
  },

  async auditListLogs(limit = 30): Promise<AuditLogEntry[]> {
    if (!isTauriRuntime()) return [];
    return invoke<AuditLogEntry[]>("audit_list_logs", { limit });
  },

  async setWindowTheme(mode: "light" | "dark"): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("set_window_theme", { mode });
  },

  async showAppWindow(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("show_app_window");
  },

  async getDesktopSettings(): Promise<DesktopSettings> {
    if (!isTauriRuntime()) {
      try {
        const raw = window.localStorage.getItem("oxihelm.desktopSettings");
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<DesktopSettings>;
          return {
            trayEnabled: parsed.trayEnabled ?? true,
            closeToTray: parsed.closeToTray ?? true,
            autoStart: parsed.autoStart ?? false,
          };
        }
      } catch {
        // 忽略受限存储环境
      }
      return { trayEnabled: true, closeToTray: true, autoStart: false };
    }
    return invoke<DesktopSettings>("get_desktop_settings");
  },

  async saveDesktopSettings(input: DesktopSettings): Promise<DesktopSettings> {
    if (!isTauriRuntime()) {
      try {
        window.localStorage.setItem("oxihelm.desktopSettings", JSON.stringify(input));
      } catch {
        // 忽略受限存储环境
      }
      return input;
    }
    return invoke<DesktopSettings>("save_desktop_settings", { input });
  },

  async checkAppUpdate(): Promise<AppUpdateCheckResult> {
    if (!isTauriRuntime()) {
      return {
        currentVersion: __APP_VERSION__,
        latestVersion: __APP_VERSION__,
        hasUpdate: false,
        releaseName: "",
        releaseNotes: "",
        publishedAt: null,
        downloadUrl: "https://github.com/lyf0se/OxiHelm/releases",
        installerUrl: null,
        installerName: null,
        checksumsUrl: null,
        message: `浏览器预览模式：当前已是最新版本（v${__APP_VERSION__}）`,
      };
    }
    return invoke<AppUpdateCheckResult>("check_app_update");
  },

  async downloadAppUpdate(
    input: {
      installerUrl: string;
      fileName?: string | null;
      checksumsUrl?: string | null;
    },
    onProgress?: (progress: AppUpdateProgress) => void,
  ): Promise<AppUpdateDownloadResult> {
    if (!isTauriRuntime()) {
      throw new Error("浏览器预览模式不支持应用内下载更新，请使用桌面客户端。");
    }
    // 先注册事件监听再发起 IPC，避免首帧进度事件丢失
    let unlisten: UnlistenFn | null = null;
    if (onProgress) {
      unlisten = await listen<AppUpdateProgress>("app-update-progress", (event) => {
        onProgress(event.payload);
      });
    }
    try {
      return await invoke<AppUpdateDownloadResult>("download_app_update", {
        installerUrl: input.installerUrl,
        fileName: input.fileName ?? null,
        checksumsUrl: input.checksumsUrl ?? null,
      });
    } finally {
      if (unlisten) {
        unlisten();
      }
    }
  },

  async cancelAppUpdateDownload(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("cancel_app_update_download");
  },

  async installAppUpdate(savedPath: string): Promise<string> {
    if (!isTauriRuntime()) {
      throw new Error("浏览器预览模式不支持启动安装程序，请使用桌面客户端。");
    }
    return invoke<string>("install_app_update", { savedPath });
  },

  async openExternalUrl(url: string): Promise<void> {
    if (!isTauriRuntime()) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    await invoke<void>("open_external_url", { url });
  },

  async mcpClientConfig(): Promise<McpClientConfigInfo> {
    if (!isTauriRuntime()) {
      return {
        binaryName: "oxihelm-mcp",
        dataDir: "[浏览器预览模式]",
        defaultReadOnly: true,
        configJson: JSON.stringify(
          {
            mcpServers: {
              oxihelm: {
                command: "oxihelm-mcp",
                args: ["--data-dir", "./oxihelm-data"],
                env: { OXIHELM_VAULT_PASSWORD: "<替换为你的保险库主密码>" },
              },
            },
          },
          null,
          2,
        ),
        tools: [],
      };
    }
    return invoke<McpClientConfigInfo>("mcp_client_config");
  },
};
