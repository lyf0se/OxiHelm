#!/usr/bin/env node
/**
 * OxiHelm 可执行自证与左移守护脚本（纯 Node ESM，零外部依赖，Windows 兼容）。
 *
 * 支持模式：
 *   --doctor                 检查本地工具链（node/pnpm/cargo/rustc）与关键约定文件
 *   --mode guard（默认）     秒级硬护栏：Rust↔TS IPC 双向一致性、600 行上帝文件止血门禁、代码卫生红线
 *   --mode fast              guard + 前端 lint / typecheck / vitest
 *   --mode full              fast + Rust fmt / clippy / test + 前端 build
 *   --json                   输出结构化 JSON 摘要（便于 CI 与 AI Agent 消费）
 *   --help                   显示完整帮助
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkDriverCapabilitiesSync } from "./gen-driver-capabilities.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/** 非测试源码单文件行数门禁阈值（超过则需拆分为独立模块）。 */
const MAX_SOURCE_LINES = 600;

/**
 * 历史大文件「只缩不增」基线表（基于 2026-12 仓库实测行数锁定，允许 0 行膨胀）。
 * 规则：
 * - 基线内文件允许维持或缩减行数，严禁超过此处锁定上限；
 * - 未列入基线的任何非测试源码文件严禁超过 MAX_SOURCE_LINES（600 行）；
 * - 拆分瘦身完成后，可随 PR 下调或移除对应基线条目，锁定重构成果。
 */
const GOD_FILE_BASELINE = Object.freeze({
  "apps/desktop/src/modules/DevWorkbench.tsx": 3415,
  "crates/oxihelm-runtime/src/software.rs": 3352,
  "crates/oxihelm-core/src/lib.rs": 2002,
  "crates/oxihelm-vault/src/lib.rs": 3062,
  "apps/desktop/src/modules/ServicesWorkbench.tsx": 2576,
  "apps/desktop/src/components/AiCopilotDrawer.tsx": 2085,
  "crates/oxihelm-db/src/diagnostics.rs": 1082,
  "apps/desktop/src/modules/SettingsWorkbench.tsx": 1972,
  "crates/oxihelm-cli/src/main.rs": 1410,
  "apps/src-tauri/src/updater.rs": 1804,
  "apps/desktop/src/types/oxihelm.ts": 1739,
  "apps/desktop/src/modules/OpsWorkbench.tsx": 1756,
  "crates/oxihelm-db/src/data_import.rs": 932,
  "apps/desktop/src/components/ConnectionModal.tsx": 1434,
  "crates/oxihelm-db/src/postgres.rs": 873,
  "apps/desktop/src/modules/toolbox/DevToolsPanels.tsx": 1328,
  "apps/desktop/src/modules/TestWorkbench.tsx": 1262,
  "crates/oxihelm-ai/src/lib.rs": 913,
  "crates/oxihelm-db/src/java_ser.rs": 1139,
  "crates/oxihelm-ops/src/docker.rs": 1107,
  "crates/oxihelm-ai/src/client.rs": 1037,
  "apps/desktop/src/modules/toolbox/TotpPanel.tsx": 1036,
  "crates/oxihelm-test/src/mitm.rs": 1015,
  "crates/oxihelm-db/src/clickhouse.rs": 970,
  "crates/oxihelm-db/src/sqlserver.rs": 942,
  "apps/desktop/src/modules/DockerPanel.tsx": 980,
  "crates/oxihelm-db/src/mysql.rs": 974,
  "apps/desktop/src/modules/dev/TableDataGrid.tsx": 721,
  "apps/desktop/src/modules/dev/DataImportModal.tsx": 951,
  "apps/desktop/src/modules/LoadTestPanel.tsx": 920,
  "apps/desktop/src/modules/dev/MongoPanel.tsx": 913,
  "crates/oxihelm-test/src/load_test.rs": 908,
  "apps/desktop/src/modules/MitmCapturePanel.tsx": 860,
  "crates/oxihelm-db/src/sql_io.rs": 613,
  "crates/oxihelm-toolbox/src/network.rs": 824,
  "crates/oxihelm-db/src/redis_driver.rs": 763,
  "apps/desktop/src/modules/toolbox/ConverterToolsPanels.tsx": 807,
  "crates/oxihelm-test/src/test_cases.rs": 799,
  "apps/desktop/src/modules/ToolboxWorkbench.tsx": 798,
  "apps/desktop/src/modules/dev/TableDesignerModal.tsx": 757,
  "crates/oxihelm-ops/src/tunnel.rs": 766,
  "apps/desktop/src/lib/toolboxUtils.ts": 758,
  "crates/oxihelm-types/src/db.rs": 616,
  "crates/oxihelm-db/src/mongodb_driver.rs": 735,
  "apps/desktop/src/modules/dev/ExplainPlanPanel.tsx": 712,
  "apps/desktop/src/modules/dev/SchemaDiffModal.tsx": 630,
  "apps/desktop/src/modules/dev/ErDiagramModal.tsx": 579,
  "apps/desktop/src/modules/devSqlMutation.ts": 652,
  "apps/desktop/src/components/TableRowEditorModal.tsx": 646,
  "apps/desktop/src/modules/dev/SessionMonitorDrawer.tsx": 615,
  "apps/desktop/src/modules/TestSuitePanel.tsx": 642,
  "apps/desktop/src/modules/ops/WebMonitorPanel.tsx": 639,
  "apps/desktop/src/components/MarkdownRenderer.tsx": 620,
  "apps/desktop/src/modules/ops/IntranetTunnelPanel.tsx": 601,
});

/** 源码扫描根目录（严格限定业务工作区，不扫脚本与第三方依赖）。 */
const SOURCE_ROOTS = ["apps/desktop/src", "apps/src-tauri/src", "crates"];

/** 遍历时跳过的构建、依赖与生成目录。 */
const IGNORED_DIRS = new Set([
  "node_modules",
  "target",
  "dist",
  ".git",
  "coverage",
  "gen",
  "build",
]);

