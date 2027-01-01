/**
 * OxiHelm 前端领域类型定义（与 Rust `crates/oxihelm-types` 保持字段 1:1 严格一致）。
 */

export type ConnectionKind =
  | "mysql"
  | "mariadb"
  | "sqlite"
  | "redis"
  | "postgres"
  | "mongodb"
  | "clickhouse"
  | "sqlserver"
  | "oracle"
  | "ssh"
  | "ssh_tunnel"
  | "rdp"
  | "telnet"
  | "serial"
  | "http_env";

/** 本机 `~/.ssh` 目录下扫描到的私钥文件元信息。 */
export interface LocalSshKeyInfo {
  name: string;
  path: string;
  sizeBytes: number;
}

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

export type DbSslMode = "disabled" | "preferred" | "required" | "verify_ca";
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
  sshTunnelConnectionId?: string | null;
  sslMode?: DbSslMode | null;
  /** 连接级只读开关（服务端强制拒绝所有非 L0 操作）。 */
  readOnly?: boolean;
  /** 自定义 TLS 根 CA 证书 PEM（留空使用系统信任证书；严禁输出日志）。 */
  sslCaPem?: string | null;
  /** 自定义 mTLS 客户端证书 PEM（需与 sslKeyPem 同时配置）。 */
  sslCertPem?: string | null;
  /** 自定义 mTLS 客户端 PKCS#8 私钥 PEM（严禁输出日志）。 */
  sslKeyPem?: string | null;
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
  sshTunnelConnectionId?: string | null;
  sslMode?: DbSslMode | null;
  readOnly?: boolean;
  sslCaPem?: string | null;
  sslCertPem?: string | null;
  sslKeyPem?: string | null;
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
  category: string;
  ready: boolean;
  description: string;
}

export interface AppOverview {
  appName: string;
  version: string;
  vault: VaultStatus;
  modules: ModuleCapability[];
}

/** 桌面外壳常规与系统托盘设置（与 Rust `DesktopSettings` 对齐）。 */
export interface DesktopSettings {
  trayEnabled: boolean;
  closeToTray: boolean;
  autoStart: boolean;
  /** 自定义更新源清单 URL（国内镜像，留空/为空则使用官方 GitHub Releases）。 */
  updateSourceUrl?: string | null;
  /** 是否在启动后静默检查更新（24 小时节流，默认关闭）。 */
  autoCheckUpdate?: boolean;
}

