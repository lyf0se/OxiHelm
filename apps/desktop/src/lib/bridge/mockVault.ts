import type {
  ConnectionSummary,
  RiskAssessInput,
  RiskAssessment,
  VaultStatus,
} from "../../types/oxihelm";

// ---------------------------------------------------------------------------
// 纯浏览器开发预览降级实现（仅在脱离 Tauri 容器单独运行 `vite` 时启用）
// ---------------------------------------------------------------------------
export const mockVaultState = {
  initialized: false,
  unlocked: false,
  password: "",
  connections: [] as ConnectionSummary[],
};

export function getMockVaultStatus(): VaultStatus {
  return {
    initialized: mockVaultState.initialized,
    unlocked: mockVaultState.unlocked,
    dataDir: "[浏览器预览模式 - 仅内存模拟，真实加密落盘请使用 pnpm tauri:dev]",
    connectionCount: mockVaultState.connections.length,
  };
}

export function mockAssessRisk(input: RiskAssessInput): RiskAssessment {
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