/** 测试文件与生成文件判定。 */
function isTestOrGeneratedFile(relPath) {
  return (
    /(?:^|\/)(?:tests|__tests__|__mocks__|fixtures|generated|gen)\//.test(relPath) ||
    /\.(?:test|spec)\.(?:[cm]?[jt]sx?|rs)$/.test(relPath) ||
    /\.d\.ts$/.test(relPath) ||
    /\.generated\./.test(relPath)
  );
}

/** 转为跨平台 POSIX 相对路径。 */
function toPosixRel(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

/** 递归收集目录下所有文件。 */
function walkFiles(relRoot, out = []) {
  const absRoot = path.join(REPO_ROOT, relRoot);
  if (!fs.existsSync(absRoot)) return out;
  const entries = fs.readdirSync(absRoot, { withFileTypes: true });
  for (const ent of entries) {
    if (IGNORED_DIRS.has(ent.name)) continue;
    const absPath = path.join(absRoot, ent.name);
    if (ent.isDirectory()) {
      walkFiles(path.join(relRoot, ent.name), out);
    } else if (ent.isFile()) {
      out.push({ absPath, relPath: toPosixRel(absPath) });
    }
  }
  return out;
}

/** 统计文件行数（兼容 LF / CRLF）。 */
function countLines(text) {
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

/**
 * 轻量 JS/TS 词法清洗器：
 * - 剥离单行注释 `//...` 与块注释 `/*...*\/`，可选同时抹除字符串字面量内容；
 * - 严格保留所有 `\n`，确保字符偏移换算出的行号 100% 精确。
 */
function stripJsComments(source, { blankStrings = false } = {}) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // 单行注释
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    // 块注释
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    // 单引号 / 双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          out += blankStrings ? " " : c;
          i += 1;
          if (i < n) {
            out += source[i] === "\n" ? "\n" : blankStrings ? " " : source[i];
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out += quote;
          i += 1;
          break;
        }
        out += c === "\n" ? "\n" : blankStrings ? " " : c;
        i += 1;
      }
      continue;
    }

    // 模板字符串（遇到 ${...} 仅在 blankStrings 模式下保底保留换行）
    if (ch === "`") {
      out += "`";
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          out += blankStrings ? " " : c;
          i += 1;
          if (i < n) {
            out += source[i] === "\n" ? "\n" : blankStrings ? " " : source[i];
            i += 1;
          }
          continue;
        }
        if (c === "`") {
          out += "`";
          i += 1;
          break;
        }
        out += c === "\n" ? "\n" : blankStrings ? " " : c;
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/** 根据字符偏移计算 1-based 行号。 */
function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * 跨平台执行外部工具，兼容 Windows `.cmd` 包装器与 Node 24 spawn 约束。
 */
function runExternalCommand(bin, args, options = {}) {
  const start = Date.now();
  const cwd = options.cwd ?? REPO_ROOT;
  const isWin = process.platform === "win32";
  const useCmdWrapper = isWin && ["pnpm", "npm", "npx"].includes(bin.toLowerCase());

  const command = useCmdWrapper ? "cmd.exe" : bin;
  const finalArgs = useCmdWrapper ? ["/d", "/s", "/c", bin, ...args] : args;

  const res = spawnSync(command, finalArgs, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });

  const durationMs = Date.now() - start;
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  const exitCode = res.error ? -1 : (res.status ?? 1);

  return {
    ok: !res.error && exitCode === 0,
    exitCode,
    durationMs,
    stdout,
    stderr,
    errorMessage: res.error ? res.error.message : null,
  };
}

/** 去除终端 ANSI 颜色控制序列，保证 JSON 摘要干净可读。 */
function stripAnsi(text) {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
}

/** 裁剪命令行输出用于失败诊断摘要。 */
function excerptOutput(stdout, stderr, maxLines = 25) {
  const merged = stripAnsi([stderr.trim(), stdout.trim()].filter(Boolean).join("\n"));
  if (!merged) return "";
  const lines = merged.split(/\r?\n/);
  if (lines.length <= maxLines) return merged;
  return [
    `...（已省略前 ${lines.length - maxLines} 行，完整细节请单独运行对应命令）...`,
    ...lines.slice(-maxLines),
  ].join("\n");
}

/**
 * 解析 `apps/src-tauri/src/lib.rs` 中的 `tauri::generate_handler![...]` 命令列表。
 * 使用方括号配对避免内部 `#[cfg(...)]` 属性提前截断宏体。
 */
function parseRegisteredTauriCommands(libRelPath = "apps/src-tauri/src/lib.rs") {
  const absPath = path.join(REPO_ROOT, libRelPath);
  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      error: `未找到 Tauri 入口文件：${libRelPath}`,
      commands: new Map(),
      duplicates: [],
    };
  }

  const raw = fs.readFileSync(absPath, "utf8");
  const marker = /tauri::generate_handler!\s*\[/g;
  const match = marker.exec(raw);
  if (!match) {
    return {
      ok: false,
      error: `未在 ${libRelPath} 中解析到 tauri::generate_handler![...]`,
      commands: new Map(),
      duplicates: [],
    };
  }

  const openBracketIdx = match.index + match[0].length - 1;
  let depth = 0;
  let closeBracketIdx = -1;
  for (let i = openBracketIdx; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        closeBracketIdx = i;
        break;
      }
    }
  }

  if (closeBracketIdx === -1) {
    return {
      ok: false,
      error: `${libRelPath} 中 tauri::generate_handler![ 方括号未闭合`,
      commands: new Map(),
      duplicates: [],
    };
  }

  const bodyStart = openBracketIdx + 1;
  const body = raw.slice(bodyStart, closeBracketIdx);
  const commands = new Map();
  const duplicates = [];

  // 逐段按逗号切分并剥离注释与 #[cfg(...)] 属性
  let cursor = 0;
  while (cursor <= body.length) {
    const commaIdx = body.indexOf(",", cursor);
    const endIdx = commaIdx === -1 ? body.length : commaIdx;
    const rawSegment = body.slice(cursor, endIdx);
    const cleaned = rawSegment
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/[^\n]*/g, " ")
      .replace(/#\[[^\]]*\]/g, " ")
      .trim();

    if (cleaned) {
      const tokenMatch = cleaned.match(/[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*/);
      if (tokenMatch) {
        const fullPath = tokenMatch[0];
        const parts = fullPath.split("::");
        const cmdName = parts[parts.length - 1];
        const relOffset = rawSegment.indexOf(fullPath);
        const absOffset = bodyStart + cursor + Math.max(0, relOffset);
        const line = lineNumberAt(raw, absOffset);

        if (commands.has(cmdName)) {
          duplicates.push({
            command: cmdName,
            file: libRelPath,
            line,
            firstLine: commands.get(cmdName).line,
          });
        } else {
          commands.set(cmdName, { fullPath, file: libRelPath, line });
        }
      }
    }

    if (commaIdx === -1) break;
    cursor = commaIdx + 1;
  }

  return { ok: true, commands, duplicates };
}

