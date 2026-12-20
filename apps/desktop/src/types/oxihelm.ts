/**
 * OxiHelm 前端领域类型定义（与 Rust `crates/oxihelm-types` 保持字段 1:1 严格一致）。
 */

export type ConnectionKind =
  | "mysql"
  | "sqlite"
  | "redis"
  | "postgres"
  | "ssh"
  | "http_env";

export type EnvironmentTag = "dev" | "test" | "staging" | "prod";

export type ActionDomain = "sql" | "shell" | "redis" | "http";

export type RiskLevel = "l0_read_only" | "l1_write_change" | "l2_destructive";

export type NavModuleId =
  | "home"
  | "dev"
  | "ops"
  | "test"
  | "services"
  | "toolbox"
  | "settings";

export interface ConnectionSummary {
  id: string;
  name: string;
  kind: ConnectionKind;
  env: EnvironmentTag;
  host: string;
  port: number;
  username?: string | null;
  database?: string | null;
  color?: string | null;
  notes?: string | null;
  hasSecret: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SaveConnectionInput {
  id?: string | null;
  name: string;
  kind: ConnectionKind;
  env: EnvironmentTag;
  host: string;
  port: number;
  username?: string | null;
  database?: string | null;
  color?: string | null;
  notes?: string | null;
  secretPayload?: string | null;
}

export interface VaultStatus {
  initialized: boolean;
  unlocked: boolean;
  dataDir: string;
  connectionCount: number;
}

export interface ModuleCapability {
  id: string;
  name: string;
  phase: string;
  ready: boolean;
  description: string;
}

export interface AppOverview {
  appName: string;
  version: string;
  vault: VaultStatus;
  modules: ModuleCapability[];
}

export interface RiskAssessInput {
  domain: ActionDomain;
  command: string;
  env: EnvironmentTag;
  targetName: string;
}

export interface RiskAssessment {
  level: RiskLevel;
  summary: string;
  reasons: string[];
  requiresConfirmation: boolean;
  requiredConfirmPhrase?: string | null;
  detectedActions: string[];
}

// ===========================================================================
// 数据库（SQLite / MySQL）类型
// ===========================================================================

export interface DbTestResult {
  ok: boolean;
  serverVersion: string;
  elapsedMs: number;
  message: string;
}

export interface DbTableNode {
  name: string;
  tableType: string;
  rowEstimate?: number | null;
  comment?: string | null;
}

export interface DbDatabaseNode {
  name: string;
  tables: DbTableNode[];
}

export interface DbSchemaTree {
  databases: DbDatabaseNode[];
}

export interface DbQueryInput {
  connectionId: string;
  database?: string | null;
  sql: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbQueryResult {
  columns: string[];
  rows: unknown[][];
  affectedRows: number;
  elapsedMs: number;
  truncated: boolean;
  message: string;
}

// ===========================================================================
// Redis 类型
// ===========================================================================

export interface RedisScanInput {
  connectionId: string;
  pattern: string;
  count: number;
}

export interface RedisKeyEntry {
  key: string;
  keyType: string;
  ttlSecs: number;
}

export interface RedisKeyDetail {
  key: string;
  keyType: string;
  ttlSecs: number;
  value: unknown;
}

export interface RedisCommandInput {
  connectionId: string;
  command: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface RedisCommandResult {
  output: unknown;
  elapsedMs: number;
}

// ===========================================================================
// HTTP API 与 cURL 类型
// ===========================================================================

export interface HttpHeader {
  key: string;
  value: string;
  enabled: boolean;
}

export interface HttpRequestInput {
  id?: string | null;
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
  timeoutMs?: number | null;
  followRedirects: boolean;
  env: EnvironmentTag;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface HttpResponseResult {
  status: number;
  statusText: string;
  elapsedMs: number;
  sizeBytes: number;
  headers: HttpHeader[];
  body: string;
  contentType?: string | null;
  isJson: boolean;
}

export interface SavedHttpRequest {
  id: string;
  folder: string;
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
  updatedAt: string;
}

export interface SaveHttpRequestInput {
  id?: string | null;
  folder: string;
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
}