export interface RiskAssessInput {
  domain: ActionDomain;
  command: string;
  env: EnvironmentTag;
  targetName: string;
  /** 可选 SQL 方言提示（连接类型，如 postgres / mysql / sqlite）。 */
  dialect?: string | null;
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

export interface DbObjectNode {
  name: string;
  objectType: string;
  definition?: string | null;
  comment?: string | null;
  parentTable?: string | null;
}

export interface DbDatabaseNode {
  name: string;
  tables: DbTableNode[];
  objects?: DbObjectNode[];
}

export interface DbSchemaTree {
  databases: DbDatabaseNode[];
}

export interface DbColumnMeta {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  defaultValue?: string | null;
  extra?: string | null;
  comment?: string | null;
}

export interface DbIndexMeta {
  name: string;
  columns: string[];
  isUnique: boolean;
  isPrimary: boolean;
  indexType?: string | null;
}

export interface DbForeignKeyMeta {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onUpdate?: string | null;
  onDelete?: string | null;
}

export interface DbTableStructure {
  database: string;
  table: string;
  columns: DbColumnMeta[];
  indexes?: DbIndexMeta[];
  foreignKeys?: DbForeignKeyMeta[];
  ddl?: string | null;
}

export interface DbBulkColumnsResult {
  database: string;
  columnsByTable: Record<string, DbColumnMeta[]>;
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

export interface DbBatchTxInput {
  connectionId: string;
  database?: string | null;
  statements: string[];
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbBatchTxResult {
  executedCount: number;
  totalAffectedRows: number;
  elapsedMs: number;
  message: string;
}

export interface DbDumpSqlInput {
  connectionId: string;
  database?: string | null;
  tables: string[];
  outputPath: string;
  includeSchema: boolean;
  includeData: boolean;
  dropIfExists: boolean;
}

export interface DbDumpSqlResult {
  outputPath: string;
  tablesExported: number;
  rowsExported: number;
  bytesWritten: number;
  elapsedMs: number;
  message: string;
}

export interface DbImportSqlInput {
  connectionId: string;
  database?: string | null;
  filePath: string;
  continueOnError: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbImportSqlResult {
  executedCount: number;
  failedCount: number;
  totalAffectedRows: number;
  elapsedMs: number;
  errors: string[];
  message: string;
}

export interface DbSqlIoProgress {
  taskId: string;
  phase: "dump" | "import" | "data_import" | string;
  current: number;
  total: number;
  currentItem: string;
  message: string;
}

export type DbDataFileFormat = "csv" | "json" | "ndjson" | "xlsx" | "xls" | "ods";

export type DbDataImportConflictMode = "abort" | "skip" | "replace";
export interface DbDataPreviewInput {
  filePath: string;
  format?: DbDataFileFormat | null;
  delimiter?: string | null;
  hasHeader?: boolean | null;
  maxRows?: number | null;
}

export interface DbDataPreviewColumn {
  name: string;
  inferredType: "integer" | "float" | "boolean" | "json" | "text" | "null" | string;
  sampleValues: string[];
}

export interface DbDataPreviewResult {
  filePath: string;
  format: DbDataFileFormat;
  delimiter: string;
  hasHeader: boolean;
  fileSizeBytes: number;
  encoding: string;
  columns: DbDataPreviewColumn[];
  rows: unknown[][];
  estimatedTotalRows?: number | null;
}

export interface DbColumnMapping {
  sourceColumn: string;
  targetColumn: string;
  emptyAsNull: boolean;
}

export interface DbImportDataInput {
  connectionId: string;
  database?: string | null;
  table: string;
  filePath: string;
  format?: DbDataFileFormat | null;
  delimiter?: string | null;
  hasHeader?: boolean | null;
  mappings: DbColumnMapping[];
  batchSize?: number | null;
  conflictMode: DbDataImportConflictMode;
  continueOnError: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbImportDataResult {
  importedRows: number;
  skippedRows: number;
  failedRows: number;
  batchesExecuted: number;
  elapsedMs: number;
  errors: string[];
  message: string;
}

// ===========================================================================
// 查询性能诊断：EXPLAIN 执行计划与活跃会话监控（M2.4）
// ===========================================================================

export interface DbExplainInput {
  connectionId: string;
  database?: string | null;
  sql: string;
}

export interface DbExplainNode {
  id: string;
  title: string;
  operation: string;
  tableName?: string | null;
  accessType?: string | null;
  indexName?: string | null;
  possibleKeys: string[];
  estimatedRows?: number | null;
  estimatedCost?: number | null;
  filteredPct?: number | null;
  filterCondition?: string | null;
  extra: string[];
  isFullTableScan: boolean;
  isHighRows: boolean;
  warnings: string[];
  children: DbExplainNode[];
}

export interface DbExplainResult {
  engine: "mysql" | "postgres" | "sqlite" | string;
  executedSql: string;
  elapsedMs: number;
  totalCost?: number | null;
  estimatedRows?: number | null;
  hasFullTableScan: boolean;
  hasHighRows: boolean;
  warnings: string[];
  involvedTables: string[];
  nodes: DbExplainNode[];
  rawPlan: string;
}

export interface DbActiveSession {
  sessionId: string;
  user: string;
  host: string;
  database?: string | null;
  command: string;
  state: string;
  durationSecs: number;
  query?: string | null;
  isCurrent: boolean;
  isSlow: boolean;
}

export interface DbSessionListResult {
  engine: "mysql" | "postgres" | string;
  sessions: DbActiveSession[];
  elapsedMs: number;
  message: string;
}

export interface DbKillSessionInput {
  connectionId: string;
  sessionId: string;
  queryOnly: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DbKillSessionResult {
  sessionId: string;
  queryOnly: boolean;
  executedSql: string;
  elapsedMs: number;
  message: string;
}

// ===========================================================================
// MongoDB 原生文档查询与风控 CRUD 模型（M3.1）
// ===========================================================================

export interface MongoQueryInput {
  connectionId: string;
  database: string;
  collection: string;
  filterJson?: string | null;
  sortJson?: string | null;
  projectionJson?: string | null;
  page?: number | null;
  pageSize?: number | null;
}

export interface MongoQueryResult {
  database: string;
  collection: string;
  documents: Record<string, unknown>[];
  inferredFields: string[];
  totalCount: number;
  page: number;
  pageSize: number;
  elapsedMs: number;
  message: string;
}

export interface MongoInsertDocInput {
  connectionId: string;
  database: string;
  collection: string;
  documentJson: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoUpdateDocInput {
  connectionId: string;
  database: string;
  collection: string;
  filterJson: string;
  updateJson: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoDeleteDocInput {
  connectionId: string;
  database: string;
  collection: string;
  filterJson: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface MongoMutationResult {
  matchedCount: number;
  modifiedCount: number;
  deletedCount: number;
  insertedId?: string | null;
  elapsedMs: number;
  message: string;
}

// ===========================================================================
// 本地数据文件即拖即查（CSV / TSV / JSON / NDJSON / Parquet / SQLite，M3.3）
// ===========================================================================

export type LocalDataFileFormat = "csv" | "tsv" | "json" | "ndjson" | "parquet" | "sqlite" | "xlsx";

export interface LocalDataFileColumn {
  name: string;
  sqlType: string;
}

export interface LocalDataSessionInfo {
  sessionId: string;
  filePath: string;
  fileName: string;
  format: LocalDataFileFormat;
  fileSizeBytes: number;
  tableName: string;
  availableTables: string[];
  columns: LocalDataFileColumn[];
  rowCount: number;
  truncated: boolean;
  defaultSql: string;
  preview: DbQueryResult;
  elapsedMs: number;
  message: string;
}

export interface LocalDataQueryInput {
  sessionId: string;
  sql: string;
}

// ===========================================================================
// Redis 类型
// ===========================================================================

export interface RedisScanInput {
  connectionId: string;
  pattern: string;
  count: number;
  db?: number | null;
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
  /** 自动识别的值编码格式（text / json / java_serialized / binary）。 */
  valueFormat?: string | null;
  /** 按识别格式解码后的结构化内容（如 Java 序列化对象解包或美化 JSON）。 */
  decodedValue?: unknown;
  /** 原始字节十六进制转储（仅 string 原始载荷提供）。 */
  hexDump?: string | null;
}

export interface RedisCommandInput {
  connectionId: string;
  command: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
  db?: number | null;
}

export interface RedisCommandResult {
  output: unknown;
  elapsedMs: number;
}

export interface RedisSaveKeyInput {
  connectionId: string;
  db?: number | null;
  key: string;
  keyType: "string" | "hash" | "list" | "set" | "zset";
  value: unknown;
  ttlSecs?: number | null;
  preserveTtl?: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface RedisDeleteKeyInput {
  connectionId: string;
  db?: number | null;
  key: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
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

// ===========================================================================
// SSH / SFTP / 主机监控类型（Phase 1.2）
// ===========================================================================

export interface SshTestResult {
  ok: boolean;
  hostFingerprint: string;
  remoteOs: string;
  elapsedMs: number;
  message: string;
}

export interface SshTerminalOpened {
  sessionId: string;
  hostFingerprint: string;
}

export interface SshExecInput {
  connectionId: string;
  command: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  elapsedMs: number;
}

export interface SftpFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  permissions: string;
  modifiedTs: number;
}

export interface SftpListResult {
  cwd: string;
  entries: SftpFileEntry[];
}

export interface SftpWriteTextInput {
  connectionId: string;
  remotePath: string;
  content: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface SftpDeleteInput {
  connectionId: string;
  remotePath: string;
  isDir: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface SftpRenameInput {
  connectionId: string;
  oldPath: string;
  newPath: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface SftpChmodInput {
  connectionId: string;
  remotePath: string;
  mode: number;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface HostMetricsSnapshot {
  hostname: string;
  kernel: string;
  uptime: string;
  loadAvg: string;
  cpuCores: number;
  memTotalMb: number;
  memUsedMb: number;
  diskSummary: string;
  collectedAtMs: number;
}

// ===========================================================================
// BYOK AI 配置与对话类型（Phase 1.2）
// ===========================================================================

export type AiProviderKind = "deepseek" | "openai" | "qwen" | "ollama" | "custom";

export interface AiConfigView {
  provider: AiProviderKind;
  baseUrl: string;
  model: string;
  temperature: number;
  hasApiKey: boolean;
  apiKeyMasked?: string | null;
}

export interface SaveAiConfigInput {
  provider: AiProviderKind;
  baseUrl: string;
  model: string;
  temperature: number;
  apiKey?: string | null;
}

export interface AiChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AiChatInput {
  messages: AiChatMessage[];
  connectionId?: string | null;
  extraContext?: string | null;
}

export interface AiSuggestedAction {
  domain: ActionDomain;
  command: string;
  assessment: RiskAssessment;
}

export interface AiChatReply {
  reply: string;
  reasoning?: string | null;
  model: string;
  elapsedMs: number;
  actions: AiSuggestedAction[];
}

export interface AiChatStreamChunk {
  streamId: string;
  kind: "delta" | "reasoning";
  text: string;
  model?: string | null;
}

// ===========================================================================
// 本地离线工具箱类型（Phase 2.1）
// ===========================================================================

export interface PortProcessInfo {
  protocol: string;
  localAddr: string;
  port: number;
  state: string;
  pid: number;
  processName: string;
  isProtected: boolean;
}

export interface KillProcessInput {
  pid: number;
  processName: string;
  force: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface KillProcessResult {
  pid: number;
  message: string;
}

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface TotpAccountView {
  id: string;
  issuer: string;
  account: string;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  createdAt: string;
}

export interface SaveTotpInput {
  id?: string | null;
  issuer: string;
  account: string;
  secretBase32: string;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
}

export interface TotpCodeSnapshot {
  id: string;
  issuer: string;
  account: string;
  code: string;
  period: number;
  remainingSecs: number;
  digits: number;
  algorithm?: TotpAlgorithm;
}

export interface ParsedOtpAuthUri {
  issuer: string;
  account: string;
  secretBase32: string;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
}

export interface TotpEphemeralResult {
  secretBase32: string;
  issuer: string;
  account: string;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  code: string;
  remainingSecs: number;
  otpauthUri: string;
}

export interface WechatStatusInfo {
  installedPath: string | null;
  runningCount: number;
  runningPaths: string[];
  detectedHint: string;
}

export interface WechatLaunchInput {
  exePath: string;
  count: number;
  closeExistingFirst: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface WechatActionResult {
  launchedCount: number;
  closedCount: number;
  message: string;
}

export interface NetworkEgressInfo {
  ip: string;
  country: string;
  region: string;
  city: string;
  isp: string;
  asn: string;
  lineType: string;
  isNativeIp: boolean | null;
  isShared: boolean | null;
  riskScore: number;
  riskLabel: string;
  checkedAtMs: number;
}

export interface NetworkLatencyNode {
  region: string;
  label: string;
  target: string;
  reachable: boolean;
  latencyMs: number | null;
  message: string;
}

export interface NetworkDiagnoseResult {
  target: string;
  port: number | null;
  resolvedIps: string[];
  pingSuccessCount: number;
  pingTotalCount: number;
  domesticAvgMs: number | null;
  overseasAvgMs: number | null;
  summary: string;
  level: "ok" | "warn" | "error" | string;
  nodes: NetworkLatencyNode[];
}

export interface HttpSpeedTestResult {
  url: string;
  status: number;
  ttfbMs: number;
  totalMs: number;
  sizeBytes: number;
  message: string;
}

export interface UrlTimingHeader {
  key: string;
  value: string;
}

export interface UrlTimingResult {
  url: string;
  finalUrl: string;
  status: number;
  httpVersion: string;
  resolvedIps: string[];
  dnsMs: number;
  tcpMs: number | null;
  ttfbMs: number;
  downloadMs: number;
  totalMs: number;
  sizeBytes: number;
  contentType: string | null;
  headers: UrlTimingHeader[];
  message: string;
}

export interface JwtDecodeResult {
  header: unknown;
  payload: unknown;
  signatureB64: string;
  algorithm?: string | null;
  issuedAt?: string | null;
  expiresAt?: string | null;
  expired?: boolean | null;
  remainingHint?: string | null;
}

export interface HashDigestResult {
  sha1: string;
  sha256: string;
  sha384?: string;
  sha512: string;
  byteLen: number;
}

export interface PasswordGenOptions {
  length: number;
  count: number;
  uppercase: boolean;
  lowercase: boolean;
  digits: boolean;
  symbols: boolean;
}

export interface TcpProbeResult {
  host: string;
  port: number;
  reachable: boolean;
  elapsedMs: number;
  resolvedIps: string[];
  message: string;
}

// ===========================================================================
// Docker 容器与镜像运维类型（Phase 2.2）
// ===========================================================================

export interface DockerOverview {
  available: boolean;
  endpoint: string;
  serverVersion: string;
  osInfo: string;
  arch: string;
  containersRunning: number;
  containersStopped: number;
  imagesCount: number;
  message: string;
}

export interface DockerPortMapping {
  ip?: string | null;
  privatePort: number;
  publicPort?: number | null;
  protocol: string;
}

export interface DockerContainerSummary {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: string;
  status: string;
  createdTs: number;
  ports: DockerPortMapping[];
  networks: string[];
  composeProject?: string | null;
}

export interface DockerImageSummary {
  id: string;
  shortId: string;
  repoTags: string[];
  sizeBytes: number;
  createdTs: number;
  containers: number;
}

export type DockerContainerAction = "start" | "stop" | "restart" | "remove";

export interface DockerContainerActionInput {
  containerId: string;
  containerName: string;
  action: DockerContainerAction;
  force: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DockerContainerLogsInput {
  containerId: string;
  tail: number;
  timestamps: boolean;
}

export interface DockerContainerLogsResult {
  containerId: string;
  lines: string[];
  truncated: boolean;
  elapsedMs: number;
}

export interface DockerRemoveImageInput {
  imageId: string;
  imageTag: string;
  force: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

// ===========================================================================
// 高并发 HTTP 压测引擎共享类型（Phase 2.3）
// ===========================================================================

export type LoadTestMode = "total_requests" | "duration_secs";

export interface LoadTestInput {
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
  mode: LoadTestMode;
  concurrency: number;
  totalRequests?: number | null;
  durationSecs?: number | null;
  rampUpSecs?: number | null;
  timeoutMs?: number | null;
  followRedirects: boolean;
  env: EnvironmentTag;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface LatencyBucket {
  label: string;
  count: number;
  ratioPct: number;
}

export interface LoadTestTimelinePoint {
  sec: number;
  rps: number;
  avgMs: number;
  errors: number;
}

export interface StatusCountEntry {
  status: number;
  count: number;
}

export interface LoadTestResult {
  name: string;
  method: string;
  url: string;
  concurrency: number;
  aborted: boolean;
  totalRequests: number;
  successCount: number;
  errorCount: number;
  networkErrorCount: number;
  successRatePct: number;
  elapsedMs: number;
  qps: number;
  totalBytes: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  statusCounts: StatusCountEntry[];
  latencyBuckets: LatencyBucket[];
  timeline: LoadTestTimelinePoint[];
  sampleErrors: string[];
  markdownReport: string;
}

// ===========================================================================
// 本地 MITM HTTPS 抓包与一键回放共享类型（Phase 2.4）
// ===========================================================================

export interface MitmCaInfo {
  certPath: string;
  fingerprintSha256: string;
  subjectCn: string;
  notBefore: string;
  notAfter: string;
  certPem: string;
}

export interface MitmStartInput {
  port: number;
  maxEntries?: number | null;
  allowInsecureUpstream: boolean;
  setSystemProxy?: boolean;
}

export interface MitmProxyStatus {
  running: boolean;
  listenAddr: string;
  port: number;
  capturedCount: number;
  totalSeen: number;
  allowInsecureUpstream: boolean;
  systemProxyActive?: boolean;
  ca: MitmCaInfo;
}

export interface CapturedHttpSummary {
  id: string;
  seq: number;
  scheme: string;
  method: string;
  host: string;
  path: string;
  url: string;
  status: number;
  elapsedMs: number;
  reqSizeBytes: number;
  respSizeBytes: number;
  contentType?: string | null;
  error?: string | null;
  capturedAt: string;
}

export interface CapturedHttpDetail {
  summary: CapturedHttpSummary;
  reqHeaders: HttpHeader[];
  reqBody?: string | null;
  reqBodyTruncated: boolean;
  respHeaders: HttpHeader[];
  respBody?: string | null;
  respBodyTruncated: boolean;
  respIsJson: boolean;
}

export interface MitmListFilter {
  query?: string | null;
  method?: string | null;
  statusGroup?: string | null;
  limit?: number | null;
}

// ===========================================================================
// AI / 离线自动化测试用例生成与断言执行器共享类型（Phase 2.5）
// ===========================================================================

export type TestCaseCategory = "positive" | "negative" | "boundary" | "security";

export type AssertionKind =
  | "status_equals"
  | "status_in_range"
  | "response_time_lt_ms"
  | "body_contains"
  | "body_not_contains"
  | "header_equals"
  | "json_path_equals"
  | "json_path_exists";

export interface TestAssertion {
  kind: AssertionKind;
  target?: string | null;
  expected: string;
}

export interface ApiTestCase {
  id: string;
  name: string;
  category: TestCaseCategory;
  description: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
  assertions: TestAssertion[];
}

export interface GenerateTestCasesInput {
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
  sampleResponseStatus?: number | null;
  sampleResponseBody?: string | null;
  useAi: boolean;
}

export interface GenerateTestCasesResult {
  source: string;
  model?: string | null;
  cases: ApiTestCase[];
  notice?: string | null;
}

export interface RunTestSuiteInput {
  suiteName: string;
  cases: ApiTestCase[];
  timeoutMs?: number | null;
  followRedirects: boolean;
  env: EnvironmentTag;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface AssertionOutcome {
  assertion: TestAssertion;
  passed: boolean;
  actual: string;
  message: string;
}

export interface TestCaseRunResult {
  caseId: string;
  caseName: string;
  category: TestCaseCategory;
  method: string;
  url: string;
  passed: boolean;
  status: number;
  elapsedMs: number;
  error?: string | null;
  assertionResults: AssertionOutcome[];
  responsePreview: string;
}

export interface TestSuiteRunResult {
  suiteName: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  passRatePct: number;
  totalElapsedMs: number;
  results: TestCaseRunResult[];
  markdownReport: string;
}

// ===========================================================================
// 本地软件服务管理与本机环境巡检共享类型（Phase 3.1）
// ===========================================================================

export interface LocalRuntimeInfo {
  id: string;
  name: string;
  category: string;
  installed: boolean;
  version: string;
  executablePath?: string | null;
}

export interface ServiceTemplateItem {
  id: string;
  name: string;
  category: string;
  description: string;
  defaultPort: number;
  deployMode: string;
  dockerCommand?: string | null;
  defaultCommand?: string | null;
  defaultArgs: string[];
  connectKind?: ConnectionKind | null;
  defaultUsername?: string | null;
  defaultDatabase?: string | null;
}

export interface ServiceEnvVar {
  key: string;
  value: string;
}

export interface ManagedServiceConfig {
  id: string;
  name: string;
  category: string;
  command: string;
  args: string[];
  workingDir?: string | null;
  port?: number | null;
  envVars: ServiceEnvVar[];
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveManagedServiceInput {
  id?: string | null;
  name: string;
  category: string;
  command: string;
  args: string[];
  workingDir?: string | null;
  port?: number | null;
  envVars: ServiceEnvVar[];
  notes?: string | null;
}

export interface ManagedServiceStatus {
  config: ManagedServiceConfig;
  running: boolean;
  pid?: number | null;
  portOpen: boolean;
  startedAt?: string | null;
  lastExitCode?: number | null;
  logLinesCount: number;
}

export type RuntimeServiceAction = "start" | "stop" | "restart";

export interface RuntimeServiceActionInput {
  serviceId: string;
  action: RuntimeServiceAction;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface RuntimeDeleteServiceInput {
  serviceId: string;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface RuntimeServiceLogsResult {
  serviceId: string;
  lines: string[];
  truncated: boolean;
}

export interface RegisterServiceConnectionInput {
  name: string;
  kind: ConnectionKind;
  host: string;
  port: number;
  username?: string | null;
  database?: string | null;
  password?: string | null;
}

export interface SoftwareVersionOption {
  version: string;
  label: string;
  packageVersion?: string | null;
  installed?: boolean;
  installPath?: string | null;
}

export interface SoftwareCatalogItem {
  id: string;
  name: string;
  category: string;
  description: string;
  homepage: string;
  kind: "server" | "runtime" | string;
  latestVersion: string;
  installed: boolean;
  installedVersion?: string | null;
  executablePath?: string | null;
  running: boolean;
  managedServiceId?: string | null;
  defaultPort?: number | null;
  connectKind?: ConnectionKind | null;
  hasConfig: boolean;
  configPathHint?: string | null;
  installCommandPreview: string;
  installMode?: "portable" | "package_manager" | "manual";
  dockerCommand?: string | null;
  availableVersions: SoftwareVersionOption[];
  activeVersion?: string | null;
  quickServiceSupported?: boolean;
}

export interface SoftwareInstallDirInfo {
  installDir: string;
  defaultInstallDir: string;
  exists: boolean;
}

export interface SoftwareInstallInput {
  softwareId: string;
  version?: string | null;
  installPath?: string | null;
  setParentAsDefault?: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface SoftwareInstallResult {
  softwareId: string;
  ok: boolean;
  command: string;
  output: string;
  message: string;
}

export interface SoftwareConfigFile {
  softwareId: string;
  filePath: string;
  exists: boolean;
  content: string;
  defaultContent?: string;
  language: string;
}

export interface SoftwareLogsResult {
  softwareId: string;
  logDir: string;
  stdoutLines: string[];
  stderrLines: string[];
}

export interface SoftwareInstallTaskState {
  softwareId: string;
  softwareName: string;
  version: string;
  phase: "downloading" | "extracting" | "installing" | "completed" | "failed" | "cancelled";
  downloadedBytes: number;
  totalBytes: number;
  speedBps: number;
  message: string;
  installPath: string | null;
  command: string;
  output: string;
  updatedAtMs: number;
}

// ===========================================================================
// E2EE 加密保险库备份/恢复（.oxhvault）与内置 MCP Server 共享类型（Phase 3.3）
// ===========================================================================

export type VaultImportMode = "merge" | "replace";

export interface VaultExportResult {
  bundleJson: string;
  exportedAt: string;
  connectionsCount: number;
  httpRequestsCount: number;
  totpCount: number;
  hasAiConfig: boolean;
}

export interface VaultImportInput {
  bundleJson: string;
  backupPassword: string;
  mode: VaultImportMode;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface VaultImportResult {
  mode: VaultImportMode;
  connectionsImported: number;
  httpRequestsImported: number;
  totpImported: number;
  aiConfigImported: boolean;
}

export interface McpToolBrief {
  name: string;
  description: string;
  readOnly: boolean;
}

export interface McpClientConfigInfo {
  binaryName: string;
  dataDir: string;
  defaultReadOnly: boolean;
  configJson: string;
  tools: McpToolBrief[];
}

// ===========================================================================
// 主密码轮换与本地安全审计日志共享类型（Phase 3.4）
// ===========================================================================

export interface VaultChangePasswordInput {
  oldPassword: string;
  newPassword: string;
}

export interface AuditLogEntry {
  id: number;
  timestamp: string;
  domain: string;
  target: string;
  riskLevel: RiskLevel;
  commandPreview: string;
  allowed: boolean;
  message: string;
}

// ===========================================================================
// 手动检查更新（GitHub Releases）
// ===========================================================================

export interface AppUpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  publishedAt: string | null;
  downloadUrl: string;
  installerUrl: string | null;
  installerName?: string | null;
  checksumsUrl?: string | null;
  message: string;
}

export interface AppUpdateProgress {
  phase: "downloading" | "verifying" | "ready" | "cancelled" | "failed";
  downloadedBytes: number;
  totalBytes: number | null;
  speedBytesPerSec: number;
  percent: number | null;
  message: string;
  savedPath: string | null;
  sha256Verified: boolean;
}

export interface AppUpdateDownloadResult {
  savedPath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  sha256Verified: boolean;
  message: string;
}

// ===========================================================================
// 运维工作台扩展类型（网站部署 / SSL 证书 / 网页监控 / 内网穿透）
// ===========================================================================

export interface RemoteSiteEntry {
  name: string;
  serverType: string;
  configPath: string;
  domains: string[];
  listenPorts: string[];
  rootOrProxy: string;
  sslEnabled: boolean;
  enabled: boolean;
}

export interface RemoteSitesOverview {
  webServer: string;
  serviceActive: boolean;
  sites: RemoteSiteEntry[];
  message: string;
}

export interface DeploySiteInput {
  connectionId: string;
  siteName: string;
  domain: string;
  mode: "static" | "proxy";
  rootPath: string;
  proxyTarget?: string | null;
  localBuildCmd?: string | null;
  localDistDir?: string | null;
  reloadAfter: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface DeploySiteResult {
  ok: boolean;
  configPath: string;
  uploadedFiles: number;
  steps: string[];
  message: string;
}

export interface SslCertInfo {
  domain: string;
  subject: string;
  issuer: string;
  sanDomains: string[];
  notBefore: string;
  notAfter: string;
  daysRemaining: number;
  status: "valid" | "expiring" | "expired" | "error" | string;
  source: "remote_file" | "live_tls" | string;
  certPath: string | null;
  message: string;
}

export interface IssueSslCertInput {
  connectionId: string;
  domain: string;
  email?: string | null;
  webroot?: string | null;
  renewOnly: boolean;
  confirmed: boolean;
  confirmPhrase?: string | null;
}

export interface IssueSslCertResult {
  ok: boolean;
  command: string;
  output: string;
  message: string;
}

export type MonitorChannelKind = "feishu" | "webhook";

export interface MonitorNotifyChannel {
  id: string;
  name: string;
  kind: MonitorChannelKind;
  webhookUrl: string;
  enabled: boolean;
}

export interface SaveMonitorChannelInput {
  id?: string | null;
  name: string;
  kind: MonitorChannelKind;
  webhookUrl: string;
  enabled: boolean;
}

export interface MonitorCheckRecord {
  checkedAt: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string;
}

export interface WebMonitorTask {
  id: string;
  name: string;
  url: string;
  intervalSecs: number;
  timeoutSecs: number;
  failThreshold: number;
  keyword: string | null;
  channelIds: string[];
  enabled: boolean;
  status: "unknown" | "up" | "down" | string;
  consecutiveFailures: number;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastCheckedAt: string | null;
  lastMessage: string | null;
  uptimePercent: number;
  history: MonitorCheckRecord[];
}

export interface SaveWebMonitorInput {
  id?: string | null;
  name: string;
  url: string;
  intervalSecs: number;
  timeoutSecs: number;
  failThreshold: number;
  keyword?: string | null;
  channelIds: string[];
  enabled: boolean;
}

export interface WebMonitorSnapshot {
  upCount: number;
  downCount: number;
  totalCount: number;
  tasks: WebMonitorTask[];
  channels: MonitorNotifyChannel[];
}

export type TunnelProviderKind = "cloudflare" | "ssh_reverse" | "cpolar";

export interface IntranetTunnelConfig {
  id: string;
  name: string;
  provider: TunnelProviderKind;
  localPort: number;
  subdomain: string | null;
  sshTarget: string | null;
  remotePort: number | null;
  cpolarRegion: string | null;
  cpolarToken: string | null;
  autoStart: boolean;
}

export interface SaveIntranetTunnelInput {
  id?: string | null;
  name: string;
  provider: TunnelProviderKind;
  localPort: number;
  subdomain?: string | null;
  sshTarget?: string | null;
  remotePort?: number | null;
  cpolarRegion?: string | null;
  cpolarToken?: string | null;
  startImmediately: boolean;
}

export interface IntranetTunnelStatus {
  config: IntranetTunnelConfig;
  status: "stopped" | "starting" | "running" | "error" | string;
  pid: number | null;
  publicUrl: string | null;
  lastError: string | null;
  logsTail: string[];
}

export interface TunnelToolAvailability {
  cloudflared: boolean;
  ssh: boolean;
  cpolar: boolean;
}

export interface IntranetTunnelOverview {
  tunnels: IntranetTunnelStatus[];
  tools: TunnelToolAvailability;
}