/**
 * 扫描 `apps/src-tauri/src/` 中所有 `#[tauri::command]` 函数定义，辅助发现“写了命令却忘注册”。
 */
function scanTauriCommandDefinitions() {
  const defs = [];
  const rsFiles = walkFiles("apps/src-tauri/src").filter(
    ({ relPath }) => relPath.endsWith(".rs") && !isTestOrGeneratedFile(relPath),
  );

  for (const { absPath, relPath } of rsFiles) {
    const raw = fs.readFileSync(absPath, "utf8");
    // 截断文件内 #[cfg(test)] 模块，避免扫描测试桩
    const testModIdx = raw.search(/#\[cfg\(test\)\]/);
    const activeCode = testModIdx === -1 ? raw : raw.slice(0, testModIdx);
    const re =
      /#\[tauri::command[^\]]*\](?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/|#\[[^\]]*\]))*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = re.exec(activeCode)) !== null) {
      defs.push({
        command: m[1],
        file: relPath,
        line: lineNumberAt(raw, m.index),
      });
    }
  }
  return defs;
}

/**
 * 扫描前端 `apps/desktop/src/` 中全部真实 `invoke(...)` 调用（排除测试文件、注释、import 与属性访问）。
 */
function scanFrontendInvokes() {
  const callsByCommand = new Map();
  const dynamicCalls = [];
  const tsFiles = walkFiles("apps/desktop/src").filter(
    ({ relPath }) => /\.(?:ts|tsx)$/.test(relPath) && !isTestOrGeneratedFile(relPath),
  );

  for (const { absPath, relPath } of tsFiles) {
    const raw = fs.readFileSync(absPath, "utf8");
    const cleaned = stripJsComments(raw, { blankStrings: false });
    const re = /\binvoke\b/g;
    let match;

    while ((match = re.exec(cleaned)) !== null) {
      const idx = match.index;
      const before = cleaned.slice(Math.max(0, idx - 40), idx);
      // 排除 import { invoke }、属性调用 foo.invoke(、类型/函数定义
      if (
        /import\s*(?:type\s*)?\{[^}]*$/.test(before) ||
        /(?:function|const|let|var|type|interface)\s+$/.test(before) ||
        /\.\s*$/.test(before)
      ) {
        continue;
      }

      let pos = idx + "invoke".length;
      while (pos < cleaned.length && /\s/.test(cleaned[pos])) pos += 1;

      // 跳过可能存在的嵌套泛型参数 invoke<Record<string, Foo[]>>(...)
      if (cleaned[pos] === "<") {
        let depth = 0;
        while (pos < cleaned.length) {
          if (cleaned[pos] === "<") depth += 1;
          else if (cleaned[pos] === ">") {
            depth -= 1;
            if (depth === 0) {
              pos += 1;
              break;
            }
          }
          pos += 1;
        }
        while (pos < cleaned.length && /\s/.test(cleaned[pos])) pos += 1;
      }

      if (cleaned[pos] !== "(") continue;
      pos += 1;
      while (pos < cleaned.length && /\s/.test(cleaned[pos])) pos += 1;

      const line = lineNumberAt(raw, idx);
      const quote = cleaned[pos];
      if (quote === '"' || quote === "'" || quote === "`") {
        const end = cleaned.indexOf(quote, pos + 1);
        if (end === -1) continue;
        const cmd = cleaned.slice(pos + 1, end);
        if (quote === "`" && cmd.includes("${")) {
          dynamicCalls.push({ file: relPath, line, snippet: cmd });
        } else if (cmd.trim()) {
          if (!callsByCommand.has(cmd)) callsByCommand.set(cmd, []);
          callsByCommand.get(cmd).push({ file: relPath, line });
        }
      } else {
        const snippet = cleaned.slice(pos, pos + 40).replace(/\s+/g, " ").trim();
        dynamicCalls.push({ file: relPath, line, snippet });
      }
    }
  }

  return { callsByCommand, dynamicCalls };
}

