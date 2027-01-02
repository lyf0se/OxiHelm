import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import {
  getSslPemCapabilities,
  sslPemCapabilityNotice,
} from "../lib/connectionCapabilities";
import type { ConnectionKind, DbSslMode } from "../types/oxihelm";

export interface ConnectionSslFieldsProps {
  kind: ConnectionKind;
  sslMode: DbSslMode;
  onSslModeChange: (mode: DbSslMode) => void;
  sslCaPem: string;
  onSslCaPemChange: (value: string) => void;
  sslCertPem: string;
  onSslCertPemChange: (value: string) => void;
  sslKeyPem: string;
  onSslKeyPemChange: (value: string) => void;
  /** 是否为编辑已有连接（决定是否展示「清除已保存私钥」入口）。 */
  hasSavedConnection: boolean;
  /** 是否显式清除已保存的客户端私钥。 */
  clearSavedKey: boolean;
  onClearSavedKeyChange: (checked: boolean) => void;
}

/**
 * 连接 SSL / TLS 模式与自定义 PEM 字段（按驱动能力清单渲染，禁止展示后端会静默忽略的字段）。
 */
export function ConnectionSslFields({
  kind,
  sslMode,
  onSslModeChange,
  sslCaPem,
  onSslCaPemChange,
  sslCertPem,
  onSslCertPemChange,
  sslKeyPem,
  onSslKeyPemChange,
  hasSavedConnection,
  clearSavedKey,
  onClearSavedKeyChange,
}: ConnectionSslFieldsProps) {
  const [showSslKey, setShowSslKey] = useState(false);
  const caps = getSslPemCapabilities(kind);
  const notice = sslPemCapabilityNotice(kind);

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="conn-ssl-mode" className="mb-1 block text-xs text-slate-400">
          SSL / TLS 模式
        </label>
        <select
          id="conn-ssl-mode"
          aria-label="SSL / TLS 模式"
          value={sslMode}
          onChange={(e) => onSslModeChange(e.target.value as DbSslMode)}
          className="w-full rounded-lg border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-accent"
        >
          <option value="preferred">优先 TLS（默认，自动兼容明文）</option>
          <option value="disabled">关闭（明文直连）</option>
          <option value="required">强制 TLS（允许自签名/隧道）</option>
          <option value="verify_ca">严格校验 CA 证书</option>
        </select>
      </div>

      {caps.caPem && (
        <div>
          <label htmlFor="conn-ssl-ca-pem" className="mb-1 block text-xs text-slate-400">
            CA 证书
          </label>
          <textarea
            id="conn-ssl-ca-pem"
            rows={2}
            value={sslCaPem}
            onChange={(e) => onSslCaPemChange(e.target.value)}
            placeholder="留空则使用系统证书（可选）；粘贴 CA 根证书 PEM"
            className="w-full rounded-lg border border-slate-700 bg-panel p-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
          />
        </div>
      )}

      {caps.clientCertPem && (
        <>
          <div>
            <label htmlFor="conn-ssl-cert-pem" className="mb-1 block text-xs text-slate-400">
              客户端证书
            </label>
            <textarea
              id="conn-ssl-cert-pem"
              rows={2}
              value={sslCertPem}
              disabled={clearSavedKey}
              onChange={(e) => onSslCertPemChange(e.target.value)}
              placeholder="客户端证书 PEM（可选，填写新私钥时需与新证书同时配置）"
              className="w-full rounded-lg border border-slate-700 bg-panel p-2 font-mono text-xs text-slate-100 outline-none focus:border-accent disabled:opacity-50"
            />
          </div>
          <div>
            <label htmlFor="conn-ssl-key-pem" className="mb-1 block text-xs text-slate-400">
              客户端私钥
            </label>
            <div className="relative">
              <input
                id="conn-ssl-key-pem"
                type={showSslKey ? "text" : "password"}
                value={sslKeyPem}
                disabled={clearSavedKey}
                onChange={(e) => onSslKeyPemChange(e.target.value)}
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text");
                  if (text.includes("\n")) {
                    e.preventDefault();
                    onSslKeyPemChange(text);
                  }
                }}
                placeholder="mTLS 客户端私钥支持 PKCS#8 PEM（MySQL / MariaDB / PostgreSQL / ClickHouse 等已支持引擎）；留空保留已保存私钥，填写新私钥将替换"
                className="w-full rounded-lg border border-slate-700 bg-panel py-2 pl-3 pr-9 font-mono text-xs text-slate-100 outline-none focus:border-accent disabled:opacity-50"
                autoComplete="off"
              />
              <button
                type="button"
                aria-label={showSslKey ? "隐藏客户端私钥" : "显示客户端私钥"}
                onClick={() => setShowSslKey((v) => !v)}
                className="absolute right-2.5 top-2 rounded p-0.5 text-slate-500 hover:text-slate-200"
              >
                {showSslKey ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
          {hasSavedConnection && (
            <label className="flex cursor-pointer items-start gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                aria-label="清除已保存的客户端私钥"
                checked={clearSavedKey}
                onChange={(e) => onClearSavedKeyChange(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-red-500"
              />
              <span className="leading-tight">
                <span className="block font-medium">清除已保存的客户端私钥</span>
                <span className="block text-2xs text-slate-500">
                  勾选后保存将删除库内既有私钥，连接不再使用 mTLS 客户端身份
                </span>
              </span>
            </label>
          )}
        </>
      )}

      {notice && (
        <p role="note" className="text-2xs text-amber-300/85">
          {notice}
        </p>
      )}
    </div>
  );
}
