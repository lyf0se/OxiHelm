import { render, screen, waitFor, within } from "@testing-library/react";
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
  vaultExportBundle: vi.fn(),
  vaultImportBundle: vi.fn(),
  vaultChangePassword: vi.fn(),
  auditListLogs: vi.fn(),
  mcpClientConfig: vi.fn(),
  setWindowTheme: vi.fn(async () => {}),
}));

vi.mock("../lib/bridge", () => ({
  isTauriRuntime: () => true,
  oxiBridge: {
    getOverview: vi.fn(async () => ({
      appName: "OxiHelm（锈舵）",
      version: "0.1.0-alpha.0",
      vault: {
        initialized: state.initialized,
        unlocked: state.unlocked,
        dataDir: "C:\\Users\\demo\\AppData\\Local\\OxiHelm",
        connectionCount: state.connections.length,
      },
      modules: [
        { id: "vault", name: "零知识加密保险库", phase: "Phase 0", ready: true, description: "加密存储" },
        { id: "dev-db", name: "开发工作台", phase: "Phase 1.1", ready: true, description: "数据库与 Redis" },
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
    dbSchemaTree: vi.fn(async () => ({
      databases: [
        {
          name: "main",
          tables: [{ name: "users", tableType: "TABLE", rowEstimate: 2, comment: null }],
        },
      ],
    })),
    dbExecuteQuery: mocks.dbExecuteQuery,
    redisScanKeys: vi.fn(async () => []),
    redisKeyDetail: vi.fn(),
    redisExecuteCommand: vi.fn(),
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
    sshTestConnection: vi.fn(async () => ({
      ok: true,
      hostFingerprint: "SHA256:abc123def456",
      remoteOs: "Linux 6.8.0",
      elapsedMs: 12,
      message: "SSH 认证成功：Linux 6.8.0",
    })),
    sshOpenTerminal: vi.fn(async () => ({
      sessionId: "sess-1",
      hostFingerprint: "SHA256:abc123def456",
    })),
    sshWriteTerminal: vi.fn(async () => {}),
    sshResizeTerminal: vi.fn(async () => {}),
    sshCloseTerminal: vi.fn(async () => {}),
    subscribeSshOutput: vi.fn(async () => () => {}),
    sshExecCommand: mocks.sshExecCommand,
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
      const entry = {
        id: "totp-1",
        issuer: input.issuer,
        account: input.account,
        code: "123456",
        period: input.period,
        remainingSecs: 25,
        digits: input.digits,
      };
      state.totpCodes = [entry];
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
    vaultExportBundle: mocks.vaultExportBundle,
    vaultImportBundle: mocks.vaultImportBundle,
    vaultChangePassword: mocks.vaultChangePassword,
    auditListLogs: mocks.auditListLogs,
    mcpClientConfig: mocks.mcpClientConfig,
    setWindowTheme: mocks.setWindowTheme,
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
  },
}));

import App from "../App";

async function unlockFreshApp(user: ReturnType<typeof userEvent.setup>) {
  render(<App />);
  const pwdInput = await screen.findByPlaceholderText("请设置一个高强度主密码");
  const confirmInput = screen.getByPlaceholderText("再次输入主密码");
  await user.type(pwdInput, "OxiTest#2026");
  await user.type(confirmInput, "OxiTest#2026");
  await user.click(screen.getByRole("button", { name: "创建并解锁保险库" }));
  await screen.findByText("欢迎来到 OxiHelm（锈舵）工作台");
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
    mocks.runtimeListServices.mockResolvedValue([]);
    mocks.runtimeServiceTemplates.mockResolvedValue([]);
    mocks.runtimeDetectEnvironments.mockResolvedValue([]);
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
    expect(await screen.findByText("欢迎来到 OxiHelm（锈舵）工作台")).toBeInTheDocument();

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
    expect(await screen.findByText("欢迎来到 OxiHelm（锈舵）工作台")).toBeInTheDocument();
  });

  it("用例2：连接管理、SSH 私钥模式、PROD 红线横幅、7 大导航与 Ctrl+K 面板", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 新建 PROD MySQL 连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    const modal = await screen.findByText("新建连接（本地加密保存）");
    expect(modal).toBeInTheDocument();
    await user.selectOptions(screen.getByDisplayValue("开发环境 (DEV)"), "prod");
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "线上订单库");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));

    // 校验 PROD 徽标与红线横幅
    expect(await screen.findByText("PROD GUARD ON")).toBeInTheDocument();

    // 新建 SSH 私钥模式连接
    await user.click(screen.getByRole("button", { name: "新建" }));
    await user.selectOptions(screen.getByDisplayValue("MySQL / MariaDB"), "ssh");
    await user.click(screen.getByRole("button", { name: "私钥 (PEM)" }));
    expect(screen.getByPlaceholderText(/BEGIN OPENSSH PRIVATE KEY/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), "生产节点SSH");
    await user.click(screen.getByRole("button", { name: "加密保存连接" }));
    expect((await screen.findAllByText("生产节点SSH")).length).toBeGreaterThanOrEqual(1);

    // 依次切换 7 大模块确认零白屏报错
    for (const label of ["开发", "运维", "测试", "服务", "工具箱", "设置", "首页"]) {
      await user.click(screen.getByRole("button", { name: label }));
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

    await user.click(screen.getByRole("button", { name: "开发" }));
    await user.click(await screen.findByText("本地SQLite"));
    await user.click(screen.getByRole("button", { name: "测试连接" }));

    // 校验版本徽标与对象树表名出现
    expect(await screen.findByText(/v3\.46\.0/)).toBeInTheDocument();
    const tableBtn = await screen.findByRole("button", { name: "users" });
    await user.click(tableBtn);

    // 校验返回行与 NULL 灰标
    expect(await screen.findByText("mars")).toBeInTheDocument();
    expect(screen.getByText("NULL")).toBeInTheDocument();

    // 输入无 WHERE DELETE，触发 L2 红色弹窗并校验口令锁
    const sqlBox = screen.getByPlaceholderText(/输入 SQL 语句/);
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
      );
    });
  });

  it("用例4：TestWorkbench cURL 导入、PROD POST 拦截与加密保存", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);
    await user.click(screen.getByRole("button", { name: "测试" }));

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

    // 运维页：测试连接 -> 展示指标与 SFTP 文件 -> 删除触发 L2 风控确认
    await user.click(screen.getByRole("button", { name: "运维" }));
    await user.click(await screen.findByText("线上主机"));
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText(/prod-node-1/)).toBeInTheDocument();
    expect(await screen.findByText("nginx.conf")).toBeInTheDocument();

    await user.click(screen.getByTitle("删除（触发风控确认）"));
    const delBtn = await screen.findByRole("button", { name: "确认解锁并执行高危操作" });
    await user.type(screen.getByPlaceholderText("请输入 线上主机"), "线上主机");
    await user.click(delBtn);
    await waitFor(() => expect(mocks.sftpDelete).toHaveBeenCalledTimes(1));

    // 设置页：切到 Ollama 本地离线 -> 保存 -> 测试连接
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(await screen.findByRole("button", { name: "Ollama（本地离线）" }));
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByText("配置已加密保存至本地零知识保险库")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "测试已保存配置" }));
    expect((await screen.findAllByText(/模型 qwen2\.5:7b 可用/)).length).toBeGreaterThanOrEqual(1);

    // 切到开发页选中 SQLite，测试右侧 AI 助手对话 -> 一键执行建议 SQL -> 出现「发给 AI 分析」
    await user.click(screen.getByRole("button", { name: "开发" }));
    await user.click(await screen.findByText("本地SQLite"));
    const aiPanel = screen.getByText("AI 安全助手（BYOK）").closest("aside")!;
    const chatBox = within(aiPanel).getByPlaceholderText(/描述你的需求/);
    await user.type(chatBox, "帮我查用户表");
    await user.click(within(aiPanel).getByRole("button", { name: "发送" }));

    const runActionBtn = await within(aiPanel).findByRole("button", { name: "执行" });
    await user.click(runActionBtn);
    await user.click(await screen.findByRole("button", { name: "放行执行" }));
    expect(await within(aiPanel).findByRole("button", { name: "发给 AI 分析" })).toBeInTheDocument();
  });

  it("6. 本地离线工具箱：端口强杀 L2 风控弹窗、2FA URI 解析与哈希/密码生成", async () => {
    state.totpCodes = [];
    mocks.toolboxKillProcess.mockResolvedValue({ pid: 4567, message: "已发送强制终止信号给进程 PID 4567" });

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await user.click(screen.getByRole("button", { name: "工具箱" }));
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

    // 2FA 验证器：解析 URI 并保存后显示动态口令
    await user.click(screen.getByRole("button", { name: "2FA 验证器" }));
    await user.type(
      screen.getByPlaceholderText(/otpauth:\/\/totp/),
      "otpauth://totp/GitHub:dev@oxihelm.local?secret=JBSWY3DPEHPK3PXP",
    );
    await user.click(screen.getByRole("button", { name: "解析 URI" }));
    await user.click(screen.getByRole("button", { name: "加密保存账号" }));
    expect(await screen.findByText("123 456")).toBeInTheDocument();

    // JWT · 哈希 · 密钥：验证哈希计算与安全密码生成
    await user.click(screen.getByRole("button", { name: "JWT · 哈希 · 密钥" }));
    await user.type(screen.getByPlaceholderText("输入任意 UTF-8 文本..."), "hello");
    await user.click(screen.getByRole("button", { name: "计算摘要" }));
    expect(
      await screen.findByText("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "生成密码" }));
    expect(await screen.findByText("Oxi#Pass!2026AbCd")).toBeInTheDocument();
  });

  it("7. 运维 Docker 本地引擎：容器列表、日志查看、L1 停止确认与 L2 镜像删除口令解锁", async () => {
    mocks.dockerContainerAction.mockResolvedValue("容器 31e448029d05 已停止");
    mocks.dockerRemoveImage.mockResolvedValue("镜像 1234567890ab 已删除");

    const user = userEvent.setup();
    await unlockFreshApp(user);

    await user.click(screen.getByRole("button", { name: "运维" }));
    await user.click(await screen.findByRole("button", { name: "Docker 本地引擎" }));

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

    // 进入测试实验室 -> 一键加入压测
    await user.click(screen.getByRole("button", { name: "测试" }));
    await user.click(await screen.findByRole("button", { name: "加入压测" }));
    expect(await screen.findByDisplayValue("https://httpbin.org/get")).toBeInTheDocument();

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

    await user.click(screen.getByRole("button", { name: "测试" }));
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
    expect(await screen.findByDisplayValue("https://api.demo.local/v1/orders")).toBeInTheDocument();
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
    await user.click(screen.getByRole("button", { name: "开发" }));
    await user.click(await screen.findByText("分析库PG"));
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
    await user.click(screen.getByRole("button", { name: "测试" }));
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

  it("11. 本地软件服务管理：托管服务 L1 启动/日志/L2 删除、模板自动建连与本机环境巡检", async () => {
    const mockSvc = {
      config: {
        id: "svc-1",
        name: "本地演示服务",
        category: "Web 服务",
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
    mocks.runtimeServiceTemplates.mockResolvedValue([
      {
        id: "postgres-18",
        name: "PostgreSQL 18 (Docker)",
        category: "数据库",
        description: "本地隔离 PostgreSQL 18 实例",
        defaultPort: 5432,
        deployMode: "docker",
        dockerCommand: "docker run -d --name oxi-postgres -p 5432:5432 postgres:18",
        defaultCommand: null,
        defaultArgs: [],
        connectKind: "postgres",
        defaultUsername: "postgres",
        defaultDatabase: "postgres",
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
    mocks.runtimeDetectEnvironments.mockResolvedValue([
      {
        id: "rustc",
        name: "Rust (rustc)",
        category: "语言工具链",
        installed: true,
        version: "rustc 1.100.1",
        executablePath: "C:\\Users\\demo\\.cargo\\bin\\rustc.exe",
      },
    ]);

    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 进入服务管理 -> L1 启动服务 -> 查看日志 -> L2 口令解锁删除
    await user.click(screen.getByRole("button", { name: "服务" }));
    expect(await screen.findByText("本地演示服务")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "启动" }));
    await user.click(await screen.findByRole("button", { name: "确认执行变更" }));
    await waitFor(() =>
      expect(mocks.runtimeServiceAction).toHaveBeenCalledWith(
        expect.objectContaining({ serviceId: "svc-1", action: "start", confirmed: true }),
      ),
    );

    await user.click(screen.getByRole("button", { name: /日志 \(1\)/ }));
    expect(await screen.findByText(/Serving HTTP on 127\.0\.0\.1 port 8000/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "删除" }));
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

    // 2. 本机环境巡检
    await user.click(screen.getByRole("button", { name: "本机环境巡检" }));
    expect(await screen.findByText("Rust (rustc)")).toBeInTheDocument();
    expect(await screen.findByText("rustc 1.100.1")).toBeInTheDocument();

    // 3. 快捷服务模板 -> 一键注册 PostgreSQL 到开发工作台
    await user.click(screen.getByRole("button", { name: "快捷服务模板" }));
    await user.click(await screen.findByRole("button", { name: "一键注册到开发工作台" }));
    await user.click(await screen.findByRole("button", { name: "加密注册并打开" }));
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

    await user.click(screen.getByRole("button", { name: "设置" }));

    // 1. 验证内置 MCP Server 配置块与工具标签渲染
    expect(
      await screen.findByText("内置本地 MCP Server（对接 Claude / Cursor / Antigravity）"),
    ).toBeInTheDocument();
    expect(await screen.findByText("oxihelm_overview")).toBeInTheDocument();
    expect(screen.getByText("oxihelm_db_query")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制 MCP 配置" })).toBeInTheDocument();

    // 2. 导出 E2EE .oxhvault 加密备份（短口令拦截 -> 合法口令导出）
    const exportInput = screen.getByPlaceholderText("设置独立备份加密口令（至少 8 位）");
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
    await user.click(screen.getByRole("button", { name: "设置" }));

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

  it("14. 多主题配色系统：默认清爽浅色、顶栏与设置页切换深浅主题并同步系统标题栏", async () => {
    const user = userEvent.setup();
    await unlockFreshApp(user);

    // 1. 默认应启用清爽浅色
    expect(document.documentElement.dataset.theme).toBe("clean-light");
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(mocks.setWindowTheme).toHaveBeenCalledWith("light");

    // 2. 通过顶栏菜单切换到「极夜科技蓝」
    await user.click(screen.getByRole("button", { name: "切换界面主题" }));
    await user.click(await screen.findByRole("button", { name: "极夜科技蓝" }));
    expect(document.documentElement.dataset.theme).toBe("midnight-blue");
    expect(document.documentElement.dataset.colorMode).toBe("dark");
    expect(window.localStorage.getItem("oxihelm.theme")).toBe("midnight-blue");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("dark");

    // 3. 在设置页色卡中切换到「暖白护眼」
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(await screen.findByRole("button", { name: /暖白护眼/ }));
    expect(document.documentElement.dataset.theme).toBe("warm-paper");
    expect(document.documentElement.dataset.colorMode).toBe("light");
    expect(window.localStorage.getItem("oxihelm.theme")).toBe("warm-paper");
    expect(mocks.setWindowTheme).toHaveBeenLastCalledWith("light");
  });
});