/** 护栏 ①：Rust ↔ TS Tauri IPC 双向一致性校验。 */
function checkIpcParity() {
  const start = Date.now();
  const parsed = parseRegisteredTauriCommands();
  if (!parsed.ok) {
    return {
      id: "ipc-parity",
      name: "Rust↔TS Tauri IPC 双向一致性",
      status: "fail",
      durationMs: Date.now() - start,
      summary: parsed.error,
      issues: [
        {
          severity: "fail",
          file: "apps/src-tauri/src/lib.rs",
          line: 1,
          message: parsed.error,
          action: "请检查 apps/src-tauri/src/lib.rs 中 tauri::generate_handler![...] 的语法结构。",
        },
      ],
    };
  }

  const { commands: backendCmds, duplicates } = parsed;
  const cmdDefs = scanTauriCommandDefinitions();
  const { callsByCommand: frontendCalls, dynamicCalls } = scanFrontendInvokes();

  const issues = [];

  // 1) 重复注册检测（FAIL）
  for (const dup of duplicates) {
    issues.push({
      severity: "fail",
      file: dup.file,
      line: dup.line,
      command: dup.command,
      message: `后端命令 \`${dup.command}\` 在 generate_handler! 中重复注册（首次出现于第 ${dup.firstLine} 行）`,
      action: `删除 ${dup.file}:${dup.line} 处的重复注册项。`,
    });
  }

  // 2) 前端调用了后端未注册命令（FAIL）
  for (const [cmd, sites] of frontendCalls.entries()) {
    if (!backendCmds.has(cmd)) {
      for (const site of sites) {
        issues.push({
          severity: "fail",
          file: site.file,
          line: site.line,
          command: cmd,
          message: `前端调用了未在后端注册的 Tauri 命令 \`${cmd}\``,
          action: `在 apps/src-tauri/src/commands/ 补齐 \`#[tauri::command] fn ${cmd}\` 并注册至 apps/src-tauri/src/lib.rs，或修正 ${site.file}:${site.line} 的命令名。`,
        });
      }
    }
  }

  // 3) 动态 invoke 无法静态校验（WARN）
  for (const dyn of dynamicCalls) {
    issues.push({
      severity: "warn",
      file: dyn.file,
      line: dyn.line,
      message: `检测到非字面量动态 invoke(${dyn.snippet})，无法静态校验 IPC 契约`,
      action: `将 ${dyn.file}:${dyn.line} 改为显式字符串字面量调用，或按命令分派至具名 bridge 函数。`,
    });
  }

  // 4) 定义了 #[tauri::command] 但漏注册（WARN）
  for (const def of cmdDefs) {
    if (!backendCmds.has(def.command)) {
      issues.push({
        severity: "warn",
        file: def.file,
        line: def.line,
        command: def.command,
        message: `后端定义了 \`#[tauri::command] fn ${def.command}\`，但未注册到 generate_handler![]`,
        action: `若需对外暴露请注册到 apps/src-tauri/src/lib.rs；若已废弃请移除该函数。`,
      });
    }
  }

  // 5) 后端已注册但前端未调用（WARN/INFO，不误杀保留或事件驱动命令）
  const unusedBackend = [];
  for (const [cmd, info] of backendCmds.entries()) {
    if (!frontendCalls.has(cmd)) {
      unusedBackend.push({ command: cmd, file: info.file, line: info.line });
      issues.push({
        severity: "warn",
        file: info.file,
        line: info.line,
        command: cmd,
        message: `后端已注册命令 \`${cmd}\`，但前端源码中未检测到直接 invoke 调用`,
        action: `请确认 \`${cmd}\` 是否为保留/遗留接口；若不再需要请清理对应 command 与注册项。`,
      });
    }
  }

  const failCount = issues.filter((i) => i.severity === "fail").length;
  const warnCount = issues.filter((i) => i.severity === "warn").length;
  const status = failCount > 0 ? "fail" : warnCount > 0 ? "warn" : "pass";

  return {
    id: "ipc-parity",
    name: "Rust↔TS Tauri IPC 双向一致性",
    status,
    durationMs: Date.now() - start,
    metrics: {
      backendRegistered: backendCmds.size,
      backendCommandDefs: cmdDefs.length,
      frontendInvokedDistinct: frontendCalls.size,
      missingOnBackend: issues.filter((i) => i.severity === "fail" && i.command).length,
      unusedOnFrontend: unusedBackend.length,
      dynamicInvokes: dynamicCalls.length,
    },
    summary: `后端注册 ${backendCmds.size} 个，前端调用 ${frontendCalls.size} 个，缺失 ${failCount} 项，告警 ${warnCount} 项`,
    issues,
  };
}

/** 护栏 ②：上帝文件（>600 行）只缩不增止血门禁。 */
function checkGodFileRatchet() {
  const start = Date.now();
  const issues = [];
  const shrunkFiles = [];
  let scannedCount = 0;
  let overLimitCount = 0;

  const allFiles = SOURCE_ROOTS.flatMap((root) => walkFiles(root)).filter(
    ({ relPath }) =>
      /\.(?:rs|ts|tsx|js|mjs|css)$/.test(relPath) && !isTestOrGeneratedFile(relPath),
  );

  const existingSet = new Set();

  for (const { absPath, relPath } of allFiles) {
    scannedCount += 1;
    existingSet.add(relPath);
    const lines = countLines(fs.readFileSync(absPath, "utf8"));
    const baseline = Object.prototype.hasOwnProperty.call(GOD_FILE_BASELINE, relPath)
      ? GOD_FILE_BASELINE[relPath]
      : null;

    if (lines > MAX_SOURCE_LINES) overLimitCount += 1;

    if (baseline !== null) {
      if (lines > baseline) {
        issues.push({
          severity: "fail",
          file: relPath,
          line: 1,
          lines,
          limit: baseline,
          delta: lines - baseline,
          message: `基线内大文件继续膨胀：当前 ${lines} 行 > 锁定上限 ${baseline} 行（+${lines - baseline} 行）`,
          action: `禁止继续向 ${relPath} 追加代码；请按 Feature 拆出子组件、Hook 或领域子模块，使行数 <= ${baseline}。`,
        });
      } else if (lines < baseline) {
        shrunkFiles.push({
          file: relPath,
          lines,
          baseline,
          saved: baseline - lines,
        });
      }
    } else if (lines > MAX_SOURCE_LINES) {
      issues.push({
        severity: "fail",
        file: relPath,
        line: 1,
        lines,
        limit: MAX_SOURCE_LINES,
        delta: lines - MAX_SOURCE_LINES,
        message: `新增/越界超大源码文件：当前 ${lines} 行 > 门禁阈值 ${MAX_SOURCE_LINES} 行（+${lines - MAX_SOURCE_LINES} 行）`,
        action: `请将 ${relPath} 按 Feature 拆分为多个职责单一的模块（每文件 <= ${MAX_SOURCE_LINES} 行）。`,
      });
    }
  }

  // 检测已删除或已降到 <=600 行的历史基线条目，仅作正向信息提示
  const removableBaselines = Object.keys(GOD_FILE_BASELINE).filter(
    (relPath) =>
      !existingSet.has(relPath) ||
      shrunkFiles.some((s) => s.file === relPath && s.lines <= MAX_SOURCE_LINES),
  );

  const failCount = issues.filter((i) => i.severity === "fail").length;
  return {
    id: "god-file-ratchet",
    name: `上帝文件止血门禁（阈值 ${MAX_SOURCE_LINES} 行，只缩不增）`,
    status: failCount > 0 ? "fail" : "pass",
    durationMs: Date.now() - start,
    metrics: {
      scannedFiles: scannedCount,
      threshold: MAX_SOURCE_LINES,
      baselineFiles: Object.keys(GOD_FILE_BASELINE).length,
      currentOverThreshold: overLimitCount,
      violations: failCount,
      shrunkFilesCount: shrunkFiles.length,
      removableBaselinesCount: removableBaselines.length,
    },
    summary: `扫描 ${scannedCount} 个源码文件，违规 ${failCount} 项，基线跟踪 ${Object.keys(GOD_FILE_BASELINE).length} 个大文件${shrunkFiles.length > 0 ? `（${shrunkFiles.length} 个已瘦身，可下调基线）` : ""}`,
    issues,
    shrunkFiles,
  };
}

