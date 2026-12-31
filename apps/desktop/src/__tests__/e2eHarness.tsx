import { render, screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { expect, vi } from "vitest";
import type {
  AiConfigView,
  ConnectionSummary,
  RiskAssessInput,
  RiskAssessment,
  SavedHttpRequest,
} from "../types/oxihelm";

// 内存状态化 mock 后端（严格模拟 Rust 保险库、风控判定与所有模块响应）
export const state = {
  initialized: false,
  unlocked: false,
  password: "",
  sshSessionSeq: 0,
  connections: [] as ConnectionSummary[],
  httpRequests: [] as SavedHttpRequest[],
  totpCodes: [] as {
    id: string;
    issuer: string;
    account: string;
    code: string;
    period: number;
    remainingSecs: number;
    digits: number;
    algorithm?: string;
  }[],
  aiConfig: {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    temperature: 0.2,
    hasApiKey: false,
    apiKeyMasked: null,
  } as AiConfigView,
};

function evalRisk(input: RiskAssessInput): RiskAssessment {
  const tokens = input.command.trim().split(/\s+/);
  if ((tokens[0] || "").toUpperCase() === "LOADTEST") {
    const httpMethod = (tokens[1] || "GET").toUpperCase();
    const vuToken = tokens.find((t) => t.toUpperCase().startsWith("VU="));
    const concurrency = vuToken ? Number(vuToken.slice(3)) || 1 : 1;
    const isReadonly = httpMethod === "GET" || httpMethod === "HEAD" || httpMethod === "OPTIONS";
    const highRisk =
      concurrency >= 50 || (!isReadonly && concurrency >= 20) || input.env === "prod";
    return {
      level: highRisk ? "l2_destructive" : "l1_write_change",
      summary: highRisk ? "高危破坏性操作（红线拦截）" : "数据变更操作（需二次确认）",
      reasons: [
        highRisk ? "触发高并发或生产环境压测红线" : "高并发接口压测至少需要二次确认",
      ],
      requiresConfirmation: true,
      requiredConfirmPhrase: highRisk ? input.targetName : null,
      detectedActions: ["LOADTEST", httpMethod],
    };
  }

  if ((tokens[0] || "").toUpperCase() === "TESTSUITE") {
    const modeTok = (tokens[1] || "READONLY").toUpperCase();
    const isWrite = modeTok === "WRITE";
    const level =
      input.env === "prod"
        ? "l2_destructive"
        : isWrite
          ? "l1_write_change"
          : "l0_read_only";
    return {
      level,
      summary:
        level === "l2_destructive"
          ? "高危破坏性操作（红线拦截）"
          : level === "l1_write_change"
            ? "数据变更操作（需二次确认）"
            : "只读安全操作",
      reasons: [
        level === "l2_destructive"
          ? "禁止在生产环境运行未授权测试套件"
          : "自动化测试套件风险评估",
      ],
      requiresConfirmation: level !== "l0_read_only",
      requiredConfirmPhrase: level === "l2_destructive" ? input.targetName : null,
      detectedActions: ["TESTSUITE", modeTok],
    };
  }

  const upper = input.command.toUpperCase();
  const isDestructive =
    upper.includes("DROP ") ||
    upper.includes("RM ") ||
    upper.includes("KILL -9") ||
    upper.includes("DOCKER RM") ||
    upper.includes("DOCKER RMI") ||
    upper.includes("RUNTIME DELETE") ||
    upper.includes("VAULT IMPORT REPLACE") ||
    upper.includes("FLUSHALL") ||
    (upper.includes("DELETE ") && !upper.includes("WHERE"));
  const isWrite =
    isDestructive ||
    upper.startsWith("UPDATE ") ||
    upper.startsWith("DELETE ") ||
    upper.startsWith("KILL ") ||
    upper.startsWith("DOCKER START") ||
    upper.startsWith("DOCKER STOP") ||
    upper.startsWith("DOCKER RESTART") ||
    upper.startsWith("RUNTIME START") ||
    upper.startsWith("RUNTIME STOP") ||
    upper.startsWith("RUNTIME RESTART") ||
    upper.startsWith("RUNTIME INSTALL") ||
    upper.startsWith("NGINX DEPLOY") ||
    upper.startsWith("CERTBOT ") ||
    upper.startsWith("WECHAT CLOSE") ||
    upper.startsWith("WECHAT LAUNCH") ||
    upper.startsWith("VAULT IMPORT") ||
    upper.startsWith("POST ") ||
    upper.startsWith("ECHO WRITE");

  const level =
    isDestructive || (isWrite && input.env === "prod")
      ? "l2_destructive"
      : isWrite
        ? "l1_write_change"
        : "l0_read_only";

  return {
    level,
    summary:
      level === "l2_destructive"
        ? "高危破坏性操作（红线拦截）"
        : level === "l1_write_change"
          ? "数据变更操作（需二次确认）"
          : "只读安全操作",
    reasons: [level === "l2_destructive" ? "命中高危或生产环境红线规则" : "已通过本地静态解析"],
    requiresConfirmation: level !== "l0_read_only",
    requiredConfirmPhrase: level === "l2_destructive" ? input.targetName : null,
    detectedActions: [input.domain.toUpperCase()],
  };
}

export const mocks = {
  testConnectionDraft: vi.fn(async () => ({
    ok: true,
    serverVersion: "Linux 6.8.0",
    elapsedMs: 18,
    message: "SSH 认证成功：Linux 6.8.0",
  })),
  subscribeSshOutput: vi.fn(async () => () => {}),
  sshWriteTerminal: vi.fn(async () => {}),
  sshResizeTerminal: vi.fn(async () => {}),
  sshHostMetrics: vi.fn(async () => ({
    hostname: "prod-node-1",
    kernel: "6.8.0",
    uptime: "up 5 days",
    loadAvg: "0.12 0.18 0.25",
    cpuCores: 4,
    memTotalMb: 8192,
    memUsedMb: 2048,
    diskSummary: "18G/100G (18%)",
    collectedAtMs: Date.now(),
  })),
  dbSchemaTree: vi.fn(),
  dbListDatabaseTables: vi.fn(),
  dbListDatabaseObjects: vi.fn(),
  dbTableStructure: vi.fn(),
  dbTableColumnsBulk: vi.fn(),
  dbExecuteQuery: vi.fn(),
  httpSendRequest: vi.fn(),
  sshExecCommand: vi.fn(),
  sftpDelete: vi.fn(),
  aiTestConfig: vi.fn(),
  toolboxKillProcess: vi.fn(),
  dockerContainerAction: vi.fn(),
  dockerRemoveImage: vi.fn(),
  testRunLoadTest: vi.fn(),
  testStopLoadTest: vi.fn(async () => true),
  mitmStatus: vi.fn(),
  mitmStart: vi.fn(),
  mitmStop: vi.fn(),
  mitmRegenerateCa: vi.fn(),
  mitmListEntries: vi.fn(),
  mitmGetEntryDetail: vi.fn(),
  mitmClearEntries: vi.fn(async () => 1),
  testGenerateCases: vi.fn(),
  testRunSuite: vi.fn(),
  runtimeDetectEnvironments: vi.fn(),
  runtimeServiceTemplates: vi.fn(),
  runtimeListServices: vi.fn(),
  runtimeSaveService: vi.fn(),
  runtimeServiceAction: vi.fn(),
  runtimeDeleteService: vi.fn(),
  runtimeServiceLogs: vi.fn(),
  runtimeRegisterConnection: vi.fn(),
  runtimeSoftwareCatalog: vi.fn(),
  runtimeGetInstallDir: vi.fn(),
  runtimeSetInstallDir: vi.fn(),
  runtimeOpenInstallDir: vi.fn(async () => {}),
  runtimeInstallSoftware: vi.fn(),
  runtimeStartSoftwareInstall: vi.fn(),
  runtimeCancelSoftwareInstall: vi.fn(async () => true),
  runtimeListInstallTasks: vi.fn(async () => []),
  runtimeDismissInstallTask: vi.fn(async () => {}),
  subscribeSoftwareInstallProgress: vi.fn(),
  subscribeBackupSchedulerErrors: vi.fn(),
  runtimeReadSoftwareConfig: vi.fn(),
  runtimeWriteSoftwareConfig: vi.fn(),
  runtimeOpenHomepage: vi.fn(async () => {}),
  runtimeOpenSoftwareDir: vi.fn(async () => {}),
  runtimeSoftwareLogs: vi.fn(),
  runtimeClearSoftwareLogs: vi.fn(async () => {}),
  runtimeUninstallSoftwareVersion: vi.fn(async () => {}),
  runtimePickDirectory: vi.fn(async () => null),
  vaultExportBundle: vi.fn(),
  vaultImportBundle: vi.fn(),
  vaultChangePassword: vi.fn(),
  auditListLogs: vi.fn(),
  mcpClientConfig: vi.fn(),
  setWindowTheme: vi.fn(async () => {}),
  showAppWindow: vi.fn(async () => {}),
  getDesktopSettings: vi.fn(),
  saveDesktopSettings: vi.fn(),
  checkAppUpdate: vi.fn(),
  downloadAppUpdate: vi.fn(),
  cancelAppUpdateDownload: vi.fn(async () => true),
  installAppUpdate: vi.fn(),
  openExternalUrl: vi.fn(async () => {}),
  toolboxWechatStatus: vi.fn(),
  toolboxWechatPickExe: vi.fn(),
  toolboxWechatLaunch: vi.fn(),
  toolboxWechatCloseAll: vi.fn(),
  toolboxComputeTotpEphemeral: vi.fn(),
  toolboxNetworkEgress: vi.fn(),
  toolboxNetworkDiagnose: vi.fn(),
  toolboxHttpSpeedTest: vi.fn(),
  toolboxUrlTiming: vi.fn(),
  opsListRemoteSites: vi.fn(),
  opsDeploySite: vi.fn(),
  opsInspectDomainSsl: vi.fn(),
  opsListRemoteCerts: vi.fn(),
  opsIssueOrRenewCert: vi.fn(),
  opsMonitorSnapshot: vi.fn(),
  opsMonitorSaveTask: vi.fn(),
  opsMonitorDeleteTask: vi.fn(),
  opsMonitorSaveChannel: vi.fn(),
  opsMonitorDeleteChannel: vi.fn(),
  opsMonitorTestChannel: vi.fn(),
  opsMonitorCheckNow: vi.fn(),
  opsTunnelOverview: vi.fn(),
  opsTunnelSave: vi.fn(),
  opsTunnelDelete: vi.fn(),
  opsTunnelStart: vi.fn(),
  opsTunnelStop: vi.fn(),
};

/** `vi.mock("../lib/bridge", ...)` 的工厂返回值：与真实 oxiBridge 同名同签名。 */
export const bridgeMock = {
  isTauriRuntime: () => true,
  oxiBridge: {
    getOverview: vi.fn(async () => ({
      appName: "OxiHelm（锈舵）",
      version: __APP_VERSION__,
      vault: {
        initialized: state.initialized,
        unlocked: state.unlocked,
        dataDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm",
        connectionCount: state.connections.length,
      },
      modules: [
        { id: "vault", name: "零知识加密保险库", category: "安全底座", ready: true, description: "加密存储" },
        { id: "dev-db", name: "开发工作台", category: "开发工作台", ready: true, description: "数据库与 Redis" },
      ],
    })),
    vaultInitialize: vi.fn(async (pwd: string) => {
      if (pwd.length < 6) throw new Error("主密码长度不能少于 6 位");
      state.initialized = true;
      state.unlocked = true;
      state.password = pwd;
      return {
        initialized: true,
        unlocked: true,
        dataDir: "C:\\demo",
        connectionCount: state.connections.length,
      };
    }),
    vaultUnlock: vi.fn(async (pwd: string) => {
      if (pwd !== state.password) throw new Error("主密码错误");
      state.unlocked = true;
      return {
        initialized: true,
        unlocked: true,
        dataDir: "C:\\demo",
        connectionCount: state.connections.length,
      };
    }),
    vaultLock: vi.fn(async () => {
      state.unlocked = false;
      return {
        initialized: state.initialized,
        unlocked: false,
        dataDir: "C:\\demo",
        connectionCount: state.connections.length,
      };
    }),
    listConnections: vi.fn(async () => [...state.connections]),
    saveConnection: vi.fn(async (input) => {
      const now = new Date().toISOString();
      const item: ConnectionSummary = {
        id: input.id || `conn-${state.connections.length + 1}`,
        name: input.name,
        kind: input.kind,
        env: input.env,
        host: input.host,
        port: input.port,
        username: input.username,
        database: input.database,
        color: input.color,
        notes: input.notes,
        hasSecret: Boolean(input.secretPayload),
        createdAt: now,
        updatedAt: now,
      };
      state.connections = [item, ...state.connections.filter((c) => c.id !== item.id)];
      return item;
    }),
    deleteConnection: vi.fn(async (id: string) => {
      state.connections = state.connections.filter((c) => c.id !== id);
    }),
    assessCommandRisk: vi.fn(async (input: RiskAssessInput) => evalRisk(input)),
    dbTestConnection: vi.fn(async () => ({
      ok: true,
      serverVersion: "3.46.0",
      elapsedMs: 4,
      message: "连接成功，SQLite 版本 3.46.0",
    })),
    dbSchemaTree: mocks.dbSchemaTree,
    dbListDatabaseTables: mocks.dbListDatabaseTables,
    dbListDatabaseObjects: mocks.dbListDatabaseObjects,
    dbTableStructure: mocks.dbTableStructure,
    dbTableColumnsBulk: mocks.dbTableColumnsBulk,
    dbExecuteQuery: mocks.dbExecuteQuery,
    dbCancelQuery: vi.fn(async () => true),
    dbExecuteBatchTx: vi.fn(async (input: { statements: string[] }) => ({
      executedCount: input.statements.length,
      totalAffectedRows: input.statements.length,
      elapsedMs: 3,
      message: `原子事务提交成功：共执行 ${input.statements.length} 条语句`,
    })),
    dbDumpSql: vi.fn(),
    dbImportSql: vi.fn(),
    dbCancelSqlIo: vi.fn(async () => true),
    pickOpenFile: vi.fn(async () => null),
    pickSaveFile: vi.fn(async () => null),
    pickDirectory: vi.fn(async () => null),
    redisScanKeys: vi.fn(async () => []),
    redisKeyDetail: vi.fn(),
    redisExecuteCommand: vi.fn(),
    redisSaveKey: vi.fn(),
    redisDeleteKey: vi.fn(async () => 1),
    httpSendRequest: mocks.httpSendRequest,
    httpParseCurl: vi.fn(async () => ({
      id: null,
      name: "demo-api",
      method: "POST",
      url: "https://api.example.com/v1/demo",
      headers: [{ key: "Content-Type", value: "application/json", enabled: true }],
      body: '{"hello":"oxi"}',
      timeoutMs: 15000,
      followRedirects: true,
      env: "dev",
      confirmed: false,
      confirmPhrase: null,
    })),
    httpExportCurl: vi.fn(async () => "curl -X POST https://api.example.com/v1/demo"),
    listHttpRequests: vi.fn(async () => [...state.httpRequests]),
    saveHttpRequest: vi.fn(async (input) => {
      const saved: SavedHttpRequest = {
        id: input.id || `req-${state.httpRequests.length + 1}`,
        folder: input.folder,
        name: input.name,
        method: input.method,
        url: input.url,
        headers: input.headers,
        body: input.body,
        updatedAt: new Date().toISOString(),
      };
      state.httpRequests = [saved, ...state.httpRequests.filter((r) => r.id !== saved.id)];
      return saved;
    }),
    deleteHttpRequest: vi.fn(async (id: string) => {
      state.httpRequests = state.httpRequests.filter((r) => r.id !== id);
    }),
    testConnectionDraft: mocks.testConnectionDraft,
    sshListLocalKeys: vi.fn(async () => [
      { name: "id_ed25519_prod", path: "C:\\Users\\demo\\.ssh\\id_ed25519_prod", sizeBytes: 1680 },
    ]),
    sshReadLocalKey: vi.fn(
      async () =>
        "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCK\n-----END OPENSSH PRIVATE KEY-----",
    ),
    sshTestConnection: vi.fn(async () => ({
      ok: true,
      hostFingerprint: "SHA256:abc123def456",
      remoteOs: "Linux 6.8.0",
      elapsedMs: 12,
      message: "SSH 认证成功：Linux 6.8.0",
    })),
    sshOpenTerminal: vi.fn(async () => {
      state.sshSessionSeq += 1;
      return {
        sessionId: `sess-${state.sshSessionSeq}`,
        hostFingerprint: "SHA256:abc123def456",
      };
    }),
    sshWriteTerminal: mocks.sshWriteTerminal,
    sshResizeTerminal: mocks.sshResizeTerminal,
    sshCloseTerminal: vi.fn(async () => {}),
    subscribeSshOutput: mocks.subscribeSshOutput,
    sshExecCommand: mocks.sshExecCommand,
    sshHostMetrics: mocks.sshHostMetrics,
    sftpListDir: vi.fn(async () => ({
      cwd: "/root",
      entries: [
        {
          name: "nginx.conf",
          path: "/root/nginx.conf",
          isDir: false,
          size: 1024,
          permissions: "-rw-r--r-- (644)",
          modifiedTs: 1700000000,
        },
      ],
    })),
    sftpReadTextFile: vi.fn(async () => "server { listen 80; }"),
    sftpWriteTextFile: vi.fn(async () => {}),
    sftpUploadFile: vi.fn(async () => 128),
    sftpDownloadFile: vi.fn(async () => 128),
    sftpMkdir: vi.fn(async () => {}),
    sftpDelete: mocks.sftpDelete,
    sftpRename: vi.fn(async () => {}),
    sftpChmod: vi.fn(async () => {}),
    aiGetConfig: vi.fn(async () => ({ ...state.aiConfig })),
    aiSaveConfig: vi.fn(async (input) => {
      state.aiConfig = {
        provider: input.provider,
        baseUrl: input.baseUrl,
        model: input.model,
        temperature: input.temperature,
        hasApiKey: Boolean(input.apiKey || state.aiConfig.hasApiKey),
        apiKeyMasked: input.apiKey ? "sk-***9999" : state.aiConfig.apiKeyMasked,
      };
      return { ...state.aiConfig };
    }),
    aiTestConfig: mocks.aiTestConfig,
    toolboxListPorts: vi.fn(async () => [
      {
        protocol: "TCP",
        localAddr: "127.0.0.1",
        port: 8080,
        state: "LISTENING",
        pid: 4567,
        processName: "demo-server.exe",
        isProtected: false,
      },
      {
        protocol: "TCP",
        localAddr: "0.0.0.0",
        port: 445,
        state: "LISTENING",
        pid: 4,
        processName: "System",
        isProtected: true,
      },
    ]),
    toolboxKillProcess: mocks.toolboxKillProcess,
    toolboxListTotpCodes: vi.fn(async () => [...state.totpCodes]),
    toolboxSaveTotp: vi.fn(async (input) => {
      const id = input.id || `totp-${state.totpCodes.length + 1}`;
      const entry = {
        id,
        issuer: input.issuer,
        account: input.account,
        code: "123456",
        period: input.period,
        remainingSecs: 25,
        digits: input.digits,
        algorithm: input.algorithm,
      };
      const existingIdx = state.totpCodes.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        state.totpCodes = state.totpCodes.map((t, idx) => (idx === existingIdx ? entry : t));
      } else {
        state.totpCodes = [...state.totpCodes, entry];
      }
      return {
        id: entry.id,
        issuer: entry.issuer,
        account: entry.account,
        algorithm: input.algorithm,
        digits: input.digits,
        period: input.period,
        createdAt: new Date().toISOString(),
      };
    }),
    toolboxDeleteTotp: vi.fn(async (id: string) => {
      state.totpCodes = state.totpCodes.filter((t) => t.id !== id);
    }),
    toolboxParseOtpAuthUri: vi.fn(async () => ({
      issuer: "GitHub",
      account: "dev@oxihelm.local",
      secretBase32: "JBSWY3DPEHPK3PXP",
      algorithm: "sha1",
      digits: 6,
      period: 30,
    })),
    toolboxDecodeJwt: vi.fn(async () => ({
      header: { alg: "HS256", typ: "JWT" },
      payload: { sub: "oxihelm" },
      signatureB64: "sig",
      algorithm: "HS256",
      issuedAt: null,
      expiresAt: null,
      expired: false,
      remainingHint: "剩余有效 1 小时 0 分钟",
    })),
    toolboxComputeHashes: vi.fn(async () => ({
      sha1: "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d",
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      sha384: "59e1748777448c69de6b800d7a33bbfb9ff1b463e44354c3553bcdb9c666fa90125a3c79f90397bdf5f6a13de828684f",
      sha512: "9b71d224bd62f3785d96d46ad3ea3d73319bfbc2890caadae2dff72519673ca7",
      byteLen: 5,
    })),
    toolboxGeneratePasswords: vi.fn(async () => ["Oxi#Pass!2026AbCd"]),
    toolboxGenerateUuids: vi.fn(async () => ["550e8400-e29b-41d4-a716-446655440000"]),
    toolboxProbeTcp: vi.fn(async (host: string, port: number) => ({
      host,
      port,
      reachable: true,
      elapsedMs: 3,
      resolvedIps: ["127.0.0.1"],
      message: "端口可达",
    })),
    dockerOverview: vi.fn(async () => ({
      available: true,
      endpoint: "npipe:////./pipe/dockerDesktopLinuxEngine",
      serverVersion: "28.0.0",
      osInfo: "Docker Desktop",
      arch: "x86_64",
      containersRunning: 1,
      containersStopped: 0,
      imagesCount: 1,
      message: "已连接",
    })),
    dockerListContainers: vi.fn(async () => [
      {
        id: "31e448029d05abcdef",
        shortId: "31e448029d05",
        name: "mysql",
        image: "mysql:8.4",
        state: "running",
        status: "Up 20 minutes",
        createdTs: 1700000000,
        ports: [{ ip: "0.0.0.0", privatePort: 3306, publicPort: 3306, protocol: "tcp" }],
        networks: ["bridge"],
      },
    ]),
    dockerContainerLogs: vi.fn(async (input) => ({
      containerId: input.containerId,
      lines: ["ready for connections. Version: '8.4.13'"],
      truncated: false,
      elapsedMs: 8,
    })),
    dockerInspectContainer: vi.fn(async (containerId: string) =>
      JSON.stringify({ Id: containerId, State: { Status: "running" } }, null, 2),
    ),
    dockerContainerAction: mocks.dockerContainerAction,
    dockerListImages: vi.fn(async () => [
      {
        id: "sha256:1234567890abcdef",
        shortId: "1234567890ab",
        repoTags: ["mysql:8.4"],
        sizeBytes: 1100000000,
        createdTs: 1700000000,
        containers: 1,
      },
    ]),
    dockerRemoveImage: mocks.dockerRemoveImage,
    testRunLoadTest: mocks.testRunLoadTest,
    testStopLoadTest: mocks.testStopLoadTest,
    mitmStatus: mocks.mitmStatus,
    mitmStart: mocks.mitmStart,
    mitmStop: mocks.mitmStop,
    mitmRegenerateCa: mocks.mitmRegenerateCa,
    mitmInstallCaCert: vi.fn(async () => "已安装当前用户受信任根 CA"),
    subscribeMitmCaptures: vi.fn(async () => () => {}),
    mitmListEntries: mocks.mitmListEntries,
    mitmGetEntryDetail: mocks.mitmGetEntryDetail,
    mitmClearEntries: mocks.mitmClearEntries,
    testGenerateCases: mocks.testGenerateCases,
    testRunSuite: mocks.testRunSuite,
    runtimeDetectEnvironments: mocks.runtimeDetectEnvironments,
    runtimeServiceTemplates: mocks.runtimeServiceTemplates,
    runtimeListServices: mocks.runtimeListServices,
    runtimeSaveService: mocks.runtimeSaveService,
    runtimeServiceAction: mocks.runtimeServiceAction,
    runtimeDeleteService: mocks.runtimeDeleteService,
    runtimeServiceLogs: mocks.runtimeServiceLogs,
    runtimeRegisterConnection: mocks.runtimeRegisterConnection,
    runtimeSoftwareCatalog: mocks.runtimeSoftwareCatalog,
    runtimeGetInstallDir: mocks.runtimeGetInstallDir,
    runtimeSetInstallDir: mocks.runtimeSetInstallDir,
    runtimeOpenInstallDir: mocks.runtimeOpenInstallDir,
    runtimeInstallSoftware: mocks.runtimeInstallSoftware,
    runtimeStartSoftwareInstall: mocks.runtimeStartSoftwareInstall,
    runtimeCancelSoftwareInstall: mocks.runtimeCancelSoftwareInstall,
    runtimeListInstallTasks: mocks.runtimeListInstallTasks,
    runtimeDismissInstallTask: mocks.runtimeDismissInstallTask,
    subscribeSoftwareInstallProgress: mocks.subscribeSoftwareInstallProgress,
    subscribeBackupSchedulerErrors: mocks.subscribeBackupSchedulerErrors,
    runtimeReadSoftwareConfig: mocks.runtimeReadSoftwareConfig,
    runtimeWriteSoftwareConfig: mocks.runtimeWriteSoftwareConfig,
    runtimeOpenHomepage: mocks.runtimeOpenHomepage,
    runtimeOpenSoftwareDir: mocks.runtimeOpenSoftwareDir,
    runtimeSoftwareLogs: mocks.runtimeSoftwareLogs,
    runtimeClearSoftwareLogs: mocks.runtimeClearSoftwareLogs,
    runtimeUninstallSoftwareVersion: mocks.runtimeUninstallSoftwareVersion,
    runtimeQuickStartSoftware: vi.fn(async () => ({
      config: {
        id: "svc-quick-1",
        name: "MySQL",
        category: "数据库",
        command: "mysqld",
        args: [],
        port: 3306,
        envVars: [],
        createdAt: "2026-04-20T00:00:00Z",
        updatedAt: "2026-04-20T00:00:00Z",
      },
      running: true,
      pid: 4321,
      portOpen: true,
      logLinesCount: 3,
    })),
    runtimeActivateSoftwareVersion: vi.fn(async () => "已设为默认 PATH"),
    runtimePickDirectory: mocks.runtimePickDirectory,
    vaultExportBundle: mocks.vaultExportBundle,
    vaultImportBundle: mocks.vaultImportBundle,
    vaultChangePassword: mocks.vaultChangePassword,
    auditListLogs: mocks.auditListLogs,
    mcpClientConfig: mocks.mcpClientConfig,
    setWindowTheme: mocks.setWindowTheme,
    showAppWindow: mocks.showAppWindow,
    getDesktopSettings: mocks.getDesktopSettings,
    saveDesktopSettings: mocks.saveDesktopSettings,
    checkAppUpdate: mocks.checkAppUpdate,
    downloadAppUpdate: mocks.downloadAppUpdate,
    cancelAppUpdateDownload: mocks.cancelAppUpdateDownload,
    installAppUpdate: mocks.installAppUpdate,
    openExternalUrl: mocks.openExternalUrl,
    toolboxWechatStatus: mocks.toolboxWechatStatus,
    toolboxWechatPickExe: mocks.toolboxWechatPickExe,
    toolboxWechatLaunch: mocks.toolboxWechatLaunch,
    toolboxWechatCloseAll: mocks.toolboxWechatCloseAll,
    toolboxComputeTotpEphemeral: mocks.toolboxComputeTotpEphemeral,
    toolboxNetworkEgress: mocks.toolboxNetworkEgress,
    toolboxNetworkDiagnose: mocks.toolboxNetworkDiagnose,
    toolboxHttpSpeedTest: mocks.toolboxHttpSpeedTest,
    toolboxUrlTiming: mocks.toolboxUrlTiming,
    opsListRemoteSites: mocks.opsListRemoteSites,
    opsDeploySite: mocks.opsDeploySite,
    opsInspectDomainSsl: mocks.opsInspectDomainSsl,
    opsListRemoteCerts: mocks.opsListRemoteCerts,
    opsIssueOrRenewCert: mocks.opsIssueOrRenewCert,
    opsMonitorSnapshot: mocks.opsMonitorSnapshot,
    opsMonitorSaveTask: mocks.opsMonitorSaveTask,
    opsMonitorDeleteTask: mocks.opsMonitorDeleteTask,
    opsMonitorSaveChannel: mocks.opsMonitorSaveChannel,
    opsMonitorDeleteChannel: mocks.opsMonitorDeleteChannel,
    opsMonitorTestChannel: mocks.opsMonitorTestChannel,
    opsMonitorCheckNow: mocks.opsMonitorCheckNow,
    opsTunnelOverview: mocks.opsTunnelOverview,
    opsTunnelSave: mocks.opsTunnelSave,
    opsTunnelDelete: mocks.opsTunnelDelete,
    opsTunnelStart: mocks.opsTunnelStart,
    opsTunnelStop: mocks.opsTunnelStop,
    aiChat: vi.fn(async () => ({
      reply: "建议先查询表数据：",
      model: "deepseek-chat",
      elapsedMs: 120,
      actions: [
        {
          domain: "sql",
          command: "SELECT id, name FROM users LIMIT 10;",
          assessment: evalRisk({
            domain: "sql",
            command: "SELECT id, name FROM users LIMIT 10;",
            env: "dev",
            targetName: "本地SQLite",
          }),
        },
      ],
    })),
    aiChatStream: vi.fn(
      async (
        _input: unknown,
        options: {
          streamId: string;
          onChunk: (chunk: {
            streamId: string;
            kind: "delta" | "reasoning";
            text: string;
            model?: string;
          }) => void;
        },
      ) => {
        options.onChunk({
          streamId: options.streamId,
          kind: "reasoning",
          text: "先确认目标环境为 Dev",
          model: "deepseek-flash",
        });
        options.onChunk({
          streamId: options.streamId,
          kind: "delta",
          text: "当前工作区：**通用工作区**\n\n- **数据库**：查询前 10 条",
          model: "deepseek-flash",
        });
        return {
          reply: "当前工作区：**通用工作区**\n\n- **数据库**：查询前 10 条",
          reasoning: "先确认目标环境为 Dev",
          model: "deepseek-flash",
          elapsedMs: 120,
          actions: [
            {
              domain: "sql",
              command: "SELECT id, name FROM users LIMIT 10;",
              assessment: evalRisk({
                domain: "sql",
                command: "SELECT id, name FROM users LIMIT 10;",
                env: "dev",
                targetName: "本地SQLite",
              }),
            },
          ],
        };
      },
    ),
    aiChatCancelStream: vi.fn(async () => true),
  },
};

