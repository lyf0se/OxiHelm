import type { ConnectionKind, DbSslMode, EnvironmentTag } from "./oxihelm";

/** 从外部客户端配置解析出的单个连接候选（不含密码等凭据）。 */
export interface ExternalConnectionCandidate {
  name: string;
  kind: ConnectionKind;
  host: string;
  port: number;
  username?: string | null;
  database?: string | null;
  sslMode?: DbSslMode | null;
  sourceFormat: string;
  sourceDetail?: string | null;
  notices: string[];
}

/** 外部客户端配置预览结果。 */
export interface ExternalImportPreview {
  filePath: string;
  format: string;
  candidates: ExternalConnectionCandidate[];
  warnings: string[];
}

/** 应用外部连接导入的输入。 */
export interface ExternalImportApplyInput {
  candidates: ExternalConnectionCandidate[];
  env?: EnvironmentTag | null;
}