/** 护栏 ③：代码卫生红线扫描。 */
function checkCodeHygiene() {
  const start = Date.now();
  const issues = [];
  let scannedCount = 0;

  const allFiles = SOURCE_ROOTS.flatMap((root) => walkFiles(root)).filter(
    ({ relPath }) => /\.(?:rs|ts|tsx|css)$/.test(relPath) && !isTestOrGeneratedFile(relPath),
  );

  const rules = [
    {
      id: "no-transition-all",
      ext: /\.(?:ts|tsx|css)$/,
      mode: "raw",
      regex: /\btransition-all\b|\btransition\s*:\s*all\b/g,
      message: "检测到禁止的 `transition-all` / `transition: all`",
      action:
        "遵循 Graphite & Signal v2 动效规范，改为显式过渡属性（如 `transition-colors` / `transition-opacity` / `transition-transform`）。",
    },
    {
      id: "no-as-any",
      ext: /\.(?:ts|tsx)$/,
      mode: "codeOnly",
      regex: /\bas\s+any\b/g,
      message: "检测到类型逃生舱 `as any`",
      action: "使用具体类型、`unknown` 配合类型守卫或泛型约束替代 `as any`。",
    },
    {
      id: "no-lint-suppress",
      ext: /\.(?:ts|tsx)$/,
      mode: "raw",
      regex: /@ts-ignore\b|@ts-expect-error\b|biome-ignore\b/g,
      message: "检测到类型或 Lint 抑制注释（`@ts-ignore` / `@ts-expect-error` / `biome-ignore`）",
      action: "请直接修复类型或 Lint 根因，禁止用抑制注释绕过检查。",
    },
    {
      id: "no-patch-markers",
      ext: /\.(?:rs|ts|tsx|css)$/,
      mode: "raw",
      regex: /\b(?:TODO|FIXME|HACK|WORKAROUND)\b/g,
      message: "检测到补丁式债务标记（`TODO` / `FIXME` / `HACK` / `WORKAROUND`）",
      action: "请立即完成根因修复、左移为自动化约束，或移出源码至正式 Issue 跟踪。",
    },
    {
      id: "no-raw-modal-backdrop",
      ext: /\.tsx$/,
      mode: "raw",
      regex: /<div\b(?=[^>]*className="fixed inset-0)(?=[^>]*\bonClick=)[^>]*>/g,
      message: '检测到裸写的全屏遮罩（`<div className="fixed inset-0 ..." onClick=...>`）',
      action:
        "统一复用 `ModalBackdrop`（仅当 mousedown 与 click 均落在遮罩本身时才关闭），避免拖选弹窗文本滑出边界误关弹窗。",
    },
  ];

  for (const { absPath, relPath } of allFiles) {
    scannedCount += 1;
    const raw = fs.readFileSync(absPath, "utf8");
    const rawLines = raw.split(/\r?\n/);
    let codeOnly = null;

    for (const rule of rules) {
      if (!rule.ext.test(relPath)) continue;
      const targetText =
        rule.mode === "codeOnly"
          ? (codeOnly ??= stripJsComments(raw, { blankStrings: true }))
          : raw;

      rule.regex.lastIndex = 0;
      let m;
      while ((m = rule.regex.exec(targetText)) !== null) {
        const line = lineNumberAt(raw, m.index);
        issues.push({
          severity: "fail",
          rule: rule.id,
          file: relPath,
          line,
          match: m[0],
          excerpt: (rawLines[line - 1] ?? "").trim().slice(0, 120),
          message: `${rule.message}（命中：\`${m[0]}\`）`,
          action: rule.action,
        });
      }
    }
  }

  return {
    id: "code-hygiene",
    name: "代码卫生红线（transition-all / as any / 抑制注释 / 补丁标记）",
    status: issues.length > 0 ? "fail" : "pass",
    durationMs: Date.now() - start,
    metrics: {
      scannedFiles: scannedCount,
      violations: issues.length,
    },
    summary: `扫描 ${scannedCount} 个源码文件，命中卫生红线 ${issues.length} 项`,
    issues,
  };
}

/**
 * 护栏 ⑥：方言标识符转义单一实现守卫。
 * 禁止在 `crates/oxihelm-db/src` 的 `dialect.rs` 之外新增 `quote_ident` / `quote_table` / `quote_*_ident`
 * 重复实现（历史 8 处方言转义散落已收敛到 `dialect.rs`）。
 */
function checkDialectSingleSource() {
  const start = Date.now();
  const issues = [];
  const root = "crates/oxihelm-db/src";
  const files = walkFiles(root).filter(
    ({ relPath }) => relPath.endsWith(".rs") && !isTestOrGeneratedFile(relPath),
  );
  // 覆盖历史命名（如 quote_ch_ident_local / quote_pg_ident / quote_table）与任意 *ident* 变体
  const duplicateFn = /\bfn\s+(?:quote|escape|requote)_[a-z0-9_]*(?:ident|table)[a-z0-9_]*\s*\(/gi;
  // 内联拼接式转义（.replace('`', "``") / .replace(']', "]]") / .replace('"', "\"\"")）同样禁止
  const inlineEscape = /\.replace\(\s*'(?:"|`|\])'\s*,\s*"(?:\\"|``|\]\]|"")/;
  let scannedCount = 0;
  for (const { absPath, relPath } of files) {
    if (relPath.endsWith("/dialect.rs")) continue;
    scannedCount += 1;
    const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const match of lines[i].matchAll(duplicateFn)) {
        issues.push({
          severity: "fail",
          file: relPath,
          line: i + 1,
          match: match[0],
          message: `检测到重复方言标识符转义实现：\`${match[0].trim()}（应统一调用 crates/oxihelm-db/src/dialect.rs）\``,
          action: "删除本地 quote_* 实现，改为 `crate::dialect::quote_ident` / `quote_table` / `quote_ident_like`。",
        });
      }
      const inlineMatch = lines[i].match(inlineEscape);
      if (inlineMatch) {
        issues.push({
          severity: "fail",
          file: relPath,
          line: i + 1,
          match: inlineMatch[0],
          message: `检测到内联拼接式标识符转义：\`${inlineMatch[0]}（应统一调用 crates/oxihelm-db/src/dialect.rs）\``,
          action: "改为调用 `crate::dialect::quote_ident` / `quote_ident_like`，禁止在业务模块内联拼接引号。",
        });
      }
    }
  }
  return {
    id: "dialect-single-source",
    name: "方言标识符转义单一实现（crates/oxihelm-db/src/dialect.rs）",
    status: issues.length > 0 ? "fail" : "pass",
    durationMs: Date.now() - start,
    metrics: { scannedFiles: scannedCount, violations: issues.length },
    summary:
      issues.length > 0
        ? `检测到 dialect.rs 之外的重复标识符转义实现 ${issues.length} 处`
        : "oxihelm-db 全部方言标识符转义均来自 dialect.rs 单一实现",
    issues,
  };
}

