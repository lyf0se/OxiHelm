#!/usr/bin/env node
/**
 * 从单一真相清单 `crates/oxihelm-types/src/driver-capabilities.json`
 * 生成前端强类型能力表 `apps/desktop/src/lib/driverCapabilities.generated.ts`。
 *
 * 用法：
 *   node scripts/gen-driver-capabilities.mjs          写入生成文件
 *   node scripts/gen-driver-capabilities.mjs --check  仅校验生成文件是否与清单同步（漂移时退出码 1）
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

export const MANIFEST_REL_PATH = "crates/oxihelm-types/src/driver-capabilities.json";
export const GENERATED_REL_PATH = "apps/desktop/src/lib/driverCapabilities.generated.ts";

const CAPABILITY_FIELDS = [
  "sql",
  "schemaTree",
  "objects",
  "explain",
  "sessions",
  "killSession",
  "transactions",
  "multiResult",
  "tableDesignerAlter",
  "backup",
  "tableRestore",
  "dataImport",
  "sslMode",
  "sslCaPem",
  "sslClientCertPem",
  "sshTunnel",
];

/** 读取并校验 JSON 清单（字段完整、kind 不重复）。 */
export function loadDriverCapabilityManifest(repoRoot = REPO_ROOT) {
  const raw = fs.readFileSync(path.join(repoRoot, MANIFEST_REL_PATH), "utf8");
  const manifest = JSON.parse(raw);
  if (!manifest || !Array.isArray(manifest.engines)) {
    throw new Error(`${MANIFEST_REL_PATH} 缺少 engines 数组`);
  }
  const seen = new Set();
  for (const engine of manifest.engines) {
    if (typeof engine.kind !== "string" || !engine.kind) {
      throw new Error(`${MANIFEST_REL_PATH} 存在缺少 kind 的条目`);
    }
    if (seen.has(engine.kind)) {
      throw new Error(`${MANIFEST_REL_PATH} 中连接类型 ${engine.kind} 重复声明`);
    }
    seen.add(engine.kind);
    for (const field of CAPABILITY_FIELDS) {
      if (typeof engine[field] !== "boolean") {
        throw new Error(`${MANIFEST_REL_PATH} 的 ${engine.kind}.${field} 必须为布尔值`);
      }
    }
  }
  return manifest;
}

/** 生成 TypeScript 源码文本（纯函数，便于 guard 校验）。 */
export function renderDriverCapabilitiesTs(manifest) {
  const lines = [
    "/* 本文件由 scripts/gen-driver-capabilities.mjs 从 crates/oxihelm-types/src/driver-capabilities.json 自动生成，请勿手工修改。 */",
    'import type { ConnectionKind } from "../types/oxihelm";',
    'import type { DriverCapability } from "./driverCapabilities.types";',
    "",
    `export const DRIVER_CAPABILITY_VERSION = ${Number(manifest.version) || 1};`,
    "",
    "export const DRIVER_CAPABILITIES: Record<ConnectionKind, DriverCapability> = {",
  ];
  for (const engine of manifest.engines) {
    lines.push(`  ${JSON.stringify(engine.kind)}: {`);
    lines.push(`    kind: ${JSON.stringify(engine.kind)},`);
    lines.push(`    label: ${JSON.stringify(engine.label)},`);
    lines.push(`    category: ${JSON.stringify(engine.category)},`);
    for (const field of CAPABILITY_FIELDS) {
      lines.push(`    ${field}: ${engine[field] ? "true" : "false"},`);
    }
    lines.push("  },");
  }
  lines.push("};", "");
  return lines.join("\n");
}

/** 写入生成文件，返回其内容。 */
export function writeDriverCapabilitiesTs(repoRoot = REPO_ROOT) {
  const manifest = loadDriverCapabilityManifest(repoRoot);
  const source = renderDriverCapabilitiesTs(manifest);
  const target = path.join(repoRoot, GENERATED_REL_PATH);
  fs.writeFileSync(target, source, "utf8");
  return source;
}

/** 校验生成文件是否与清单一致；返回差异诊断或 null。 */
export function checkDriverCapabilitiesSync(repoRoot = REPO_ROOT) {
  const manifest = loadDriverCapabilityManifest(repoRoot);
  const expected = renderDriverCapabilitiesTs(manifest);
  const target = path.join(repoRoot, GENERATED_REL_PATH);
  if (!fs.existsSync(target)) {
    return `${GENERATED_REL_PATH} 不存在`;
  }
  const actual = fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n");
  if (actual !== expected) {
    return `${GENERATED_REL_PATH} 与 ${MANIFEST_REL_PATH} 不一致`;
  }
  return null;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  if (process.argv.includes("--check")) {
    const issue = checkDriverCapabilitiesSync();
    if (issue) {
      console.error(`驱动能力清单不同步：${issue}`);
      console.error("请运行 `node scripts/gen-driver-capabilities.mjs` 重新生成。");
      process.exit(1);
    }
    console.log("驱动能力清单生成文件已同步。");
  } else {
    writeDriverCapabilitiesTs();
    console.log(`已生成 ${GENERATED_REL_PATH}`);
  }
}