/** 顶栏模块切换。 */
export async function clickTopNav(user: ReturnType<typeof userEvent.setup>, label: string) {
  const header = screen.getByRole("banner");
  await user.click(within(header).getByRole("button", { name: label }));
}

/** 渲染 App 并完成主密码初始化，进入主工作台（App 由调用方注入，避免与 mock 工厂产生循环依赖）。 */
export async function unlockFreshApp(App: ComponentType, user: ReturnType<typeof userEvent.setup>) {
  render(<App />);
  const pwdInput = await screen.findByPlaceholderText("请设置一个高强度主密码");
  const confirmInput = screen.getByPlaceholderText("再次输入主密码");
  await user.type(pwdInput, "OxiTest#2026");
  await user.type(confirmInput, "OxiTest#2026");
  await user.click(screen.getByRole("button", { name: "创建并解锁保险库" }));
  await screen.findByText("OxiHelm 智能助手");
  expect(screen.getByText("我的连接")).toBeInTheDocument();
  expect(screen.queryByText(/Phase\s*\d/i)).not.toBeInTheDocument();
}

/** 每个用例执行前的共享状态与 mock 复位。 */
export function resetE2EState() {
  state.initialized = false;
  state.unlocked = false;
  state.password = "";
  state.connections = [];
  state.httpRequests = [];
  state.aiConfig = {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    temperature: 0.2,
    hasApiKey: false,
    apiKeyMasked: null,
  };
  vi.clearAllMocks();
  window.localStorage.removeItem("oxihelm.theme");
  mocks.dbSchemaTree.mockResolvedValue({
    databases: [
      {
        name: "main",
        tables: [{ name: "users", tableType: "TABLE", rowEstimate: 2, comment: null }],
      },
    ],
  });
  mocks.dbListDatabaseTables.mockResolvedValue([]);
  mocks.dbListDatabaseObjects.mockImplementation(async (connectionId, database) => ({
    name: database,
    tables: await mocks.dbListDatabaseTables(connectionId, database),
    objects: [],
  }));
  const defaultUsersColumns = [
    {
      name: "id",
      dataType: "INTEGER",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: null,
      extra: "PRIMARY KEY",
      comment: "主键",
    },
    {
      name: "name",
      dataType: "TEXT",
      nullable: false,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: "用户名",
    },
    {
      name: "bio",
      dataType: "TEXT",
      nullable: true,
      isPrimaryKey: false,
      defaultValue: null,
      extra: null,
      comment: null,
    },
  ];
  mocks.dbTableStructure.mockResolvedValue({
    database: "main",
    table: "users",
    columns: defaultUsersColumns,
    ddl: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);",
  });
  mocks.dbTableColumnsBulk.mockImplementation(async (_connectionId, database) => ({
    database,
    columnsByTable: { users: defaultUsersColumns },
  }));
  mocks.dbExecuteQuery.mockResolvedValue({
    columns: ["id", "name", "bio"],
    rows: [
      [1, "mars", null],
      [2, "oxihelm", "rust"],
    ],
    affectedRows: 0,
    elapsedMs: 3,
    truncated: false,
    message: "查询成功，返回 2 行",
  });
  mocks.httpSendRequest.mockResolvedValue({
    status: 200,
    statusText: "OK",
    elapsedMs: 42,
    sizeBytes: 24,
    headers: [{ key: "content-type", value: "application/json", enabled: true }],
    body: '{"ok":true,"from":"oxi"}',
    contentType: "application/json",
    isJson: true,
  });
  mocks.sshExecCommand.mockResolvedValue({
    stdout: "Linux ok",
    stderr: "",
    exitCode: 0,
    elapsedMs: 15,
  });
  mocks.sftpDelete.mockResolvedValue(undefined);
  mocks.aiTestConfig.mockResolvedValue("连接成功！模型 qwen2.5:7b 可用（耗时 35 ms）");
  mocks.toolboxWechatStatus.mockResolvedValue({
    installedPath: "D:\\Apps\\Weixin\\Weixin.exe",
    runningCount: 2,
    runningPaths: ["D:\\Apps\\Weixin\\Weixin.exe"],
    detectedHint: "已识别到本机微信安装路径",
  });
  mocks.toolboxWechatPickExe.mockResolvedValue("D:\\Apps\\Weixin\\Weixin.exe");
  mocks.toolboxWechatLaunch.mockResolvedValue({
    launchedCount: 3,
    closedCount: 2,
    message: "已先关闭 2 个旧实例，并成功拉起 3 个微信",
  });
  mocks.toolboxWechatCloseAll.mockResolvedValue({
    launchedCount: 0,
    closedCount: 2,
    message: "已关闭全部 2 个微信实例",
  });
  mocks.toolboxComputeTotpEphemeral.mockResolvedValue({
    secretBase32: "JBSWY3DPEHPK3PXP",
    issuer: "OxiHelm",
    account: "temporary",
    algorithm: "sha1",
    digits: 6,
    period: 30,
    code: "654321",
    remainingSecs: 24,
    otpauthUri: "otpauth://totp/OxiHelm:temporary?secret=JBSWY3DPEHPK3PXP&issuer=OxiHelm&algorithm=SHA1&digits=6&period=30",
  });
  mocks.toolboxNetworkEgress.mockResolvedValue({
    ip: "1.2.3.4",
    country: "中国",
    region: "广东",
    city: "深圳",
    isp: "China Telecom",
    asn: "AS4134",
    lineType: "住宅/宽带",
    isNativeIp: true,
    isShared: false,
    riskScore: 10,
    riskLabel: "极低风险",
    checkedAtMs: Date.now(),
  });
  mocks.toolboxNetworkDiagnose.mockResolvedValue({
    target: "example.com",
    port: null,
    resolvedIps: ["93.184.216.34"],
    pingSuccessCount: 3,
    pingTotalCount: 3,
    domesticAvgMs: 18,
    overseasAvgMs: 142,
    summary: "目标主机与端口检测正常（Ping 3/3，端口 2/2 均可达）",
    level: "ok",
    nodes: [
      { region: "本机", label: "ICMP Ping", target: "example.com", reachable: true, latencyMs: 32, message: "成功 3/3" },
      { region: "国内", label: "阿里 DNS", target: "223.5.5.5:53", reachable: true, latencyMs: 18, message: "TCP 连通" },
      { region: "港澳台", label: "台湾 HiNet", target: "168.95.1.1:53", reachable: true, latencyMs: 56, message: "TCP 连通" },
      { region: "海外", label: "Cloudflare 全球", target: "1.1.1.1:443", reachable: true, latencyMs: 142, message: "TCP 连通" },
    ],
  });
  mocks.toolboxHttpSpeedTest.mockResolvedValue({
    url: "https://example.com/",
    status: 200,
    ttfbMs: 85,
    totalMs: 120,
    sizeBytes: 1256,
    message: "HTTP 200 · 首字节 85 ms · 总耗时 120 ms",
  });
  mocks.toolboxUrlTiming.mockResolvedValue({
    url: "https://example.com/",
    finalUrl: "https://example.com/",
    status: 200,
    httpVersion: "HTTP/1.1",
    resolvedIps: ["93.184.216.34"],
    dnsMs: 12,
    tcpMs: 24,
    ttfbMs: 85,
    downloadMs: 18,
    totalMs: 139,
    sizeBytes: 1256,
    contentType: "text/html",
    headers: [{ key: "content-type", value: "text/html" }],
    message: "HTTP 200 · DNS 12 ms · TCP 24 ms · TTFB 85 ms · 下载 18 ms",
  });
  mocks.opsListRemoteSites.mockResolvedValue({
    serverType: "nginx",
    sites: [
      {
        name: "demo-site",
        configPath: "/etc/nginx/sites-enabled/demo-site.conf",
        domains: ["demo.example.com"],
        listenPorts: ["80", "443"],
        rootOrProxy: "/var/www/demo-site",
        sslEnabled: true,
      },
    ],
    message: "检测到 1 个 Nginx 站点",
  });
  mocks.opsDeploySite.mockResolvedValue({
    ok: true,
    configPath: "/etc/nginx/sites-enabled/demo-site.conf",
    uploadedFiles: 0,
    steps: ["已写入站点配置", "nginx -t 校验通过", "已执行重载"],
    message: "站点 demo-site 发布完成",
  });
  mocks.opsInspectDomainSsl.mockResolvedValue({
    domain: "github.com",
    issuer: "CN=Sectigo ECC Domain Validation Secure Server CA",
    notAfter: "2027-02-01 00:00:00 UTC",
    daysRemaining: 120,
    status: "valid",
    sanDomains: ["github.com", "*.github.com"],
    certPath: null,
    message: "有效（剩余 120 天）",
  });
  mocks.opsListRemoteCerts.mockResolvedValue([
    {
      domain: "demo.example.com",
      issuer: "Let's Encrypt",
      notAfter: "2027-01-15 00:00:00 UTC",
      daysRemaining: 25,
      status: "expiring",
      sanDomains: ["demo.example.com"],
      certPath: "/etc/letsencrypt/live/demo.example.com/fullchain.pem",
      message: "即将到期",
    },
  ]);
  mocks.opsIssueOrRenewCert.mockResolvedValue({
    ok: true,
    stdout: "Congratulations! All renewals succeeded.",
    stderr: "",
    message: "证书续期成功",
  });
  mocks.opsMonitorSnapshot.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsMonitorSaveTask.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsMonitorDeleteTask.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsMonitorSaveChannel.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsMonitorDeleteChannel.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsMonitorTestChannel.mockResolvedValue("测试通知已发送");
  mocks.opsMonitorCheckNow.mockResolvedValue({
    upCount: 0,
    downCount: 0,
    totalCount: 0,
    tasks: [],
    channels: [],
  });
  mocks.opsTunnelOverview.mockResolvedValue({
    tunnels: [],
    tools: { cloudflared: true, ssh: true, cpolar: false },
  });
  mocks.opsTunnelSave.mockResolvedValue({
    tunnels: [],
    tools: { cloudflared: true, ssh: true, cpolar: false },
  });
  mocks.opsTunnelDelete.mockResolvedValue({
    tunnels: [],
    tools: { cloudflared: true, ssh: true, cpolar: false },
  });
  mocks.opsTunnelStart.mockResolvedValue({
    tunnels: [],
    tools: { cloudflared: true, ssh: true, cpolar: false },
  });
  mocks.opsTunnelStop.mockResolvedValue({
    tunnels: [],
    tools: { cloudflared: true, ssh: true, cpolar: false },
  });
  mocks.runtimeListServices.mockResolvedValue([]);
  mocks.runtimeServiceTemplates.mockResolvedValue([]);
  mocks.runtimeDetectEnvironments.mockResolvedValue([]);
  mocks.runtimeSoftwareCatalog.mockResolvedValue([]);
  mocks.runtimeGetInstallDir.mockResolvedValue({
    installDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm\\soft-services\\apps",
    defaultInstallDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm\\soft-services\\apps",
    exists: true,
  });
  mocks.runtimeSetInstallDir.mockImplementation(async (installDir: string) => ({
    installDir,
    defaultInstallDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm\\soft-services\\apps",
    exists: true,
  }));
  mocks.runtimeInstallSoftware.mockResolvedValue({
    softwareId: "nginx",
    ok: true,
    command: "winget install --id nginxinc.nginx -e",
    output: "Successfully installed",
    message: "Nginx 安装完成",
  });
  mocks.runtimeStartSoftwareInstall.mockImplementation(async (input) => ({
    softwareId: input.softwareId,
    softwareName: input.softwareId === "nginx" ? "Nginx" : input.softwareId,
    version: input.version || "v1.26.3",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: 116 * 1024 * 1024,
    speedBps: 0,
    message: "正在准备下载...",
    installPath: input.installPath ?? null,
    command: "https://nginx.org/download/nginx-1.26.3.zip",
    output: "",
    updatedAtMs: Date.now(),
  }));
  mocks.runtimeListInstallTasks.mockResolvedValue([]);
  mocks.runtimeCancelSoftwareInstall.mockResolvedValue(true);
  mocks.subscribeSoftwareInstallProgress.mockResolvedValue(() => {});
  mocks.subscribeBackupSchedulerErrors.mockResolvedValue(() => {});
  mocks.runtimeReadSoftwareConfig.mockResolvedValue({
    softwareId: "git",
    filePath: "C:\\Users\\demo\\.gitconfig",
    exists: true,
    content: "[user]\n\tname = demo\n",
    defaultContent: "[user]\n\tname = default\n",
    language: "ini",
  });
  mocks.runtimeWriteSoftwareConfig.mockImplementation(async (id: string, content: string) => ({
    softwareId: id,
    filePath: "C:\\Users\\demo\\.gitconfig",
    exists: true,
    content,
    defaultContent: "[user]\n\tname = default\n",
    language: "ini",
  }));
  mocks.runtimeSoftwareLogs.mockResolvedValue({
    softwareId: "nginx",
    logDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm\\soft-services\\logs\\nginx",
    stdoutLines: [],
    stderrLines: [],
  });
  mocks.vaultExportBundle.mockResolvedValue({
    bundleJson: '{"format":"oxihelm-vault-backup","version":1,"ciphertextB64":"MOCK"}',
    exportedAt: new Date().toISOString(),
    connectionsCount: 1,
    httpRequestsCount: 2,
    totpCount: 1,
    hasAiConfig: true,
  });
  mocks.vaultImportBundle.mockResolvedValue({
    mode: "merge",
    connectionsImported: 1,
    httpRequestsImported: 2,
    totpImported: 1,
    aiConfigImported: true,
  });
  mocks.vaultChangePassword.mockResolvedValue({
    initialized: true,
    unlocked: true,
    dataDir: "C:\\demo",
    connectionCount: 0,
  });
  mocks.auditListLogs.mockResolvedValue([]);
  mocks.getDesktopSettings.mockResolvedValue({
    trayEnabled: true,
    closeToTray: true,
    autoStart: false,
  });
  mocks.saveDesktopSettings.mockImplementation(async (input) => input);
  mocks.checkAppUpdate.mockResolvedValue({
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
    message: `当前已是最新版本（v${__APP_VERSION__}）`,
  });
  mocks.downloadAppUpdate.mockReset();
  mocks.cancelAppUpdateDownload.mockResolvedValue(true);
  mocks.installAppUpdate.mockResolvedValue("已启动安装程序，应用即将自动退出以便完成覆盖更新");
  mocks.openExternalUrl.mockResolvedValue(undefined);
  mocks.mcpClientConfig.mockResolvedValue({
    binaryName: "oxihelm-mcp",
    dataDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm",
    defaultReadOnly: true,
    configJson: JSON.stringify(
      {
        mcpServers: {
          oxihelm: {
            command: "oxihelm-mcp",
            args: ["--data-dir", "C:\\Users\\demo\\AppData\\Local\\OxiHelm"],
          },
        },
      },
      null,
      2,
    ),
    tools: [
      { name: "oxihelm_overview", description: "全局概览", readOnly: true },
      { name: "oxihelm_db_query", description: "执行 SQL", readOnly: false },
    ],
  });
}