/**
 * 护栏 ④：纯 Rust 编译链 TLS 依赖锁守卫。
 * Cargo.lock 中一旦解析出 aws-lc-rs / aws-lc-sys / cmake（如 mongodb 3.11 `rustls-tls` 或
 * oracle-rs 默认 tokio-rustls 特性被重新引入），Windows 开箱直编即会触发 CMake/NASM 原生构建。
 */
const FORBIDDEN_TLS_LOCK_PACKAGES = Object.freeze(["aws-lc-rs", "aws-lc-sys", "cmake"]);

function checkTlsDependencyGuard() {
  const start = Date.now();
  const issues = [];
  const lockPath = path.join(REPO_ROOT, "Cargo.lock");
  let packageCount = 0;
  if (!fs.existsSync(lockPath)) {
    issues.push({
      severity: "fail",
      file: "Cargo.lock",
      line: 0,
      message: "缺少 Cargo.lock，无法校验 TLS 依赖锁",
      action: "请提交由 `cargo generate-lockfile` 生成的 Cargo.lock。",
    });
  } else {
    const lines = fs.readFileSync(lockPath, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/^name = "(.+)"$/);
      if (!m) continue;
      packageCount += 1;
      if (FORBIDDEN_TLS_LOCK_PACKAGES.includes(m[1])) {
        issues.push({
          severity: "fail",
          file: "Cargo.lock",
          line: i + 1,
          package: m[1],
          message: `Cargo.lock 出现禁用原生 TLS 构建依赖 \`${m[1]}\`（违反纯 Rust 编译链红线）`,
          action:
            "请保持 mongodb 锁定 3.2.x（Cargo.toml `=3.2.5`）与 vendor/oracle-rs 的 tokio-rustls ring 补丁，仅启用 rustls ring 后端。",
        });
      }
    }
  }
  return {
    id: "tls-dependency-guard",
    name: "纯 Rust 编译链 TLS 依赖锁守卫（禁 aws-lc-rs / aws-lc-sys / cmake）",
    status: issues.length > 0 ? "fail" : "pass",
    durationMs: Date.now() - start,
    metrics: {
      packagesScanned: packageCount,
      forbidden: FORBIDDEN_TLS_LOCK_PACKAGES,
      violations: issues.length,
    },
    summary:
      issues.length > 0
        ? `Cargo.lock 命中禁用 TLS 构建依赖 ${issues.length} 项`
        : `Cargo.lock 共 ${packageCount} 个包，零 aws-lc-rs / aws-lc-sys / cmake`,
    issues,
  };
}

/**
 * 护栏 ⑤：驱动能力清单单一真相守卫。
 * 校验前端 `driverCapabilities.generated.ts` 与 `crates/oxihelm-types/src/driver-capabilities.json` 完全同步，
 * 并检查 Rust/TS 两侧清单文件均存在，杜绝桌面/CLI/MCP 能力定义分叉。
 */
function checkDriverCapabilityManifest() {
  const start = Date.now();
  const issues = [];
  const manifestPath = path.join(REPO_ROOT, "crates/oxihelm-types/src/driver-capabilities.json");
  const generatedPath = path.join(REPO_ROOT, "apps/desktop/src/lib/driverCapabilities.generated.ts");
  try {
    const drift = checkDriverCapabilitiesSync(REPO_ROOT);
    if (drift) {
      issues.push({
        severity: "fail",
        file: "apps/desktop/src/lib/driverCapabilities.generated.ts",
        line: 1,
        message: `驱动能力清单生成文件不同步：${drift}`,
        action: "运行 `node scripts/gen-driver-capabilities.mjs` 重新生成前端能力表后再提交。",
      });
    }
  } catch (err) {
    issues.push({
      severity: "fail",
      file: "crates/oxihelm-types/src/driver-capabilities.json",
      line: 1,
      message: `读取/校验驱动能力清单失败：${err instanceof Error ? err.message : String(err)}`,
      action: "修复 JSON 清单格式并保证所有引擎的布尔能力字段完整。",
    });
  }
  return {
    id: "driver-capability-manifest",
    name: "驱动能力清单单一真相（Rust JSON ↔ 前端生成 TS 同步）",
    status: issues.length > 0 ? "fail" : "pass",
    durationMs: Date.now() - start,
    metrics: {
      manifestExists: fs.existsSync(manifestPath),
      generatedExists: fs.existsSync(generatedPath),
      violations: issues.length,
    },
    summary:
      issues.length > 0
        ? "驱动能力清单存在漂移或格式错误"
        : "驱动能力清单 JSON 与前端生成 TS 完全同步",
    issues,
  };
}

