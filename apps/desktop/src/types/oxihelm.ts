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
