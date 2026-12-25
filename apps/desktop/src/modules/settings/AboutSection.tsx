import { ShieldCheck } from "lucide-react";
import { OxiHelmLogo } from "../../components/OxiHelmLogo";
import type { VaultStatus } from "../../types/oxihelm";

export interface AboutSectionProps {
  normalizedAppVersion: string;
  vault: VaultStatus;
}

/**
 * 设置 -> 关于我们区块：版本标识、隐私与安全边界、本地数据目录及便携模式说明。
 */
export function AboutSection({ normalizedAppVersion, vault }: AboutSectionProps) {
  return (
    <div className="space-y-5 rounded-2xl border border-slate-800 bg-surface p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-gradient-to-br from-[#12151C] via-[#101319] to-[#0B0D12] p-6 text-white">
        <div className="flex items-center gap-4">
          <OxiHelmLogo className="h-12 w-12 shrink-0" />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold tracking-tight text-white">OxiHelm（锈舵）</h2>
              <span className="rounded-full bg-white/12 px-2.5 py-0.5 font-mono text-xs text-white/85">
                v{normalizedAppVersion}
              </span>
            </div>
            <div className="text-ui-sm text-white/75">
              开源、本地优先、零知识加密的 Rust 开发 · 运维 · 测试工作台
            </div>
          </div>
        </div>
        <span className="rounded-lg border border-white/15 bg-white/8 px-3 py-1.5 font-mono text-xs text-white/85">
          Apache-2.0
        </span>
      </div>

      <p className="text-ui-sm leading-relaxed text-slate-400">
        以单一原生客户端集成 MySQL / PostgreSQL / SQLite / Redis、SSH / SFTP / Docker / 网站部署 /
        SSL / 监控 / 内网穿透、MITM 抓包 / API 调试 / 并发压测 / 自动化套件、本地软件中心、离线工具箱与
        BYOK AI 安全风控，无连接数限制、无需云端订阅。
      </p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-4 text-xs">
          <div className="text-sm font-bold text-slate-100">开源与隐私边界</div>
          <ul className="list-disc space-y-1 pl-4 text-slate-400">
            <li>开源协议：Apache-2.0（完全本地优先，零遥测）</li>
            <li>向大模型提问时仅传递连接元信息，绝不上传密码或私钥</li>
            <li>所有非只读建议强制经 Rust AST 与规则引擎复核确认</li>
          </ul>
        </div>
        <div className="space-y-2 rounded-xl border border-slate-800 bg-panel p-4 text-xs">
          <div className="text-sm font-bold text-slate-100">本地数据目录与便携模式</div>
          <div className="break-all rounded-lg border border-slate-800 bg-canvas/70 p-2.5 font-mono text-2xs text-slate-300">
            {vault.dataDir}
          </div>
          <p className="text-slate-400">
            在程序同级目录新建 <code className="font-mono">oxihelm-data</code> 即可启用便携模式，数据随身携带。
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {["Rust Workspace", "Tauri 2", "React 19", "SQLite", "零知识加密", "本地离线优先"].map(
          (tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 rounded-full border border-slate-800 bg-panel px-3 py-1 text-xs font-medium text-slate-400"
            >
              <ShieldCheck className="h-3 w-3 text-accent" />
              {tag}
            </span>
          ),
        )}
      </div>
    </div>
  );
}