/** 包装外部命令为标准校验项。 */
function runCommandCheck({ id, name, bin, args, action }) {
  const res = runExternalCommand(bin, args);
  const issues = [];
  if (!res.ok) {
    const excerpt = res.errorMessage
      ? `执行失败：${res.errorMessage}`
      : excerptOutput(res.stdout, res.stderr, 25);
    issues.push({
      severity: "fail",
      file: REPO_ROOT.replace(/\\/g, "/"),
      line: 0,
      command: `${bin} ${args.join(" ")}`,
      exitCode: res.exitCode,
      message: `${name}未通过（退出码 ${res.exitCode}）`,
      excerpt,
      action: action ?? `请单独运行 \`${bin} ${args.join(" ")}\` 查看并修复全部报错。`,
    });
  }
  return {
    id,
    name,
    command: `${bin} ${args.join(" ")}`,
    status: res.ok ? "pass" : "fail",
    durationMs: res.durationMs,
    exitCode: res.exitCode,
    summary: res.ok
      ? `通过（${(res.durationMs / 1000).toFixed(2)}s）`
      : `失败（退出码 ${res.exitCode}，耗时 ${(res.durationMs / 1000).toFixed(2)}s）`,
    issues,
  };
}

/** `--doctor`：工具链版本与工作区关键文件体检。 */
function runDoctor() {
  const start = Date.now();
  const tools = [
    { name: "node", bin: "node", args: ["-v"] },
    { name: "pnpm", bin: "pnpm", args: ["-v"] },
    { name: "cargo", bin: "cargo", args: ["--version"] },
    { name: "rustc", bin: "rustc", args: ["--version"] },
  ];

  const toolResults = tools.map((t) => {
    const res = runExternalCommand(t.bin, t.args);
    const version = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] || "";
    return {
      tool: t.name,
      ok: res.ok,
      version: res.ok ? version : null,
      error: res.ok ? null : res.errorMessage || version || `exit ${res.exitCode}`,
    };
  });

  const requiredPaths = [
    "package.json",
    "Cargo.toml",
    "AGENTS.md",
    "CLAUDE.md",
    "scripts/verify.mjs",
    "apps/src-tauri/src/lib.rs",
    "apps/desktop/package.json",
    "apps/desktop/src/lib/bridge",
    ".agents/skills/design-principles/SKILL.md",
    ".agents/skills/project-goals/SKILL.md",
    ".agents/skills/empirical-research/SKILL.md",
  ];

  const pathResults = requiredPaths.map((relPath) => ({
    path: relPath,
    exists: fs.existsSync(path.join(REPO_ROOT, relPath)),
  }));

  const issues = [];
  for (const t of toolResults) {
    if (!t.ok) {
      issues.push({
        severity: "fail",
        file: t.tool,
        line: 0,
        message: `工具 \`${t.tool}\` 不可用：${t.error}`,
        action: `请安装并确认 \`${t.tool}\` 已加入 PATH。`,
      });
    }
  }
  for (const p of pathResults) {
    if (!p.exists) {
      issues.push({
        severity: "fail",
        file: p.path,
        line: 0,
        message: `缺少关键工作区文件或目录：${p.path}`,
        action: `请检查仓库完整性并补齐 ${p.path}。`,
      });
    }
  }

  const ok = issues.length === 0;
  return {
    ok,
    mode: "doctor",
    repoRoot: REPO_ROOT.replace(/\\/g, "/"),
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - start,
    tools: toolResults,
    files: pathResults,
    checks: [
      {
        id: "doctor",
        name: "工具链与工作区关键文件体检",
        status: ok ? "pass" : "fail",
        durationMs: Date.now() - start,
        summary: `工具可用 ${toolResults.filter((t) => t.ok).length}/${toolResults.length}，关键路径齐全 ${pathResults.filter((p) => p.exists).length}/${pathResults.length}`,
        issues,
      },
    ],
  };
}

