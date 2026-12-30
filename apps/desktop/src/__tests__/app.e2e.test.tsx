import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiConfigView,
  ConnectionSummary,
  RiskAssessInput,
  RiskAssessment,
  SavedHttpRequest,
} from "../types/oxihelm";

// 内存状态化 mock 后端（严格模拟 Rust 保险库、风控判定与所有模块响应）
const state = vi.hoisted(() => ({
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
}));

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

const mocks = vi.hoisted(() => ({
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
  dbTableStructure: vi.fn(),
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
}));

vi.mock("../lib/bridge", () => ({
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
    dbTableStructure: mocks.dbTableStructure,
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
}));

import App from "../App";

async function clickTopNav(user: ReturnType<typeof userEvent.setup>, label: string) {
  const header = screen.getByRole("banner");
  await user.click(within(header).getByRole("button", { name: label }));
}

async function unlockFreshApp(user: ReturnType<typeof userEvent.setup>) {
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

describe("OxiHelm 全功能 UI 端到端交互测试", () => {
  beforeEach(() => {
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
    mocks.dbTableStructure.mockResolvedValue({
      database: "main",
      table: "users",
      columns: [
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
      ],
      ddl: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);",
    });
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
  });

  it("用例1：VaultGate 主密码校验、初始化、锁定与重新解锁全流程", async () => {
    const user = userEvent.setup();
    render(<App />);

    const pwdInput = await screen.findByPlaceholderText("请设置一个高强度主密码");
    const confirmInput = screen.getByPlaceholderText("再次输入主密码");
    const submitBtn = screen.getByRole("button", { name: "创建并解锁保险库" });

    // 短密码被拦截
    await user.type(pwdInput, "123");
    await user.type(confirmInput, "123");
    await user.click(submitBtn);
    expect(await screen.findByText("主密码长度不能少于 6 位")).toBeInTheDocument();

    // 两次密码不一致被拦截
    await user.clear(pwdInput);
    await user.clear(confirmInput);
    await user.type(pwdInput, "Strong#111");
    await user.type(confirmInput, "Strong#222");
    await user.click(submitBtn);
    expect(await screen.findByText("两次输入的主密码不一致")).toBeInTheDocument();

    // 正确初始化进入主工作台
    await user.clear(confirmInput);
    await user.type(confirmInput, "Strong#111");
    await user.click(submitBtn);
    expect(await screen.findByText("OxiHelm 智能助手")).toBeInTheDocument();

    // 锁定后退回解锁门禁
    await user.click(screen.getByRole("button", { name: /已解锁 · 锁定/ }));
    const unlockInput = await screen.findByPlaceholderText("请输入主密码以解锁本地连接");

    // 错密码提示错误
    await user.type(unlockInput, "WrongPwd");
    await user.click(screen.getByRole("button", { name: "验证主密码并解锁" }));
    expect(await screen.findByText("主密码错误")).toBeInTheDocument();

    // 正确密码重新进入
    await user.clear(unlockInput);
    await user.type(unlockInput, "Strong#111");
    await user.click(screen.getByRole("button", { name: "验证主密码并解锁" }));
    expect(await screen.findByText("OxiHelm 智能助手")).toBeInTheDocument();
  });

  it("用例2：两步新建连接向导、SSH 私钥模式、PROD 红线横幅、7 大导航与 Ctrl+K 面板", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // Step 1 -> Step 2 新建 PROD MySQL 连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(await screen.findByText("新建连接")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(await screen.findByText("新建 MySQL 连接")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "PROD 生产红线" }));
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "线上订单库");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));

    // 校验 PROD 徽标与红线横幅
    expect(await screen.findByText("PROD GUARD ON")).toBeInTheDocument();

    // 新建 SSH 私钥模式连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(screen.getByRole("button", { name: "SSH 远程终端与文件管理" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    await user.click(screen.getByRole("button", { name: "私钥 (PEM)" }));
    expect(screen.getByPlaceholderText(/BEGIN OPENSSH PRIVATE KEY/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "生产节点SSH");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));
    expect((await screen.findAllByText("生产节点SSH")).length).toBeGreaterThanOrEqual(1);

    // 依次切换 7 大模块确认零白屏报错
    for (const label of ["开发", "运维", "测试", "软件服务", "工具箱", "设置", "首页"]) {
      await clickTopNav(user, label);
    }

    // 触发 Ctrl+K 快速跳转
    await user.keyboard("{Control>}k{/Control}");
    const paletteInput = await screen.findByPlaceholderText("输入模块名或连接名快速跳转...");
    await user.type(paletteInput, "线上订单库");
    await user.click(await screen.findByText("打开连接：线上订单库"));
    expect(await screen.findByText("执行 SQL")).toBeInTheDocument();
  });

  it("用例3：DevWorkbench 表浏览、NULL 灰标与 L2 高危口令锁闭环", async () => {
    const user = userEvent.setup();
    state.connections = [
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("本地SQLite"))[0]);
    await user.click(screen.getByRole("button", { name: "测试连接" }));

    // 校验版本徽标与对象树表名出现
    expect(await screen.findByText(/v3\.46\.0/)).toBeInTheDocument();
    const tableBtn = await screen.findByRole("button", { name: "users" });
    await user.click(tableBtn);

    // 校验返回行、NULL 灰标、字段徽标，以及表结构 / DDL 切换
    expect(await screen.findByText("mars")).toBeInTheDocument();
    expect(screen.getByText("NULL")).toBeInTheDocument();
    expect(await screen.findByText("3 字段")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "表结构" }));
    expect(await screen.findByText("PRIMARY KEY")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "DDL" }));
    expect(
      await screen.findByText("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);"),
    ).toBeInTheDocument();

    // 切回查询标签页，输入无 WHERE DELETE 触发 L2 红色弹窗并校验口令锁
    await user.click(screen.getByText("查询 1"));
    const sqlBox = await screen.findByPlaceholderText(/输入 SQL 语句/);
    await user.clear(sqlBox);
    await user.type(sqlBox, "DELETE FROM users");
    mocks.dbExecuteQuery.mockClear();
    await user.click(screen.getByRole("button", { name: "执行 SQL" }));

    const confirmBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmBtn).toBeDisabled();

    const phraseInput = screen.getByPlaceholderText("请输入 本地SQLite");
    await user.type(phraseInput, "WRONG");
    expect(confirmBtn).toBeDisabled();

    await user.clear(phraseInput);
    await user.type(phraseInput, "本地SQLite");
    expect(confirmBtn).not.toBeDisabled();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "sqlite-1",
          sql: "DELETE FROM users",
          confirmed: true,
          confirmPhrase: "本地SQLite",
        }),
        expect.any(String),
      );
    });
  });

  it("用例4：TestWorkbench cURL 导入、PROD POST 拦截与加密保存", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "测试");

    // 导入 cURL
    await user.click(screen.getByRole("button", { name: "导入 cURL" }));
    const curlBox = await screen.findByPlaceholderText(/curl -X POST/);
    await user.type(curlBox, "curl -X POST https://api.example.com/v1/demo");
    await user.click(screen.getByRole("button", { name: "解析并填入" }));
    expect(await screen.findByDisplayValue("https://api.example.com/v1/demo")).toBeInTheDocument();

    // 切到 PROD 发送 POST -> 必须弹出 L2 红线确认框（限定在 main 主工作区避免匹配右侧 AI 抽屉的发送按钮）
    const mainArea = screen.getByRole("main");
    await user.selectOptions(within(mainArea).getByDisplayValue("DEV"), "prod");
    await user.click(within(mainArea).getByRole("button", { name: "发送" }));
    const confirmBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 demo-api"), "demo-api");
    await user.click(confirmBtn);

    expect(await screen.findByText("200 OK")).toBeInTheDocument();
    expect((await screen.findAllByText(/42 ms/)).length).toBeGreaterThanOrEqual(1);

    // 加密保存到左侧集合
    await user.click(screen.getByRole("button", { name: "加密保存" }));
    expect(await screen.findByText("加密请求集合 · 1")).toBeInTheDocument();
  });

  it("用例5：OpsWorkbench 指标/SFTP 删除风控、SettingsWorkbench BYOK 与 AI 抽屉联动", async () => {
    const user = userEvent.setup();
    state.connections = [
      {
        id: "ssh-1",
        name: "线上主机",
        kind: "ssh",
        env: "dev",
        host: "10.0.0.8",
        port: 22,
        username: "root",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    // 运维页：自动采集指标（每 5s 刷新）-> 新建终端移至标签栏旁 -> 右键菜单快捷键 -> 跨页 Keep-Alive
    mocks.sshHostMetrics.mockClear();
    mocks.sshWriteTerminal.mockClear();
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
        readText: vi.fn().mockResolvedValue("ls -la\n"),
      },
      configurable: true,
    });

    await clickTopNav(user, "运维");
    const opsPanel = document.querySelector('[data-nav-panel="ops"]') as HTMLElement;
    await user.click(await within(opsPanel).findByText("线上主机"));
    // 无需手动点击「采集指标」，自动采集主机指标并展示中文运行时间与自动刷新开关
    expect(await screen.findByText(/prod-node-1/)).toBeInTheDocument();
    expect(screen.getByText("已运行 5天")).toBeInTheDocument();
    expect(mocks.sshHostMetrics).toHaveBeenCalledWith("ssh-1");
    expect(screen.getByText("每 5s 自动刷新")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "切换自动刷新指标" }));
    expect(screen.getByText("已暂停自动刷新")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "切换自动刷新指标" }));
    expect(screen.getByText("每 5s 自动刷新")).toBeInTheDocument();

    // 测试连接加载 SFTP 文件，并确认不展示 SHA256 主机指纹
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("nginx.conf")).toBeInTheDocument();
    expect(screen.queryByText(/SHA256:abc123def456/)).not.toBeInTheDocument();

    // 初始未打开终端时不展示终端标签栏；双击主机自动打开 #1 终端并出现精简「+」图标按钮
    expect(screen.queryByRole("region", { name: "终端标签栏" })).not.toBeInTheDocument();
    mocks.subscribeSshOutput.mockClear();
    mocks.sshResizeTerminal.mockClear();
    await user.dblClick(within(opsPanel.querySelector("aside") as HTMLElement).getByText("线上主机"));
    await waitFor(() => expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(1));
    const tabBar = await screen.findByRole("region", { name: "终端标签栏" });
    const tab1 = within(tabBar).getByText("线上主机 #1");
    expect(tab1).toBeInTheDocument();
    const plusTabBtn = within(tabBar).getByRole("button", { name: "新建终端" });
    expect(plusTabBtn.textContent).toBe("");
    expect(screen.getByText(/Ctrl\+Shift\+C.*Ctrl\+Shift\+V.*右键菜单/)).toBeInTheDocument();

    // 右键打开终端自定义菜单：检查快捷键提示并触发粘贴（验证发送至 sess-1）
    fireEvent.contextMenu(screen.getByTestId("ssh-terminal-pane"));
    const ctxMenu = await screen.findByRole("menu", { name: "终端右键菜单" });
    expect(within(ctxMenu).getByText("Ctrl+Shift+C")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+V")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+A")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+L")).toBeInTheDocument();
    expect(within(ctxMenu).getByText("Ctrl+Shift+T")).toBeInTheDocument();
    await user.click(within(ctxMenu).getByRole("menuitem", { name: /粘贴/ }));
    await waitFor(() => expect(mocks.sshWriteTerminal).toHaveBeenCalledWith("sess-1", "ls -la\n"));

    // 点击标签栏旁精简「+」按钮新建第二个终端标签，并在 #1 与 #2 间来回切换验证不误发 resize
    await user.click(plusTabBtn);
    await waitFor(() => expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2));
    expect(within(tabBar).getByText("线上主机 #2")).toBeInTheDocument();
    await user.click(within(tabBar).getByText("线上主机 #1"));
    await user.click(within(tabBar).getByText("线上主机 #2"));
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    await user.click(screen.getByRole("button", { name: "终端" }));
    await user.click(screen.getByRole("button", { name: "并排分屏" }));
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    // 删除 SFTP 文件触发 L2 风控确认
    await user.click(screen.getByTitle("删除（触发风控确认）"));
    const delBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    await user.type(screen.getByPlaceholderText("请输入 线上主机"), "线上主机");
    await user.click(delBtn);
    await waitFor(() => expect(mocks.sftpDelete).toHaveBeenCalledTimes(1));

    // 设置页：点击左侧「AI 助手」 -> 验证已移除「温度」 -> 切到 Ollama 本地离线 -> 保存 -> 测试连接
    await clickTopNav(user, "设置");
    await user.click(await within(screen.getByRole("main")).findByRole("button", { name: "AI 助手" }));
    expect(screen.queryByText(/温度/)).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Ollama（本地离线）" }));
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByText("配置已加密保存至本地零知识保险库")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "测试已保存配置" }));
    expect((await screen.findAllByText(/模型 qwen2\.5:7b 可用/)).length).toBeGreaterThanOrEqual(1);

    // 切到工具箱输入临时 2FA 密钥，再切回运维验证终端与工具箱输入均 Keep-Alive 未丢失
    await clickTopNav(user, "工具箱");
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    const totpInput = await screen.findByPlaceholderText("BK5V TVQ7 D2RB...");
    await user.type(totpInput, "KEEPALIVEKEY");

    await clickTopNav(user, "运维");
    expect(within(screen.getByRole("region", { name: "终端标签栏" })).getByText("线上主机 #1")).toBeInTheDocument();
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    await clickTopNav(user, "工具箱");
    expect(screen.getByPlaceholderText("BK5V TVQ7 D2RB...")).toHaveValue("KEEPALIVEKEY");

    // 切到开发页选中 SQLite，再切回运维确认仍保留「线上主机」终端标签
    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("本地SQLite"))[0]);
    await clickTopNav(user, "运维");
    expect(within(screen.getByRole("region", { name: "终端标签栏" })).getByText("线上主机 #1")).toBeInTheDocument();
    expect(mocks.subscribeSshOutput).toHaveBeenCalledTimes(2);
    expect(mocks.sshResizeTerminal).toHaveBeenCalledTimes(0);

    // 返回开发页展开右侧 AI 助手抽屉 -> 一键执行建议 SQL -> 出现「发给 AI 分析」
    await clickTopNav(user, "开发");
    await clickTopNav(user, "AI 助手");
    const aiPanel = await screen.findByRole("complementary", { name: "AI 安全助手抽屉" });
    const chatBox = within(aiPanel).getByPlaceholderText(/描述你的需求/);
    await user.type(chatBox, "帮我查用户表");
    await user.click(within(aiPanel).getByRole("button", { name: "发送" }));

    const runActionBtn = await within(aiPanel).findByRole("button", { name: "执行" });
    await user.click(runActionBtn);
    // 默认「查询前确认」为关闭，L0 只读 SELECT 免弹窗直接执行
    expect(await within(aiPanel).findByRole("button", { name: "发给 AI 分析" })).toBeInTheDocument();
  });

  it("6. 本地离线工具箱：端口强杀 L2 风控弹窗、2FA URI 解析与哈希/密码生成", async () => {
    state.totpCodes = [];
    mocks.toolboxKillProcess.mockResolvedValue({ pid: 4567, message: "已发送强制终止信号给进程 PID 4567" });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    expect(await screen.findByText("demo-server.exe")).toBeInTheDocument();
    expect(screen.getByText("系统保护")).toBeInTheDocument();

    // 触发强杀 -9 -> L2 口令 PID:4567 确认后调用后端
    await user.click(screen.getByRole("button", { name: "强杀 -9" }));
    const confirmKillBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmKillBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 PID:4567"), "PID:4567");
    await user.click(confirmKillBtn);
    await waitFor(() =>
      expect(mocks.toolboxKillProcess).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 4567, force: true, confirmed: true, confirmPhrase: "PID:4567" }),
      ),
    );

    // 2FA 验证器：支持即时生成二维码、一键保存到加密保险库、编辑与删除
    mocks.toolboxComputeTotpEphemeral.mockResolvedValueOnce({
      secretBase32: "JBSWY3DPEHPK3PXP",
      issuer: "GitHub",
      account: "dev@oxihelm.local",
      algorithm: "sha1",
      digits: 6,
      period: 30,
      code: "654321",
      remainingSecs: 24,
      otpauthUri:
        "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&algorithm=SHA1&digits=6&period=30",
    });
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    expect(await screen.findByText("尚未保存任何 2FA 账号")).toBeInTheDocument();
    await user.type(
      screen.getByPlaceholderText("BK5V TVQ7 D2RB..."),
      "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP",
    );
    await user.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(mocks.toolboxComputeTotpEphemeral).toHaveBeenCalledWith(
        "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP",
      ),
    );
    expect(await screen.findByText("654 321")).toBeInTheDocument();
    expect(await screen.findByAltText("2FA 绑定二维码")).toBeInTheDocument();

    // 一键保存到保险库：验证自动预填与加密落盘列表回显
    await user.click(screen.getByRole("button", { name: "保存到保险库" }));
    expect(await screen.findByText("保存 2FA 账号到保险库")).toBeInTheDocument();
    expect(screen.getByLabelText("签发方 / 平台")).toHaveValue("GitHub");
    expect(screen.getByLabelText("账号标识")).toHaveValue("dev@oxihelm.local");
    await user.click(screen.getByRole("button", { name: "确认保存" }));
    expect(await screen.findByText("dev@oxihelm.local")).toBeInTheDocument();
    expect(screen.getByText("123 456")).toBeInTheDocument();

    // 编辑已保存账号（留空密钥保持原密文不变）
    await user.click(screen.getByRole("button", { name: "编辑 GitHub" }));
    expect(await screen.findByText("编辑已保存的 2FA 账号")).toBeInTheDocument();
    const editAccountInput = screen.getByLabelText("账号标识");
    await user.clear(editAccountInput);
    await user.type(editAccountInput, "ops@oxihelm.local");
    await user.click(screen.getByRole("button", { name: "确认保存" }));
    expect(await screen.findByText("ops@oxihelm.local")).toBeInTheDocument();

    // 删除确认弹窗
    await user.click(screen.getByRole("button", { name: "删除 GitHub" }));
    expect(await screen.findByText("确认删除 2FA 账号")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认删除" }));
    expect(await screen.findByText("尚未保存任何 2FA 账号")).toBeInTheDocument();

    // 加密分类：展开目录并验证文本 Hash 与 Token 生成器
    const navAside = screen.getByLabelText("工具箱目录");
    await user.click(within(navAside).getByRole("button", { name: "加密" }));
    await user.click(within(navAside).getByRole("button", { name: "文本 Hash" }));
    const hashInput = screen.getByPlaceholderText("输入文本实时计算...") as HTMLTextAreaElement;
    expect(hashInput.value).toBe("hello oxihelm");
    await user.clear(hashInput);
    await user.type(hashInput, "hello");
    await user.click(screen.getByRole("button", { name: "计算摘要" }));
    expect(
      await screen.findByText("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"),
    ).toBeInTheDocument();
    await user.click(within(navAside).getByRole("button", { name: "Token 生成器" }));
    await user.click(screen.getByRole("button", { name: "生成 Token" }));
    expect(await screen.findByText("Oxi#Pass!2026AbCd")).toBeInTheDocument();
  });

  it("7. 运维 Docker 本地引擎：容器列表、日志查看、L1 停止确认与 L2 镜像删除口令解锁", async () => {
    mocks.dockerContainerAction.mockResolvedValue("容器 31e448029d05 已停止");
    mocks.dockerRemoveImage.mockResolvedValue("镜像 1234567890ab 已删除");

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "运维");
    await user.click(await screen.findByRole("button", { name: "Docker" }));

    expect(await screen.findByText("Docker 28.0.0")).toBeInTheDocument();
    expect(await screen.findByText("mysql")).toBeInTheDocument();

    // 查看容器日志
    await user.click(screen.getByRole("button", { name: "日志" }));
    expect(await screen.findByText(/ready for connections/)).toBeInTheDocument();

    // 触发 L1 停止确认
    await user.click(screen.getByRole("button", { name: "停止" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.dockerContainerAction).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: "mysql", action: "stop", confirmed: true }),
      ),
    );

    // 切换到本地镜像 -> L2 删除镜像口令解锁
    await user.click(screen.getByRole("button", { name: "本地镜像" }));
    expect(await screen.findByText("mysql:8.4")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除镜像" }));
    const confirmRmiBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmRmiBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 mysql:8.4"), "mysql:8.4");
    await user.click(confirmRmiBtn);
    await waitFor(() =>
      expect(mocks.dockerRemoveImage).toHaveBeenCalledWith(
        expect.objectContaining({ imageTag: "mysql:8.4", confirmed: true, confirmPhrase: "mysql:8.4" }),
      ),
    );
  });

  it("8. 测试实验室高并发压测：一键加入压测、L1 确认、L2 高并发红线与延迟报告渲染", async () => {
    mocks.testRunLoadTest.mockResolvedValue({
      name: "未命名请求",
      method: "GET",
      url: "https://httpbin.org/get",
      concurrency: 10,
      aborted: false,
      totalRequests: 100,
      successCount: 98,
      errorCount: 2,
      networkErrorCount: 0,
      successRatePct: 98,
      elapsedMs: 420,
      qps: 238.1,
      totalBytes: 24576,
      avgMs: 38.4,
      minMs: 12.1,
      maxMs: 95.6,
      p50Ms: 35.2,
      p90Ms: 68.4,
      p95Ms: 79.8,
      p99Ms: 91.2,
      statusCounts: [
        { status: 200, count: 98 },
        { status: 500, count: 2 },
      ],
      latencyBuckets: [
        { label: "12.10-53.85 ms", count: 80, ratioPct: 80 },
        { label: "53.85-95.60 ms", count: 20, ratioPct: 20 },
      ],
      timeline: [{ sec: 1, rps: 238.1, avgMs: 38.4, errors: 2 }],
      sampleErrors: ["HTTP 500（×2）"],
      markdownReport: "# OxiHelm HTTP 并发压测报告\n\n- QPS: 238.1",
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 进入测试实验室 -> 一键加入压测（Keep-Alive 下 API 面板隐藏，限定非 hidden 节点断言）
    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "加入压测" }));
    await waitFor(() =>
      expect(
        screen
          .getAllByDisplayValue("https://httpbin.org/get")
          .some((el) => !el.closest("[hidden]")),
      ).toBe(true),
    );

    // 默认 DEV + VU=10 -> L1 二次确认
    await user.click(screen.getByRole("button", { name: "开始压测" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.testRunLoadTest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://httpbin.org/get",
          concurrency: 10,
          confirmed: true,
        }),
      ),
    );

    // 验证 KPI、直方图与 Markdown 导出按钮渲染
    expect(await screen.findByText("238.10")).toBeInTheDocument();
    expect(await screen.findByText("35.2 / 79.8 / 91.2 ms")).toBeInTheDocument();
    expect(await screen.findByText("12.10-53.85 ms")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "复制 Markdown 报告" })).toBeInTheDocument();

    // 切换高并发 VU=50 -> 必须触发 L2 口令解锁
    await user.click(screen.getByRole("button", { name: "50" }));
    await user.click(screen.getByRole("button", { name: "开始压测" }));
    const confirmL2Btn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmL2Btn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 未命名请求"), "未命名请求");
    await user.click(confirmL2Btn);
    await waitFor(() =>
      expect(mocks.testRunLoadTest).toHaveBeenCalledWith(
        expect.objectContaining({
          concurrency: 50,
          confirmed: true,
          confirmPhrase: "未命名请求",
        }),
      ),
    );
  });

  it("9. 测试实验室 MITM 抓包：启停代理、查看 CA 证书、过滤请求与一键回放到 API/压测", async () => {
    const mockCa = {
      certPath: "C:/oxihelm-data/mitm/oxihelm-ca.crt",
      fingerprintSha256: "AA:BB:CC:DD:11:22:33:44",
      subjectCn: "OxiHelm Local MITM Root CA",
      notBefore: "2026-01-01 UTC",
      notAfter: "2036-01-01 UTC",
      certPem: "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----",
    };
    const mockSummary = {
      id: "cap-1",
      seq: 1,
      scheme: "https",
      method: "POST",
      host: "api.demo.local",
      path: "/v1/orders",
      url: "https://api.demo.local/v1/orders",
      status: 201,
      elapsedMs: 18,
      reqSizeBytes: 24,
      respSizeBytes: 32,
      contentType: "application/json",
      error: null,
      capturedAt: new Date().toISOString(),
    };
    mocks.mitmStatus.mockResolvedValue({
      running: false,
      listenAddr: "127.0.0.1（未启动）",
      port: 0,
      capturedCount: 0,
      totalSeen: 0,
      allowInsecureUpstream: false,
      ca: mockCa,
    });
    mocks.mitmStart.mockImplementation(async () => {
      const runningState = {
        running: true,
        listenAddr: "127.0.0.1:9090",
        port: 9090,
        capturedCount: 1,
        totalSeen: 1,
        allowInsecureUpstream: false,
        ca: mockCa,
      };
      mocks.mitmStatus.mockResolvedValue(runningState);
      return runningState;
    });
    mocks.mitmStop.mockResolvedValue({
      running: false,
      listenAddr: "127.0.0.1（未启动）",
      port: 0,
      capturedCount: 1,
      totalSeen: 1,
      allowInsecureUpstream: false,
      ca: mockCa,
    });
    mocks.mitmListEntries.mockResolvedValue([mockSummary]);
    mocks.mitmGetEntryDetail.mockResolvedValue({
      summary: mockSummary,
      reqHeaders: [
        { key: "host", value: "api.demo.local", enabled: true },
        { key: "content-type", value: "application/json", enabled: true },
      ],
      reqBody: '{"item":"oxi"}',
      reqBodyTruncated: false,
      respHeaders: [{ key: "content-type", value: "application/json", enabled: true }],
      respBody: '{"created":true,"id":42}',
      respBodyTruncated: false,
      respIsJson: true,
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "MITM 抓包" }));

    // 启动抓包代理并检查监听地址与列表
    await user.click(await screen.findByRole("button", { name: "启动抓包代理" }));
    expect(await screen.findByText(/代理运行中 127\.0\.0\.1:9090/)).toBeInTheDocument();
    expect(await screen.findByText("/v1/orders")).toBeInTheDocument();

    // 展开 CA 证书与接入指南
    await user.click(screen.getByRole("button", { name: "CA 证书与接入指南" }));
    expect(await screen.findByText("OxiHelm Local MITM Root CA")).toBeInTheDocument();
    expect(await screen.findByText(/AA:BB:CC:DD:11:22:33:44/)).toBeInTheDocument();

    // 选中抓包记录并一键回放到 API 调试
    await user.click(screen.getByText("/v1/orders"));
    expect(await screen.findByText(/"created": true/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "回放到 API" }));
    expect(await screen.findByDisplayValue("https://api.demo.local/v1/orders")).toBeInTheDocument();

    // 切回 MITM 抓包 -> 选中记录 -> 一键加入并发压测
    await user.click(screen.getByRole("button", { name: "MITM 抓包" }));
    await user.click(await screen.findByText("/v1/orders"));
    await user.click(await screen.findByRole("button", { name: "加入压测" }));
    await waitFor(() =>
      expect(
        screen
          .getAllByDisplayValue("https://api.demo.local/v1/orders")
          .some((el) => !el.closest("[hidden]")),
      ).toBe(true),
    );
    expect(await screen.findByRole("button", { name: "开始压测" })).toBeInTheDocument();
  });

  it("10. PostgreSQL 开发工作台与测试实验室 AI/离线自动化用例断言闭环", async () => {
    state.connections = [
      {
        id: "pg-1",
        name: "分析库PG",
        kind: "postgres",
        env: "dev",
        host: "127.0.0.1",
        port: 5432,
        username: "postgres",
        database: "analytics",
        color: "#336791",
        notes: null,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    mocks.dbExecuteQuery.mockResolvedValue({
      columns: ["id", "amt"],
      rows: [[1, "12345.60"]],
      affectedRows: 0,
      elapsedMs: 9,
      truncated: false,
      message: "查询成功，返回 1 行",
    });
    mocks.testGenerateCases.mockResolvedValue({
      source: "offline_template",
      model: null,
      notice: "已通过纯本地离线启发式引擎生成 2 条标准用例",
      cases: [
        {
          id: "tc-1",
          name: "接口 · 正向基准",
          category: "positive",
          description: "校验 200 OK",
          method: "GET",
          url: "https://httpbin.org/get",
          headers: [],
          body: null,
          assertions: [{ kind: "status_in_range", target: null, expected: "200..299" }],
        },
      ],
    });
    mocks.testRunSuite.mockResolvedValue({
      suiteName: "未命名请求 · 自动化套件",
      totalCases: 1,
      passedCases: 1,
      failedCases: 0,
      passRatePct: 100,
      totalElapsedMs: 36,
      markdownReport: "# OxiHelm API 自动化测试报告\n\n通过率：100.00%",
      results: [
        {
          caseId: "tc-1",
          caseName: "接口 · 正向基准",
          category: "positive",
          method: "GET",
          url: "https://httpbin.org/get",
          passed: true,
          status: 200,
          elapsedMs: 36,
          error: null,
          responsePreview: '{"ok":true}',
          assertionResults: [
            {
              assertion: { kind: "status_in_range", target: null, expected: "200..299" },
              passed: true,
              actual: "200",
              message: "状态码 200 落在 200..299 范围内",
            },
          ],
        },
      ],
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 开发工作台选择 PostgreSQL 连接 -> 测试连接加载表树并点击表执行查询
    await clickTopNav(user, "开发");
    await user.click((await screen.findAllByText("分析库PG"))[0]);
    await user.click(await screen.findByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("users")).toBeInTheDocument();
    await user.click(screen.getByText("users"));
    expect(await screen.findByText("12345.60")).toBeInTheDocument();
    expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: 'SELECT * FROM "users" LIMIT 100;',
      }),
    );

    // 2. 测试实验室 -> 一键生成用例 -> 离线生成并执行断言
    await clickTopNav(user, "测试");
    await user.click(await screen.findByRole("button", { name: "生成用例" }));
    await user.click(await screen.findByRole("button", { name: "本地模板生成" }));
    expect(await screen.findByDisplayValue("接口 · 正向基准")).toBeInTheDocument();

    // DEV 只读直接执行
    await user.click(screen.getByRole("button", { name: "执行全部用例" }));
    expect(await screen.findByText("通过率 100.00%")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "复制 Markdown 报告" })).toBeInTheDocument();

    // 切换 PROD 红线再次执行 -> 必须弹出 L2 口令锁
    await user.selectOptions(screen.getByLabelText("测试套件环境"), "prod");
    await user.click(screen.getByRole("button", { name: "执行全部用例" }));
    const unlockBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(unlockBtn).toBeDisabled();
    await user.type(
      screen.getByPlaceholderText("请输入 未命名请求 · 自动化套件"),
      "未命名请求 · 自动化套件",
    );
    await user.click(unlockBtn);
    await waitFor(() =>
      expect(mocks.testRunSuite).toHaveBeenCalledWith(
        expect.objectContaining({
          env: "prod",
          confirmed: true,
          confirmPhrase: "未命名请求 · 自动化套件",
        }),
      ),
    );
  });

  it("11. 本地软件服务管理：39 款目录筛选、安装目录、版本安装、配置编辑、一键建连与托管进程闭环", async () => {
    const mockSvc = {
      config: {
        id: "svc-1",
        name: "本地演示服务",
        category: "Web 服务器",
        command: "python",
        args: ["-m", "http.server", "8000"],
        workingDir: null,
        port: 8000,
        envVars: [],
        notes: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      running: false,
      pid: null,
      portOpen: false,
      startedAt: null,
      lastExitCode: null,
      logLinesCount: 1,
    };
    mocks.runtimeListServices.mockResolvedValue([mockSvc]);
    mocks.runtimeServiceAction.mockResolvedValue("服务 `本地演示服务` 已启动（PID 4321）");
    mocks.runtimeDeleteService.mockResolvedValue("已删除托管服务 `本地演示服务`");
    mocks.runtimeServiceLogs.mockResolvedValue({
      serviceId: "svc-1",
      lines: ["[13:40:00][OUT] Serving HTTP on 127.0.0.1 port 8000"],
      truncated: false,
    });
    mocks.runtimeSoftwareCatalog.mockResolvedValue([
      {
        id: "nginx",
        name: "Nginx",
        category: "Web 服务器",
        description: "高性能 HTTP 与反向代理服务器",
        homepage: "https://nginx.org/",
        kind: "server",
        latestVersion: "v1.31.10",
        installed: false,
        installedVersion: null,
        executablePath: null,
        running: false,
        managedServiceId: null,
        defaultPort: 8080,
        connectKind: null,
        hasConfig: true,
        configPathHint: "C:\\apps\\nginx\\conf\\nginx.conf",
        installCommandPreview: "winget install --id nginxinc.nginx -e",
        dockerCommand: "docker run -d --name oxi-nginx -p 8080:80 nginx:alpine",
        availableVersions: [
          { version: "v1.31.10", label: "1.31.10（主线）", packageVersion: null },
          { version: "v1.26.3", label: "1.26.3（稳定）", packageVersion: "1.26.3" },
        ],
      },
      {
        id: "postgresql",
        name: "PostgreSQL",
        category: "数据库服务器",
        description: "功能强大的开源对象关系型数据库",
        homepage: "https://www.postgresql.org/",
        kind: "server",
        latestVersion: "v19.0",
        installed: true,
        installedVersion: "v17.4",
        executablePath: "C:\\Program Files\\PostgreSQL\\17\\bin\\postgres.exe",
        running: false,
        managedServiceId: null,
        defaultPort: 5432,
        connectKind: "postgres",
        hasConfig: true,
        configPathHint: "C:\\apps\\postgresql\\postgresql.conf",
        installCommandPreview: "winget install --id PostgreSQL.PostgreSQL.17 -e",
        dockerCommand: "docker run -d --name oxi-postgres -p 5432:5432 postgres:18",
        availableVersions: [{ version: "v19.0", label: "19.0（最新）", packageVersion: null }],
      },
      {
        id: "git",
        name: "Git",
        category: "语言 & 运行时",
        description: "分布式版本控制系统（支持在线编辑全局 .gitconfig）",
        homepage: "https://git-scm.com/",
        kind: "runtime",
        latestVersion: "v2.56.0",
        installed: true,
        installedVersion: "v2.56.0.windows.2",
        executablePath: "C:\\Program Files\\Git\\cmd\\git.exe",
        running: false,
        managedServiceId: null,
        defaultPort: null,
        connectKind: null,
        hasConfig: true,
        configPathHint: "C:\\Users\\demo\\.gitconfig",
        installCommandPreview: "winget install --id Git.Git -e",
        dockerCommand: null,
        availableVersions: [{ version: "v2.56.0", label: "2.56.0（推荐）", packageVersion: null }],
      },
    ]);
    mocks.runtimeRegisterConnection.mockImplementation(async (input) => {
      const created: ConnectionSummary = {
        id: "conn-pg-tpl",
        name: input.name,
        kind: input.kind,
        env: "dev",
        host: input.host,
        port: input.port,
        username: input.username,
        database: input.database,
        color: "#E06C3A",
        notes: "由本地软件服务管理中心一键注册",
        hasSecret: Boolean(input.password),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.connections = [created];
      return created;
    });

    const progressListeners = new Set<(task: Record<string, unknown>) => void>();
    mocks.subscribeSoftwareInstallProgress.mockImplementation(
      async (cb: (task: Record<string, unknown>) => void) => {
        progressListeners.add(cb);
        return () => {
          progressListeners.delete(cb);
        };
      },
    );

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 进入软件服务：校验状态胶囊与 7 大分类标签
    await clickTopNav(user, "软件服务");
    expect(await screen.findByText("Nginx")).toBeInTheDocument();
    expect(screen.getByText("PostgreSQL")).toBeInTheDocument();
    expect(screen.getAllByText("Git").length).toBeGreaterThanOrEqual(1);
    for (const cat of [
      "全部分类",
      "Web 服务器",
      "数据库服务器",
      "缓存 & 消息队列",
      "语言 & 运行时",
      "AI 编码",
      "对象存储",
    ]) {
      expect(screen.getByRole("button", { name: cat })).toBeInTheDocument();
    }

    // 2. 安装目录设置弹窗：修改并保存自定义目录
    await user.click(screen.getByRole("button", { name: "安装目录" }));
    const dirDialog = await screen.findByRole("dialog", { name: "安装目录设置" });
    const dirInput = within(dirDialog).getByPlaceholderText(/C:\\OxiHelm\\apps/);
    await user.clear(dirInput);
    await user.type(dirInput, "D:\\DevApps");
    await user.click(within(dirDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mocks.runtimeSetInstallDir).toHaveBeenCalledWith("D:\\DevApps"));

    // 3. 未安装软件 Nginx：选择版本 -> 统一 4 Tab 管理弹窗 -> 非阻塞后台安装 + 实时进度/取消 + 完成后自动刷新
    await user.click(screen.getByRole("button", { name: "Web 服务器" }));
    await user.click(await screen.findByRole("button", { name: "选择版本" }));
    const nginxDrawer = await screen.findByRole("dialog", { name: "Nginx 管理抽屉" });
    for (const tabName of ["服务", "版本管理", "配置文件", "日志"]) {
      expect(within(nginxDrawer).getByRole("button", { name: tabName })).toBeInTheDocument();
    }
    await user.click(within(nginxDrawer).getByRole("button", { name: "服务" }));
    expect(within(nginxDrawer).getByText("尚未安装任何 Nginx 版本")).toBeInTheDocument();
    await user.click(within(nginxDrawer).getByRole("button", { name: "前往版本管理安装" }));
    const verRow = within(nginxDrawer).getByText("Nginx-1.26.3").closest("tr");
    expect(verRow).not.toBeNull();
    await user.click(within(verRow!).getByRole("button", { name: "安装" }));
    const installDialog = await screen.findByRole("dialog", { name: "安装 Nginx 1.26.3" });
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await user.click(
      within(installDialog).getByLabelText("同时将该目录的上级目录设为所有软件的默认安装根目录"),
    );
    const catalogCallsBefore = mocks.runtimeSoftwareCatalog.mock.calls.length;
    await user.click(within(installDialog).getByRole("button", { name: "开始安装" }));
    await waitFor(() =>
      expect(mocks.runtimeStartSoftwareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          softwareId: "nginx",
          version: "v1.26.3",
          installPath: expect.stringContaining("1.26.3"),
          setParentAsDefault: true,
          confirmed: true,
        }),
      ),
    );
    // 非阻塞：提交后安装路径确认弹窗应立即关闭
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "安装 Nginx 1.26.3" })).not.toBeInTheDocument(),
    );
    await user.click(within(nginxDrawer).getByRole("button", { name: "关闭管理抽屉" }));

    // 推送流式下载进度，验证卡片实时展示下载速度与红色「取消」按钮
    await act(async () => {
      for (const cb of progressListeners) {
        cb({
          softwareId: "nginx",
          softwareName: "Nginx",
          version: "v1.26.3",
          phase: "downloading",
          downloadedBytes: 50.4 * 1024 * 1024,
          totalBytes: 116.0 * 1024 * 1024,
          speedBps: 16.8 * 1024 * 1024,
          message: "正在下载 50.4 / 116.0 MB",
          installPath: "D:\\DevApps\\nginx\\1.26.3",
          command: "https://nginx.org/download/nginx-1.26.3.zip",
          output: "",
          updatedAtMs: Date.now(),
        });
      }
    });
    expect(await screen.findByText("正在下载 50.4 / 116.0 MB · 16.8 MB/s")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(mocks.runtimeCancelSoftwareInstall).toHaveBeenCalledWith("nginx"),
    );

    // 推送完成事件，验证自动刷新软件目录
    await act(async () => {
      for (const cb of progressListeners) {
        cb({
          softwareId: "nginx",
          softwareName: "Nginx",
          version: "v1.26.3",
          phase: "completed",
          downloadedBytes: 116.0 * 1024 * 1024,
          totalBytes: 116.0 * 1024 * 1024,
          speedBps: 0,
          message: "Nginx v1.26.3 安装完成",
          installPath: "D:\\DevApps\\nginx\\1.26.3",
          command: "https://nginx.org/download/nginx-1.26.3.zip",
          output: "",
          updatedAtMs: Date.now(),
        });
      }
    });
    await waitFor(() =>
      expect(mocks.runtimeSoftwareCatalog.mock.calls.length).toBeGreaterThan(catalogCallsBefore),
    );

    // 4. 已安装工具 Git：点击「配置」在线编辑并保存 .gitconfig
    await user.click(screen.getByRole("button", { name: "语言 & 运行时" }));
    await user.click(await screen.findByRole("button", { name: "配置" }));
    const gitDrawer = await screen.findByRole("dialog", { name: "Git 管理抽屉" });
    const cfgEditor = await within(gitDrawer).findByDisplayValue(/name = demo/);
    await user.clear(cfgEditor);
    await user.type(cfgEditor, "[[user]\n\tname = oxihelm\n");
    await user.click(within(gitDrawer).getByRole("button", { name: "保存配置" }));
    await waitFor(() =>
      expect(mocks.runtimeWriteSoftwareConfig).toHaveBeenCalledWith(
        "git",
        "[user]\n\tname = oxihelm\n",
      ),
    );
    await user.click(within(gitDrawer).getByRole("button", { name: "关闭管理抽屉" }));

    // 5. 托管进程抽屉：保留自定义服务 L1 启动、查看日志与 L2 口令删除闭环
    await user.click(screen.getByRole("button", { name: /托管进程/ }));
    const svcDrawer = await screen.findByRole("dialog", { name: "托管本地进程管理" });
    expect(within(svcDrawer).getByText("本地演示服务")).toBeInTheDocument();
    await user.click(within(svcDrawer).getByRole("button", { name: "启动" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.runtimeServiceAction).toHaveBeenCalledWith(
        expect.objectContaining({ serviceId: "svc-1", action: "start", confirmed: true }),
      ),
    );
    await user.click(within(svcDrawer).getByRole("button", { name: /日志 \(1\)/ }));
    expect(
      await within(svcDrawer).findByText(/Serving HTTP on 127\.0\.0\.1 port 8000/),
    ).toBeInTheDocument();
    await user.click(within(svcDrawer).getByRole("button", { name: "删除" }));
    const confirmDel = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(confirmDel).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 本地演示服务"), "本地演示服务");
    await user.click(confirmDel);
    await waitFor(() =>
      expect(mocks.runtimeDeleteService).toHaveBeenCalledWith(
        expect.objectContaining({
          serviceId: "svc-1",
          confirmed: true,
          confirmPhrase: "本地演示服务",
        }),
      ),
    );
    await user.click(within(svcDrawer).getByRole("button", { name: "关闭托管进程抽屉" }));

    // 6. 数据库软件 PostgreSQL：管理 -> 一键注册到开发工作台
    await user.click(screen.getByRole("button", { name: "数据库服务器" }));
    await user.click(await screen.findByRole("button", { name: "管理" }));
    const pgDrawer = await screen.findByRole("dialog", { name: "PostgreSQL 管理抽屉" });
    await user.click(within(pgDrawer).getByRole("button", { name: "一键注册到开发工作台" }));
    await user.click(await screen.findByRole("button", { name: "加密注册并进入" }));
    await waitFor(() =>
      expect(mocks.runtimeRegisterConnection).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "postgres", port: 5432 }),
      ),
    );
    expect(await screen.findByText("执行 SQL")).toBeInTheDocument();
  });

  it("12. 设置工作台：E2EE .oxhvault 加密导出、Merge L1 / Replace L2 口令恢复与内置 MCP 配置", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "设置");

    // 1. 切换到「内置 MCP Server」验证配置块与工具标签渲染
    await user.click(await screen.findByRole("button", { name: "内置 MCP Server" }));
    expect(
      await screen.findByText("内置本地 MCP Server（对接 Claude / Cursor / Antigravity）"),
    ).toBeInTheDocument();
    expect(await screen.findByText("oxihelm_overview")).toBeInTheDocument();
    expect(screen.getByText("oxihelm_db_query")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制 MCP 配置" })).toBeInTheDocument();

    // 2. 切换到「加密备份与恢复」导出 E2EE .oxhvault 加密备份（短口令拦截 -> 合法口令导出）
    await user.click(screen.getByRole("button", { name: "加密备份与恢复" }));
    const exportInput = await screen.findByPlaceholderText("设置独立备份加密口令（至少 8 位）");
    await user.type(exportInput, "12345");
    await user.click(screen.getByRole("button", { name: "导出加密备份" }));
    expect(await screen.findByText("备份加密口令长度不能少于 8 位")).toBeInTheDocument();

    await user.clear(exportInput);
    await user.type(exportInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导出加密备份" }));
    expect(await screen.findByText(/已生成 \.oxhvault 加密备份/)).toBeInTheDocument();
    expect(mocks.vaultExportBundle).toHaveBeenCalledWith("BackupStrong#2026");

    // 3. Merge 模式 L1 确认恢复
    const bundleInput = screen.getByPlaceholderText('{"format":"oxihelm-vault-backup","version":1,...}');
    const importPwInput = screen.getByPlaceholderText("输入备份解密口令");
    await user.type(bundleInput, '{{"format":"oxihelm-vault-backup"}}');
    await user.type(importPwInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导入并恢复备份" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.vaultImportBundle).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "merge",
          confirmed: true,
        }),
      ),
    );

    // 4. Replace 模式 L2 口令解锁恢复（必须输入 REPLACE_VAULT）
    mocks.vaultImportBundle.mockResolvedValueOnce({
      mode: "replace",
      connectionsImported: 1,
      httpRequestsImported: 2,
      totpImported: 1,
      aiConfigImported: true,
    });
    await user.click(screen.getByRole("button", { name: "覆盖恢复 (Replace)" }));
    await user.type(importPwInput, "BackupStrong#2026");
    await user.click(screen.getByRole("button", { name: "导入并恢复备份" }));

    const unlockBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    expect(unlockBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("请输入 REPLACE_VAULT"), "REPLACE_VAULT");
    await user.click(unlockBtn);
    await waitFor(() =>
      expect(mocks.vaultImportBundle).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "replace",
          confirmed: true,
          confirmPhrase: "REPLACE_VAULT",
        }),
      ),
    );
  });

  it("13. 设置工作台：修改主密码、自动锁定超时配置与本地安全审计日志展示", async () => {
    mocks.auditListLogs.mockResolvedValue([
      {
        id: 1,
        timestamp: new Date().toISOString(),
        domain: "sql",
        target: "prod-mysql",
        riskLevel: "l2_destructive",
        commandPreview: "DROP TABLE orders;",
        allowed: false,
        message: "高危红线拦截",
      },
      {
        id: 2,
        timestamp: new Date().toISOString(),
        domain: "http",
        target: "api-gw",
        riskLevel: "l1_write_change",
        commandPreview: "POST https://api.example.com token=***REDACTED***",
        allowed: true,
        message: "已二次确认放行",
      },
    ]);

    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "设置");
    await user.click(await screen.findByRole("button", { name: "安全与保险库" }));

    // 1. 验证审计日志加载与脱敏展示
    expect(await screen.findByText("DROP TABLE orders;")).toBeInTheDocument();
    expect(screen.getByText(/token=\*\*\*REDACTED\*\*\*/)).toBeInTheDocument();
    expect(screen.getByText("L2 高危")).toBeInTheDocument();
    expect(screen.getByText("拦截")).toBeInTheDocument();

    // 2. 切换闲置自动锁定时间并持久化到 localStorage
    const lockSelect = screen.getByLabelText("闲置自动锁定");
    await user.selectOptions(lockSelect, "5");
    expect(window.localStorage.getItem("oxihelm.autoLockMinutes")).toBe("5");

    // 3. 修改主密码（两次不一致拦截 -> 合法改密成功）
    const oldInput = screen.getByPlaceholderText("输入当前主密码");
    const newInput = screen.getByPlaceholderText("输入新主密码（至少 6 位）");
    const confirmInput = screen.getByPlaceholderText("再次输入新主密码");
    await user.type(oldInput, "OxiTest#2026");
    await user.type(newInput, "NewPass#2027");
    await user.type(confirmInput, "Mismatch#000");
    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    expect(await screen.findByText("两次输入的新主密码不一致")).toBeInTheDocument();

    await user.clear(confirmInput);
    await user.type(confirmInput, "NewPass#2027");
    await user.click(screen.getByRole("button", { name: "修改主密码" }));
    expect(await screen.findByText("主密码已原子轮换并完成全表重加密")).toBeInTheDocument();
    expect(mocks.vaultChangePassword).toHaveBeenCalledWith({
      oldPassword: "OxiTest#2026",
      newPassword: "NewPass#2027",
    });

    // 4. 手动刷新审计日志
    await user.click(screen.getByRole("button", { name: "刷新审计日志" }));
    await waitFor(() => expect(mocks.auditListLogs.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("14. 多主题配色系统：默认冷瓷浅色与靛海蓝强调色、默认深曜石侧边导航、模式切换与布局切换", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 默认应启用冷瓷浅色 + 青黛强调色 + 侧边精工导航坞
    expect(document.documentElement.dataset.theme).toBe("clean-light");
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--oxi-accent").toLowerCase()).toBe(
      "#0d9488",
    );
    expect(screen.getByLabelText("侧边主导航")).toBeInTheDocument();
    expect(mocks.setWindowTheme).toHaveBeenCalledWith("light");

    // 2. 在设置页「外观主题」确认已移除「画布色调」并切换暗色 -> 亮色
    await clickTopNav(user, "设置");
    expect(screen.queryByText("画布色调")).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "暗色" }));
    expect(document.documentElement.dataset.colorMode).toBe("dark");
    expect(window.localStorage.getItem("oxihelm.appearanceMode")).toBe("dark");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("dark");

    await user.click(await screen.findByRole("button", { name: "亮色" }));
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(window.localStorage.getItem("oxihelm.appearanceMode")).toBe("light");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("light");

    // 3. 切换独立强调色为「墨黑」并校验运行时 CSS 变量
    await user.click(screen.getByRole("button", { name: "墨黑" }));
    expect(document.documentElement.style.getPropertyValue("--oxi-accent").toLowerCase()).toBe(
      "#111827",
    );
    expect(window.localStorage.getItem("oxihelm.accent")).toContain("ink");

    // 4. 切换为「顶部导航」布局并切回「侧边导航」
    await user.click(screen.getByRole("button", { name: /顶部导航/ }));
    expect(window.localStorage.getItem("oxihelm.layout")).toBe("top");
    expect(screen.queryByLabelText("侧边主导航")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /侧边导航/ }));
    expect(window.localStorage.getItem("oxihelm.layout")).toBe("sidebar");
    expect(screen.getByLabelText("侧边主导航")).toBeInTheDocument();
  });

  it("15. 核心联动能力：URI 解析建连、常规与托盘、数据库偏好预览与工具箱时间戳/正则测试", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 新建连接弹窗：通过 URI 新建自动解析填充 postgres 连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(await screen.findByRole("button", { name: "通过 URI 新建" }));
    const uriInput = await screen.findByPlaceholderText(/postgres:\/\/user:pass/);
    await user.type(uriInput, "postgres://admin:secret@10.0.0.2:5432/prod_db");
    await user.click(screen.getByRole("button", { name: "解析并继续" }));
    expect(await screen.findByText("新建 PostgreSQL 连接")).toBeInTheDocument();
    expect(screen.getByDisplayValue("10.0.0.2")).toBeInTheDocument();
    expect(screen.getByDisplayValue("5432")).toBeInTheDocument();
    expect(screen.getByDisplayValue("admin")).toBeInTheDocument();
    expect(screen.getByDisplayValue("prod_db")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));

    // 2. 设置 -> 常规与托盘：测试系统托盘、关闭最小化、开机自启动与居中新手引导
    await clickTopNav(user, "设置");
    await user.click(await screen.findByRole("button", { name: "常规与托盘" }));
    const traySwitch = await screen.findByRole("switch", { name: "启用系统托盘" });
    const closeSwitch = screen.getByRole("switch", { name: "关闭时最小化到托盘" });
    const autoStartSwitch = screen.getByRole("switch", { name: "开机自启动" });
    expect(traySwitch).toHaveAttribute("aria-checked", "true");
    expect(closeSwitch).not.toBeDisabled();
    expect(autoStartSwitch).toHaveAttribute("aria-checked", "false");

    await user.click(autoStartSwitch);
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith({
        trayEnabled: true,
        closeToTray: true,
        autoStart: true,
      }),
    );

    await user.click(traySwitch);
    await waitFor(() =>
      expect(mocks.saveDesktopSettings).toHaveBeenLastCalledWith({
        trayEnabled: false,
        closeToTray: true,
        autoStart: true,
      }),
    );
    expect(closeSwitch).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "重新开始引导" }));
    expect(await screen.findByRole("dialog", { name: "新手引导" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭新手引导" }));
    expect(screen.queryByRole("dialog", { name: "新手引导" })).not.toBeInTheDocument();

    // 3. 设置 -> 数据库偏好：验证五大分组、全部关键开关联动、下拉选项与预览持久化
    await user.click(screen.getByRole("button", { name: "数据库" }));
    for (const heading of [
      "表与查询结果",
      "AI SQL 二次确认",
      "Redis 自动执行",
      "SQL 编辑器",
      "SQL 格式化",
    ]) {
      expect(await screen.findByText(heading)).toBeInTheDocument();
    }
    expect(screen.getByRole("switch", { name: "显示表注释" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "显示字段类型" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "查询前确认" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("switch", { name: "新增前确认" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "Redis 只读命令" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: "高亮当前行" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("switch", { name: "自动补全" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await user.click(screen.getByRole("switch", { name: "查询前确认" }));
    await user.click(screen.getByRole("switch", { name: "高亮当前行" }));
    await user.selectOptions(screen.getByLabelText("编辑器字号"), "15");
    await user.selectOptions(screen.getByLabelText("关键字大小写"), "lower");
    await user.selectOptions(screen.getByLabelText("缩进宽度"), "4");
    expect(screen.getByText("格式化预览")).toBeInTheDocument();
    expect(screen.getByText(/select\s+id,\s+name\s+from\s+users\s+where\s+active = 1/)).toBeInTheDocument();
    const savedPrefs = window.localStorage.getItem("oxihelm.dbPrefs") || "";
    expect(savedPrefs).toContain('"aiSqlConfirmSelect":true');
    expect(savedPrefs).toContain('"highlightCurrentLine":true');
    expect(savedPrefs).toContain('"fontSize":15');
    expect(savedPrefs).toContain('"formatKeywordCase":"lower"');
    expect(savedPrefs).toContain('"indentSpaces":4');

    // 4. 设置 -> 更新管理：验证零遥测不自动检查、Markdown 说明、应用内下载校验与启动安装
    const installerUrl =
      "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0/OxiHelm_0.2.0_x64-setup.exe";
    const checksumsUrl =
      "https://github.com/lyf0se/OxiHelm/releases/download/v0.2.0/SHA256SUMS.txt";
    const savedPath = "C:\\Users\\test\\AppData\\Local\\OxiHelm\\updates\\OxiHelm_0.2.0_x64-setup.exe";
    mocks.checkAppUpdate.mockResolvedValueOnce({
      currentVersion: __APP_VERSION__,
      latestVersion: "0.2.0",
      hasUpdate: true,
      releaseName: "OxiHelm v0.2.0",
      releaseNotes: [
        '<div align="center">',
        "",
        "# OxiHelm（锈舵）v0.2.0",
        "",
        "**应用内无感升级 · SHA-256 自动校验**",
        "",
        "</div>",
        "",
        "---",
        "",
        "### 核心更新亮点",
        "",
        "- 支持**应用内更新**与 SHA-256 校验",
        "",
        "---",
        "",
        "### 平台支持与下载说明",
        "",
        "| 平台 | 推荐文件 |",
        "| :--- | :--- |",
        "| Windows x64 | `OxiHelm_0.2.0_x64-setup.exe` |",
      ].join("\r\n"),
      publishedAt: "2026-12-21T10:00:00Z",
      downloadUrl: "https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.0",
      installerUrl,
      installerName: "OxiHelm_0.2.0_x64-setup.exe",
      checksumsUrl,
      message: `发现新版本 v0.2.0（当前版本 v${__APP_VERSION__}）`,
    });
    mocks.downloadAppUpdate.mockImplementationOnce(async (_input, onProgress) => {
      onProgress?.({
        phase: "verifying",
        downloadedBytes: 5_403_103,
        totalBytes: 5_403_103,
        speedBytesPerSec: 0,
        percent: 100,
        message: "正在校验 SHA-256 完整性...",
        savedPath: null,
        sha256Verified: false,
      });
      return {
        savedPath,
        fileName: "OxiHelm_0.2.0_x64-setup.exe",
        sizeBytes: 5_403_103,
        sha256: "a".repeat(64),
        sha256Verified: true,
        message: "下载完成并通过 SHA-256 完整性校验，可立即安装并重启。",
      };
    });
    await user.click(screen.getByRole("button", { name: "更新管理" }));
    expect(await screen.findByText(`当前版本：v${__APP_VERSION__}`)).toBeInTheDocument();
    expect(mocks.checkAppUpdate).toHaveBeenCalledTimes(0);
    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(mocks.checkAppUpdate).toHaveBeenCalledTimes(1);
    const mainArea = screen.getByRole("main");
    expect(await within(mainArea).findByText("发现新版本 v0.2.0")).toBeInTheDocument();
    expect(within(mainArea).getByText(`v${__APP_VERSION__} → v0.2.0`)).toBeInTheDocument();
    expect(within(mainArea).getByText("应用内无感升级 · SHA-256 自动校验")).toBeInTheDocument();
    expect(within(mainArea).getByText("应用内更新")).toBeInTheDocument();
    expect(within(mainArea).queryByText(/<div align="center">/)).not.toBeInTheDocument();
    expect(within(mainArea).queryByText("OxiHelm v0.2.0")).not.toBeInTheDocument();
    expect(within(mainArea).queryByText("平台支持与下载说明")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即下载更新" }));
    expect(mocks.downloadAppUpdate).toHaveBeenCalledWith(
      {
        installerUrl,
        fileName: "OxiHelm_0.2.0_x64-setup.exe",
        checksumsUrl,
      },
      expect.any(Function),
    );
    expect(await screen.findByText("SHA-256 校验通过")).toBeInTheDocument();
    expect(screen.getByText("OxiHelm_0.2.0_x64-setup.exe")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即安装并重启" }));
    expect(mocks.installAppUpdate).toHaveBeenCalledWith(savedPath);
    await user.click(screen.getByRole("button", { name: "查看 Release 说明" }));
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.0",
    );

    // 5. 工具箱：展开分类后验证时间戳转换与正则测试
    await clickTopNav(user, "工具箱");
    const toolsAside = screen.getByLabelText("工具箱目录");
    await user.click(within(toolsAside).getByRole("button", { name: "转换器" }));
    await user.click(within(toolsAside).getByRole("button", { name: "时间戳转换" }));
    expect(await screen.findByText("当前 Unix 秒（点击复制）")).toBeInTheDocument();
    await user.click(within(toolsAside).getByRole("button", { name: "开发" }));
    await user.click(within(toolsAside).getByRole("button", { name: "正则测试" }));
    expect(await screen.findByText("匹配 2 处")).toBeInTheDocument();
    expect(screen.getByText("admin@oxihelm.local")).toBeInTheDocument();
    expect(screen.getByText("support@example.org")).toBeInTheDocument();
  });

  it("16. 开发工作台：连接/库节点双击开关、系统库懒加载与表查看器筛选分页闭环", async () => {
    state.connections = [
      {
        id: "mysql-1",
        name: "MySQL本地",
        kind: "mysql",
        env: "dev",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        database: "itcast",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    mocks.dbSchemaTree.mockResolvedValueOnce({
      databases: [
        {
          name: "itcast",
          tables: [{ name: "ai_message", tableType: "TABLE", rowEstimate: 2, comment: null }],
        },
        {
          name: "mysql",
          tables: [],
        },
      ],
    });
    mocks.dbListDatabaseTables.mockResolvedValueOnce([
      { name: "user", tableType: "TABLE", rowEstimate: 5, comment: null },
    ]);
    mocks.dbTableStructure.mockResolvedValueOnce({
      database: "itcast",
      table: "ai_message",
      columns: [
        {
          name: "id",
          dataType: "int",
          nullable: false,
          isPrimaryKey: true,
          defaultValue: null,
          extra: "auto_increment",
          comment: null,
        },
        {
          name: "content",
          dataType: "varchar(500)",
          nullable: true,
          isPrimaryKey: false,
          defaultValue: null,
          extra: null,
          comment: null,
        },
      ],
      ddl: "CREATE TABLE `ai_message` (`id` int PRIMARY KEY, `content` varchar(500));",
    });
    mocks.dbExecuteQuery.mockResolvedValue({
      columns: ["id", "content"],
      rows: [
        [1, "hello_1"],
        [2, "hello_2"],
      ],
      affectedRows: 0,
      elapsedMs: 6,
      truncated: false,
      message: "查询成功，返回 2 行",
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "开发");
    const aside = screen.getByRole("complementary");
    const connTitle = await within(aside).findByText("MySQL本地");
    expect(within(aside).getByText(/已连接 0/)).toBeInTheDocument();

    // 双击连接行打开连接，自动展开默认库与表分组
    await user.dblClick(connTitle);
    expect(await within(aside).findByText(/已连接 1/)).toBeInTheDocument();
    expect(await within(aside).findByText("表 1")).toBeInTheDocument();
    expect(await within(aside).findByRole("button", { name: "ai_message" })).toBeInTheDocument();

    // 双击已展开的库节点将其折叠，再次双击重新展开
    const itcastNode = within(aside).getByText("itcast");
    await user.dblClick(itcastNode);
    expect(within(aside).queryByRole("button", { name: "ai_message" })).not.toBeInTheDocument();
    await user.dblClick(itcastNode);
    expect(await within(aside).findByRole("button", { name: "ai_message" })).toBeInTheDocument();

    // 双击未预加载的系统库 mysql -> 触发懒加载并展示 user 表
    const mysqlDbNode = within(aside).getByText("mysql");
    await user.dblClick(mysqlDbNode);
    await waitFor(() => expect(mocks.dbListDatabaseTables).toHaveBeenCalledWith("mysql-1", "mysql"));
    expect(await within(aside).findByRole("button", { name: "user" })).toBeInTheDocument();

    // 点击具体表 ai_message 打开独立表查看器标签页并测试筛选条件
    await user.click(within(aside).getByRole("button", { name: "ai_message" }));
    expect(await screen.findByText("hello_1")).toBeInTheDocument();
    expect(await screen.findByText("2 字段")).toBeInTheDocument();
    expect(screen.getByLabelText("每页条数")).toBeInTheDocument();

    mocks.dbExecuteQuery.mockClear();
    await user.type(screen.getByPlaceholderText("条件，例如 id > 0"), "id > 0");
    await user.type(screen.getByPlaceholderText("id DESC"), "id DESC");
    await user.click(screen.getByRole("button", { name: "筛选" }));
    await waitFor(() =>
      expect(mocks.dbExecuteQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "mysql-1",
          database: "itcast",
          sql: "SELECT * FROM `itcast`.`ai_message` WHERE id > 0 ORDER BY id DESC LIMIT 100;",
        }),
      ),
    );

    // 切换表结构与 DDL 视图
    await user.click(screen.getByRole("button", { name: "表结构" }));
    expect(await screen.findByText("auto_increment")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "DDL" }));
    expect(
      await screen.findByText("CREATE TABLE `ai_message` (`id` int PRIMARY KEY, `content` varchar(500));"),
    ).toBeInTheDocument();

    // 回归验证：关闭前序查询标签后再新建，序号必须递增且不重复（查询 2 -> 关 查询 1 -> 新建 查询 3）
    await user.click(screen.getByTitle("新建查询标签"));
    expect(await screen.findByText("查询 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭标签 查询 1" }));
    await user.click(screen.getByTitle("新建查询标签"));
    expect(await screen.findByText("查询 3")).toBeInTheDocument();
    expect(screen.getAllByText("查询 2")).toHaveLength(1);

    // 双击已打开的连接行关闭连接，库表树收起
    await user.dblClick(within(aside).getByText("MySQL本地"));
    expect(await within(aside).findByText(/已连接 0/)).toBeInTheDocument();
    expect(within(aside).queryByText("itcast")).not.toBeInTheDocument();
  });

  it("17. 日常办公工具箱：微信多开、临时 2FA、离线二维码、地址生成器与网络检测", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    expect(await screen.findByText("日常办公")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清除端口" })).toBeInTheDocument();

    // 1) 微信多开：自动检测路径、多开 3 个与关闭全部均直接执行（不弹出复核窗）
    await user.click(screen.getByRole("button", { name: "微信多开" }));
    expect(await screen.findByText("当前运行: 2 实例")).toBeInTheDocument();
    expect(screen.getByDisplayValue("D:\\Apps\\Weixin\\Weixin.exe")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "3 个微信" }));
    await user.click(screen.getByRole("button", { name: "启动 3 个微信实例" }));
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.toolboxWechatLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          exePath: "D:\\Apps\\Weixin\\Weixin.exe",
          count: 3,
          closeExistingFirst: true,
          confirmed: true,
        }),
      ),
    );
    await user.click(screen.getByRole("button", { name: "关闭全部微信" }));
    expect(screen.queryByText("AI 执行前本地安全复核")).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.toolboxWechatCloseAll).toHaveBeenCalledWith(true));

    // 2) 临时 2FA 即时生成器
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    await user.click(await screen.findByRole("button", { name: "填入演示密钥" }));
    await user.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("654 321")).toBeInTheDocument();
    expect(await screen.findByAltText("2FA 绑定二维码")).toBeInTheDocument();

    // 3) 纯离线二维码（文本 / Wi-Fi / 批量生码）
    await user.click(screen.getByRole("button", { name: "二维码" }));
    await user.type(
      await screen.findByPlaceholderText("输入要写进二维码的文字，输入后右侧实时预览"),
      "OxiHelm",
    );
    expect(await screen.findByAltText("离线二维码预览")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Wi-Fi" }));
    await user.type(screen.getByPlaceholderText("Wi-Fi 名称（SSID）"), "OxiOffice");
    expect(await screen.findByAltText("离线二维码预览")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "批量生码" }));
    expect(await screen.findByAltText("批量二维码 1")).toBeInTheDocument();

    // 4) 纯离线随机测试地址（切换国家并随机生成）
    await user.click(screen.getByRole("button", { name: "随机测试地址" }));
    expect(await screen.findByText("基本资料")).toBeInTheDocument();
    expect(screen.getByText("地址")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("选择国家或地区"), "jp");
    expect(await screen.findByText("都道府县")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "随机" }));
    expect(screen.getByText("邮编")).toBeInTheDocument();

    // 5) 网络检测（开始检测自动并行检测出口 + 多地诊断 + 网页测速）
    await user.click(screen.getByRole("button", { name: "网络检测" }));
    expect(screen.queryByRole("button", { name: "检测当前出口" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "开始检测" }));
    await waitFor(() => {
      expect(mocks.toolboxNetworkEgress).toHaveBeenCalled();
      expect(mocks.toolboxNetworkDiagnose).toHaveBeenCalled();
    });
    expect(await screen.findByText("1.2.3.4")).toBeInTheDocument();
    expect(screen.getByText("风控值 10")).toBeInTheDocument();
    expect(await screen.findByText(/目标主机与端口检测正常/)).toBeInTheDocument();
    expect(screen.getAllByText("18 ms").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("142 ms").length).toBeGreaterThanOrEqual(2);
    await user.click(screen.getByRole("button", { name: "网页测速" }));
    expect(await screen.findByText(/首字节 85 ms/)).toBeInTheDocument();
  });

  it("18. 工具箱全分类：开发、加密、转换器、Web 与图片视频核心工具闭环", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    await clickTopNav(user, "工具箱");
    const aside = screen.getByLabelText("工具箱目录");

    // 1) 开发分类
    await user.click(within(aside).getByRole("button", { name: "开发" }));
    await user.click(within(aside).getByRole("button", { name: "JSON 解析" }));
    await user.click(await screen.findByRole("button", { name: "格式化（2 空格）" }));
    expect((screen.getByLabelText("处理结果") as HTMLTextAreaElement).value).toContain('"OxiHelm"');

    await user.click(within(aside).getByRole("button", { name: "Git 备忘录" }));
    await user.type(await screen.findByPlaceholderText("搜索命令或说明..."), "rebase");
    expect(await screen.findByText("git rebase main")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Chmod 计算器" }));
    await user.click(await screen.findByRole("button", { name: "644" }));
    expect(await screen.findByText("rw-r--r--")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Cron 表达式解析器" }));
    expect(await screen.findByText("接下来 10 次触发时间")).toBeInTheDocument();
    expect(screen.getByText("#1")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Diff 差异对比" }));
    expect((await screen.findAllByText(/listen 443 ssl/)).length).toBeGreaterThanOrEqual(2);

    await user.click(within(aside).getByRole("button", { name: "URL 请求计时分析" }));
    await user.click(await screen.findByRole("button", { name: "分析耗时" }));
    await waitFor(() => expect(mocks.toolboxUrlTiming).toHaveBeenCalledWith("https://example.com"));
    expect(await screen.findByText("DNS 解析")).toBeInTheDocument();
    expect(screen.getByText("TTFB 首字节")).toBeInTheDocument();

    // 2) 加密分类：AES-GCM 加解密闭环与 RSA 密钥对生成
    await user.click(within(aside).getByRole("button", { name: "加密" }));
    await user.click(within(aside).getByRole("button", { name: "文本加解密 (AES)" }));
    await user.click(await screen.findByRole("button", { name: "加密 →" }));
    await waitFor(() => {
      expect((screen.getByLabelText("Base64 密文") as HTMLTextAreaElement).value.length).toBeGreaterThan(20);
    });
    const plainInput = screen.getByLabelText("AES 明文") as HTMLTextAreaElement;
    await user.clear(plainInput);
    await user.click(screen.getByRole("button", { name: "← 解密" }));
    await waitFor(() => expect(plainInput.value).toBe("敏感配置内容"));

    await user.click(within(aside).getByRole("button", { name: "RSA 密钥对生成" }));
    await user.click(await screen.findByRole("button", { name: "生成密钥对" }));
    await waitFor(
      () => {
        expect((screen.getByPlaceholderText("点击「生成密钥对」输出公钥...") as HTMLTextAreaElement).value).toContain(
          "BEGIN PUBLIC KEY",
        );
        expect((screen.getByPlaceholderText("点击「生成密钥对」输出私钥...") as HTMLTextAreaElement).value).toContain(
          "BEGIN PRIVATE KEY",
        );
      },
      { timeout: 10000 },
    );

    // 3) 转换器分类
    await user.click(within(aside).getByRole("button", { name: "转换器" }));
    await user.click(within(aside).getByRole("button", { name: "时间戳转换" }));
    expect(await screen.findByText("时间戳 → 日期时间")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Base64 字符串转换" }));
    await user.click(await screen.findByRole("button", { name: "编码 →" }));
    expect((screen.getByLabelText("Base64 结果文本") as HTMLTextAreaElement).value.length).toBeGreaterThan(5);

    await user.click(within(aside).getByRole("button", { name: "URL 编解码" }));
    await user.click(await screen.findByRole("button", { name: "编码 →" }));
    expect((screen.getByLabelText("URL 编码结果") as HTMLTextAreaElement).value).toContain("%3A%2F%2F");

    await user.click(within(aside).getByRole("button", { name: "HTML 转义" }));
    await user.click(await screen.findByRole("button", { name: "转义 →" }));
    expect((screen.getByLabelText("HTML 转义结果") as HTMLTextAreaElement).value).toContain("&lt;div");

    await user.click(within(aside).getByRole("button", { name: "Markdown 预览" }));
    expect(await screen.findByText("OxiHelm 工具箱")).toBeInTheDocument();
    expect(screen.getByText("粗体")).toBeInTheDocument();

    // 4) Web 分类
    await user.click(within(aside).getByRole("button", { name: "Web" }));
    await user.click(within(aside).getByRole("button", { name: "JWT 解析器" }));
    expect(await screen.findByText(/"alg": "HS256"/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "URL 解析器" }));
    expect(await screen.findByText(/Query 参数（/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "HTTP 状态码速查" }));
    await user.type(await screen.findByPlaceholderText("搜索状态码或说明..."), "404");
    expect(await screen.findByText("Not Found")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "MIME 类型速查" }));
    await user.type(await screen.findByPlaceholderText("搜索扩展名或 MIME..."), "wasm");
    expect(await screen.findByText("application/wasm")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "键盘 Keycode 信息" }));
    expect(await screen.findByText("按下键盘任意按键即可查看 Keycode 信息")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect((await screen.findAllByText("Enter")).length).toBeGreaterThanOrEqual(2);

    // 5) 图片和视频分类
    await user.click(within(aside).getByRole("button", { name: "图片和视频" }));
    await user.click(within(aside).getByRole("button", { name: "压缩图片" }));
    expect(await screen.findByText("点击选择图片，或拖到这里")).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "去背景" }));
    expect(await screen.findByText(/边缘连通抠图/)).toBeInTheDocument();

    await user.click(within(aside).getByRole("button", { name: "Wi-Fi 二维码生成" }));
    await user.type(await screen.findByPlaceholderText("例如 MyWiFi"), "OxiHelm-5G");
    expect(await screen.findByAltText("Wi-Fi 二维码预览")).toBeInTheDocument();
  }, 15000);

  it("19. 运维六标签页：网站部署、SSL 证书、网页监控与内网穿透闭环", async () => {
    state.connections = [
      {
        id: "ssh-1",
        name: "线上主机",
        kind: "ssh",
        env: "dev",
        host: "10.0.0.8",
        port: 22,
        username: "root",
        hasSecret: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    let monChannels: {
      id: string;
      name: string;
      kind: "feishu" | "webhook";
      webhookUrl: string;
      enabled: boolean;
    }[] = [];
    let monTasks: {
      id: string;
      name: string;
      url: string;
      intervalSecs: number;
      timeoutSecs: number;
      failThreshold: number;
      keyword: string | null;
      channelIds: string[];
      enabled: boolean;
      status: "unknown" | "up" | "down";
      lastStatusCode: number | null;
      lastLatencyMs: number | null;
      lastMessage: string;
      lastCheckedAt: string | null;
      consecutiveFailures: number;
      uptimePercent: number;
      history: { checkedAt: string; ok: boolean; statusCode: number | null; latencyMs: number; message: string }[];
    }[] = [];
    const monSnap = () => ({
      upCount: monTasks.filter((t) => t.status === "up").length,
      downCount: monTasks.filter((t) => t.status === "down").length,
      totalCount: monTasks.length,
      tasks: [...monTasks],
      channels: [...monChannels],
    });
    mocks.opsMonitorSnapshot.mockImplementation(async () => monSnap());
    mocks.opsMonitorSaveChannel.mockImplementation(async (input) => {
      monChannels = [{ id: "ch-1", name: input.name, kind: input.kind, webhookUrl: input.webhookUrl, enabled: true }];
      return monSnap();
    });
    mocks.opsMonitorSaveTask.mockImplementation(async (input) => {
      monTasks = [
        {
          id: "mon-1",
          name: input.name,
          url: input.url,
          intervalSecs: input.intervalSecs,
          timeoutSecs: input.timeoutSecs,
          failThreshold: input.failThreshold,
          keyword: input.keyword,
          channelIds: input.channelIds,
          enabled: input.enabled,
          status: "unknown",
          lastStatusCode: null,
          lastLatencyMs: null,
          lastMessage: "尚未检测",
          lastCheckedAt: null,
          consecutiveFailures: 0,
          uptimePercent: 100,
          history: [],
        },
      ];
      return monSnap();
    });
    mocks.opsMonitorCheckNow.mockImplementation(async () => {
      monTasks = monTasks.map((t) => ({
        ...t,
        status: "up",
        lastStatusCode: 200,
        lastLatencyMs: 42,
        lastMessage: "HTTP 200 正常",
        lastCheckedAt: "2026-12-21T23:20:00Z",
        history: [{ checkedAt: "2026-12-21T23:20:00Z", ok: true, statusCode: 200, latencyMs: 42, message: "HTTP 200" }],
      }));
      return monSnap();
    });

    let tunnels: {
      config: {
        id: string;
        name: string;
        provider: "cloudflare" | "ssh_reverse" | "cpolar";
        localPort: number;
        subdomain: string | null;
        sshTarget: string | null;
        remotePort: number | null;
        cpolarRegion: string | null;
        cpolarToken: string | null;
      };
      status: "stopped" | "starting" | "running" | "error";
      publicUrl: string | null;
      pid: number | null;
      lastError: string | null;
      logsTail: string[];
    }[] = [];
    const tunOverview = () => ({
      tunnels: [...tunnels],
      tools: { cloudflared: true, ssh: true, cpolar: false },
    });
    mocks.opsTunnelOverview.mockImplementation(async () => tunOverview());
    mocks.opsTunnelSave.mockImplementation(async (input) => {
      tunnels = [
        {
          config: {
            id: "tun-1",
            name: input.name,
            provider: input.provider,
            localPort: input.localPort,
            subdomain: input.subdomain,
            sshTarget: input.sshTarget,
            remotePort: input.remotePort,
            cpolarRegion: input.cpolarRegion,
            cpolarToken: input.cpolarToken,
          },
          status: "running",
          publicUrl: "https://demo.trycloudflare.com",
          pid: 12345,
          lastError: null,
          logsTail: ["Registered tunnel connection"],
        },
      ];
      return tunOverview();
    });
    mocks.opsTunnelStop.mockImplementation(async () => {
      tunnels = tunnels.map((t) => ({ ...t, status: "stopped", pid: null }));
      return tunOverview();
    });

    const user = userEvent.setup();
    await unlockFreshApp(user);
    await clickTopNav(user, "运维");

    // 1) 网站部署：切到非「服务器」子页时不展示左侧连接列表 -> 点击空态服务器按钮激活 -> 新建部署触发 L1 风控确认
    await user.click(await screen.findByRole("button", { name: "网站部署" }));
    expect(screen.getByText(/连接列表 ·/).closest(".hidden")).not.toBeNull();
    expect(
      await screen.findByText("选择下方或右上角 SSH 服务器，管理站点配置和项目发布"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /线上主机\s*10\.0\.0\.8/ }));
    expect(await screen.findByText("demo.example.com")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "新建部署" }));
    await user.click(await screen.findByRole("button", { name: "发布站点" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.opsDeploySite).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "ssh-1", siteName: "demo-site", confirmed: true }),
      ),
    );
    expect(
      await within(screen.getByRole("main")).findByText("站点 demo-site 发布完成"),
    ).toBeInTheDocument();

    // 2) SSL 证书：不展示左侧连接列表 + 公网域名实时检测 + 远端证书一键续期触发 L1 风控确认
    await user.click(screen.getByRole("button", { name: "SSL 证书" }));
    expect(screen.getByText(/连接列表 ·/).closest(".hidden")).not.toBeNull();
    await user.click(await screen.findByRole("button", { name: "检测证书" }));
    await waitFor(() => expect(mocks.opsInspectDomainSsl).toHaveBeenCalledWith("github.com", 443));
    expect(await screen.findByText(/Sectigo ECC/)).toBeInTheDocument();
    expect(await screen.findByText("25 天")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "一键续期" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.opsIssueOrRenewCert).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "ssh-1", renewOnly: true, confirmed: true }),
      ),
    );

    // 3) 网页监控：添加飞书通知通道 -> 添加监控任务 -> 刷新探测并校验状态与耗时
    await user.click(screen.getByRole("button", { name: "网页监控" }));
    await user.click(await screen.findByRole("button", { name: "通知设置" }));
    await user.click(await screen.findByRole("button", { name: "添加通知" }));
    await user.type(screen.getByPlaceholderText("通道名称（如 飞书运维群）"), "飞书运维群");
    await user.type(
      screen.getByPlaceholderText("https://open.feishu.cn/open-apis/bot/v2/hook/..."),
      "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
    );
    await user.click(screen.getByRole("button", { name: "保存通道" }));
    expect(await screen.findByText("飞书运维群")).toBeInTheDocument();
    await user.click(screen.getByLabelText("关闭通知弹窗"));

    await user.click(screen.getByRole("button", { name: "添加监控" }));
    await user.type(screen.getByPlaceholderText("官网"), "公司官网");
    const urlInput = screen.getByPlaceholderText("https://example.com");
    await user.clear(urlInput);
    await user.type(urlInput, "https://example.com");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("公司官网")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(mocks.opsMonitorCheckNow).toHaveBeenCalledWith(null));
    expect(await screen.findByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("正常 1")).toBeInTheDocument();

    // 4) 内网穿透：创建并启动 -> 显示公网 HTTPS 地址 -> 停止
    await user.click(screen.getByRole("button", { name: "内网穿透" }));
    await user.click(await screen.findByRole("button", { name: "新建连接" }));
    await user.type(screen.getByPlaceholderText("例如 本地网站"), "本地演示");
    await user.click(screen.getByRole("button", { name: "创建并启动" }));
    await waitFor(() =>
      expect(mocks.opsTunnelSave).toHaveBeenCalledWith(
        expect.objectContaining({ name: "本地演示", provider: "cloudflare", startImmediately: true }),
      ),
    );
    expect(await screen.findByText("https://demo.trycloudflare.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(mocks.opsTunnelStop).toHaveBeenCalledWith("tun-1"));
    expect(await screen.findByText("已停止")).toBeInTheDocument();
  }, 15000);

  it("20. 极简顶栏移除、14 种连接类型、SSH 本地私钥文件导入与弹窗防误关遮罩", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1) 冗余顶部「工作台状态栏」已移除
    expect(screen.queryByRole("region", { name: "工作台状态栏" })).not.toBeInTheDocument();

    // 2) 新建连接 Step 1：展示「最近使用」与扩充的 14 种连接类型
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(await screen.findByText("最近使用")).toBeInTheDocument();
    for (const label of ["MariaDB", "MongoDB", "SQL Server", "Oracle", "SSH 隧道", "RDP", "Telnet", "串口"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThanOrEqual(1);
    }

    // 3) 弹窗防误关验证：在弹窗内部 mousedown 后滑到遮罩层 click，弹窗必须保持打开
    const searchInput = screen.getByPlaceholderText("搜索连接类型，如 MySQL、MariaDB、MongoDB、SSH");
    const backdrop = searchInput.closest(".fixed.inset-0") as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(searchInput);
    fireEvent.click(backdrop);
    expect(screen.getByText("新建连接")).toBeInTheDocument();

    // 仅当直接在遮罩层上完成 mousedown + click 时才关闭弹窗
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(screen.queryByText("新建连接")).not.toBeInTheDocument();

    // 4) SSH 私钥凭证：隐藏无关「默认库」，支持本地文件选择与 ~/.ssh 扫描载入
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.click(screen.getByRole("button", { name: "SSH 远程终端与文件管理" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.queryByText("默认库（可选）")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "私钥 (PEM)" }));
    const fileInput = screen.getByLabelText("选择本地私钥文件") as HTMLInputElement;
    const mockKeyFile = new File(
      ["-----BEGIN OPENSSH PRIVATE KEY-----\nLOCALFILE\n-----END OPENSSH PRIVATE KEY-----"],
      "my_id_ed25519",
      { type: "text/plain" },
    );
    await user.upload(fileInput, mockKeyFile);
    const pemBox = screen.getByPlaceholderText(/BEGIN OPENSSH PRIVATE KEY/) as HTMLTextAreaElement;
    await waitFor(() => expect(pemBox.value).toContain("LOCALFILE"));
    expect(screen.getByText("已载入：my_id_ed25519")).toBeInTheDocument();

    // 再通过「从 ~/.ssh 读取」载入 mock 钥匙
    await user.click(screen.getByRole("button", { name: "从 ~/.ssh 读取" }));
    const scannedBtn = await screen.findByRole("button", { name: "id_ed25519_prod" });
    await user.click(scannedBtn);
    await waitFor(() => expect(pemBox.value).toContain("MOCK"));
    expect(screen.getByText("已载入：id_ed25519_prod")).toBeInTheDocument();

    // 5) 颜色标签联动：点击红色圆点后，顶部预览图标应立即切换为红色（#EF4444）
    await user.click(screen.getByRole("button", { name: "颜色 #EF4444" }));
    const preview = screen.getByRole("region", { name: "连接预览" });
    const previewIcon = preview.querySelector('span[aria-hidden="true"]:not(.absolute)') as HTMLElement;
    expect(previewIcon.style.color).toBe("rgb(239, 68, 68)");

    // 6) 配置页「测试连接」按钮：触发无副作用草稿探测并在弹窗内展示结果
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() =>
      expect(mocks.testConnectionDraft).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "ssh", color: "#EF4444" }),
      ),
    );
    expect(await screen.findByText(/SSH 认证成功：Linux 6\.8\.0/)).toBeInTheDocument();
  }, 15000);

  it("AI 助手支持流式输出与 Markdown 渲染（粗体、列表、思考过程折叠与建议卡片）", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 未配置 API Key 时点击「仍进入对话」
    const bypassBtn = screen.queryByRole("button", { name: "仍进入对话" });
    if (bypassBtn) await user.click(bypassBtn);

    const textarea = await screen.findByPlaceholderText(/描述你的需求/);
    await user.type(textarea, "你好{Enter}");

    const strongWorkspace = await screen.findByText("通用工作区");
    expect(strongWorkspace.tagName).toBe("STRONG");
    const dbItem = screen.getByText(/查询前 10 条/).closest("li");
    expect(dbItem?.querySelector("strong")?.textContent).toBe("数据库");
    expect(screen.queryByText(/\*\*通用工作区\*\*/)).not.toBeInTheDocument();
    expect(screen.getByText("SELECT id, name FROM users LIMIT 10;")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "思考过程" })).toBeInTheDocument();

    // 未提前在左侧选中连接时点击「执行」，应弹出明确提示并在卡片内联展示（绝不静默无响应）
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(await screen.findByText(/执行失败 · 数据库/)).toBeInTheDocument();
  }, 15000);

  it("AI 建议卡片在未手动选中连接时自动匹配兼容连接并内联显示执行结果", async () => {
    const user = userEvent.setup();
    window.localStorage.removeItem("oxihelm.dbPrefs");
    state.connections = [
      {
        id: "sqlite-1",
        name: "本地SQLite",
        kind: "sqlite",
        env: "dev",
        host: "./demo.db",
        port: 0,
        username: null,
        database: null,
        color: null,
        notes: null,
        hasSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await unlockFreshApp(user);

    // 确认未主动点击左侧连接（底部为「未选连接」态），直接提问后点击建议卡片「执行」
    const bypassBtn = screen.queryByRole("button", { name: "仍进入对话" });
    if (bypassBtn) await user.click(bypassBtn);
    expect(screen.getByText("未选连接")).toBeInTheDocument();

    const textarea = await screen.findByPlaceholderText(/描述你的需求/);
    await user.type(textarea, "查一下用户表{Enter}");
    expect(await screen.findByText("目标：本地SQLite")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(await screen.findByText(/已执行 · 本地SQLite/)).toBeInTheDocument();
  }, 15000);
});