/** 按模式串联执行校验项。 */
function runVerify(mode) {
  const start = Date.now();
  const checks = [];

  // 1. guard 阶段（秒级左移硬护栏）
  checks.push(checkIpcParity());
  checks.push(checkGodFileRatchet());
  checks.push(checkCodeHygiene());
  checks.push(checkTlsDependencyGuard());
  checks.push(checkDriverCapabilityManifest());
  checks.push(checkDialectSingleSource());

  // 2. fast 阶段（前端 lint + typecheck + vitest）
  if (mode === "fast" || mode === "full") {
    checks.push(
      runCommandCheck({
        id: "desktop-lint",
        name: "前端 Biome Lint",
        bin: "pnpm",
        args: ["--filter", "@oxihelm/desktop", "lint"],
        action: "运行 `pnpm --filter @oxihelm/desktop lint` 查看并修复前端 Lint 报错。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "desktop-typecheck",
        name: "前端 TypeScript 类型检查",
        bin: "pnpm",
        args: ["--filter", "@oxihelm/desktop", "typecheck"],
        action: "运行 `pnpm --filter @oxihelm/desktop typecheck` 修复类型错误。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "desktop-test",
        name: "前端 Vitest 单元测试",
        bin: "pnpm",
        args: ["--filter", "@oxihelm/desktop", "test"],
        action: "运行 `pnpm --filter @oxihelm/desktop test` 定位并修复失败用例。",
      }),
    );
  }

  // 3. full 阶段（Rust fmt/clippy/test + 前端 build）
  if (mode === "full") {
    checks.push(
      runCommandCheck({
        id: "rust-fmt",
        name: "Rust 代码格式检查 (cargo fmt)",
        bin: "cargo",
        args: ["fmt", "--all", "--", "--check"],
        action: "运行 `cargo fmt --all` 格式化 Rust 代码后重试。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "rust-clippy",
        name: "Rust Clippy 静态检查 (-D warnings)",
        bin: "cargo",
        args: ["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"],
        action: "修复全部 Clippy 告警后再提交。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "rust-test",
        name: "Rust Workspace 单元测试",
        bin: "cargo",
        args: ["test", "--workspace", "--exclude", "oxihelm-desktop"],
        action: "运行 `cargo test --workspace --exclude oxihelm-desktop` 定位失败测试。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "vendor-tiberius-tests",
        name: "vendor/tiberius 补丁回归测试",
        bin: "cargo",
        args: ["test", "--manifest-path", "vendor/tiberius/Cargo.toml", "--lib", "--all-features", "--offline", "--locked"],
        action:
          "运行 `cargo test --manifest-path vendor/tiberius/Cargo.toml --lib --all-features --offline --locked` 定位 SQL Server TDS 补丁回归失败。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "vendor-tiberius-doctests",
        name: "vendor/tiberius 文档示例编译检查",
        bin: "cargo",
        args: ["test", "--manifest-path", "vendor/tiberius/Cargo.toml", "--doc", "--all-features", "--offline", "--locked"],
        action:
          "运行 `cargo test --manifest-path vendor/tiberius/Cargo.toml --doc --all-features --offline --locked` 修复文档示例编译失败。",
      }),
    );
    checks.push(
      runCommandCheck({
        id: "desktop-build",
        name: "前端生产构建 (pnpm build)",
        bin: "pnpm",
        args: ["build"],
        action: "运行 `pnpm build` 检查前端打包错误。",
      }),
    );
  }

  const failedChecks = checks.filter((c) => c.status === "fail").length;
  const warnedChecks = checks.filter((c) => c.status === "warn").length;

  return {
    ok: failedChecks === 0,
    mode,
    repoRoot: REPO_ROOT.replace(/\\/g, "/"),
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - start,
    totals: {
      checks: checks.length,
      passed: checks.filter((c) => c.status === "pass").length,
      warned: warnedChecks,
      failed: failedChecks,
    },
    checks,
  };
}

/** 渲染可读中文终端报告。 */
function printHumanReport(report) {
  const tagMap = {
    pass: "[PASS]",
    warn: "[WARN]",
    fail: "[FAIL]",
  };

  console.log(`\n=== OxiHelm 自证验证报告（mode=${report.mode}） ===`);

  if (report.mode === "doctor") {
    console.log("\n工具链状态：");
    for (const t of report.tools) {
      console.log(`  ${t.ok ? "[OK]  " : "[MISS]"} ${t.tool.padEnd(7)} ${t.version ?? t.error}`);
    }
    console.log("\n关键约定与源码路径：");
    for (const f of report.files) {
      console.log(`  ${f.exists ? "[OK]  " : "[MISS]"} ${f.path}`);
    }
  }

  console.log("\n校验汇总：");
  for (const c of report.checks) {
    const secs = (c.durationMs / 1000).toFixed(2);
    console.log(`  ${tagMap[c.status]} ${c.name} (${secs}s) — ${c.summary}`);
    for (const issue of c.issues) {
      const loc = issue.line > 0 ? `${issue.file}:${issue.line}` : issue.file;
      console.log(`         • [${issue.severity.toUpperCase()}] ${loc}: ${issue.message}`);
      if (issue.excerpt) {
        for (const line of issue.excerpt.split(/\r?\n/)) {
          console.log(`           | ${line}`);
        }
      }
      if (issue.action) {
        console.log(`           → 修复动作：${issue.action}`);
      }
    }
  }

  console.log(
    `\n总体结果：${report.ok ? "通过 (PASS)" : "未通过 (FAIL)"} | 总耗时 ${(report.durationMs / 1000).toFixed(2)}s\n`,
  );
}

/** 打印 CLI 帮助文档。 */
function printHelp() {
  console.log(`OxiHelm 可执行自证与左移守护脚本

用法：
  node scripts/verify.mjs [选项]

选项：
  --mode <guard|fast|full>  指定验证级别（默认：guard）
                            guard : 秒级硬护栏（IPC 双向一致 / 600 行上帝文件门禁 / 代码卫生红线）
                            fast  : guard + 前端 lint / typecheck / vitest
                            full  : fast + Rust fmt / clippy / test + 前端 build
  --doctor                  检查 node / pnpm / cargo / rustc 工具链与关键约定文件
  --json                    以结构化 JSON 格式输出，适合 CI 与 AI Agent 解析
  -h, --help                显示本帮助信息

快捷 npm 脚本：
  pnpm verify:guard         运行 guard 模式
  pnpm verify:fast          运行 fast 模式
  pnpm verify:full          运行 full 模式

退出码：
  0  全部必选检查通过（允许存在不阻断的 WARN）
  1  存在至少一项 FAIL 门禁失败
  2  命令行参数错误
`);
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const opts = {
    help: false,
    doctor: false,
    json: false,
    mode: "guard",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--doctor") {
      opts.doctor = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next || !["guard", "fast", "full"].includes(next)) {
        return {
          error: `无效的 --mode 参数：${next ?? "(缺失)"}，允许值为 guard | fast | full`,
        };
      }
      opts.mode = next;
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (!["guard", "fast", "full"].includes(val)) {
        return { error: `无效的 --mode 参数：${val}，允许值为 guard | fast | full` };
      }
      opts.mode = val;
    } else {
      return { error: `无法识别的参数：${arg}（使用 --help 查看用法）` };
    }
  }

  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`[verify.mjs] ${opts.error}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const report = opts.doctor ? runDoctor() : runVerify(opts.mode);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }

  process.exit(report.ok ? 0 : 1);
}

main();
