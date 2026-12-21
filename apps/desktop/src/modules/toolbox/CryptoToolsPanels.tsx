import { useCallback, useEffect, useState } from "react";
import { Copy, Download, Hash, KeyRound, Lock, ShieldCheck } from "lucide-react";
import { oxiBridge } from "../../lib/bridge";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  computeBrowserHashes,
  generateRsaKeyPairPem,
} from "../../lib/toolboxUtils";

interface NotifyProps {
  onNotify: (msg: string) => void;
}

async function copyHelper(text: string, label: string, onNotify: (msg: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    onNotify(`已复制${label}`);
  } catch {
    onNotify("复制失败，请手动选中复制");
  }
}

function downloadPem(content: string, filename: string) {
  const blob = new Blob([content], { type: "application/x-pem-file" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ===========================================================================
// 1. Token / 随机密钥生成器
// ===========================================================================

export function TokenGenPanel({ onNotify }: NotifyProps) {
  const [length, setLength] = useState(32);
  const [count, setCount] = useState(1);
  const [upper, setUpper] = useState(true);
  const [lower, setLower] = useState(true);
  const [digits, setDigits] = useState(true);
  const [symbols, setSymbols] = useState(false);
  const [results, setResults] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const generateTokens = async () => {
    setError(null);
    try {
      const list = await oxiBridge.toolboxGeneratePasswords({
        length,
        count,
        uppercase: upper,
        lowercase: lower,
        digits,
        symbols,
      });
      setResults(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const generateUuids = async () => {
    setError(null);
    try {
      const list = await oxiBridge.toolboxGenerateUuids(Math.min(Math.max(count, 1), 10));
      setResults(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <KeyRound className="h-6 w-6 text-accent" />
          Token / 随机密钥生成器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">基于操作系统密码学安全随机源生成高强度 Token、密码与 UUID v4。</p>
      </div>

      <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void generateTokens()}
            className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
          >
            生成 Token
          </button>
          <button
            type="button"
            onClick={() => void generateUuids()}
            className="rounded-lg border border-slate-700 bg-panel px-4 py-2 text-sm font-medium text-slate-200 hover:bg-elevated"
          >
            生成 UUID v4
          </button>
          <button
            type="button"
            disabled={results.length === 0}
            onClick={() => void copyHelper(results.join("\n"), "生成结果", onNotify)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-45"
          >
            <Copy className="h-3.5 w-3.5" />
            复制
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-sm text-slate-300">
          <label className="flex items-center gap-2">
            <span className="text-slate-400">长度</span>
            <input
              type="number"
              min={6}
              max={128}
              value={length}
              onChange={(e) => setLength(Math.max(6, Math.min(128, Number(e.target.value) || 32)))}
              className="w-20 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-slate-100 outline-none focus:border-accent"
            />
          </label>
          <label className="flex items-center gap-2">
            <span className="text-slate-400">数量</span>
            <input
              type="number"
              min={1}
              max={20}
              value={count}
              onChange={(e) => setCount(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
              className="w-16 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 font-mono text-slate-100 outline-none focus:border-accent"
            />
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={upper} onChange={(e) => setUpper(e.target.checked)} className="accent-accent" />
            大写 A-Z
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={lower} onChange={(e) => setLower(e.target.checked)} className="accent-accent" />
            小写 a-z
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={digits} onChange={(e) => setDigits(e.target.checked)} className="accent-accent" />
            数字 0-9
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={symbols} onChange={(e) => setSymbols(e.target.checked)} className="accent-accent" />
            符号
          </label>
        </div>

        {error && (
          <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-sm text-red-500">
            {error}
          </div>
        )}

        <div className="space-y-2">
          {results.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 px-4 py-8 text-center text-sm text-slate-500">
              点击上方「生成 Token」或「生成 UUID v4」开始生成
            </div>
          ) : (
            results.map((item, idx) => (
              <button
                key={`${idx}-${item}`}
                type="button"
                onClick={() => void copyHelper(item, "随机值", onNotify)}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-800 bg-code px-4 py-2.5 text-left font-mono text-sm text-slate-100 hover:border-accent-border"
              >
                <span className="break-all">{item}</span>
                <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 2. 文本 Hash 摘要计算（SHA-1 / SHA-256 / SHA-384 / SHA-512）
// ===========================================================================

export function TextHashPanel({ onNotify }: NotifyProps) {
  const [text, setText] = useState("hello oxihelm");
  const [upper, setUpper] = useState(false);
  const [digest, setDigest] = useState<{
    sha1: string;
    sha256: string;
    sha384: string;
    sha512: string;
    byteLen: number;
  } | null>(null);

  const compute = useCallback(async (val: string) => {
    try {
      const res = await oxiBridge.toolboxComputeHashes(val);
      let sha384 = res.sha384 ?? "";
      if (!sha384) {
        const local = await computeBrowserHashes(val);
        sha384 = local.sha384;
      }
      setDigest({
        sha1: res.sha1,
        sha256: res.sha256,
        sha384,
        sha512: res.sha512,
        byteLen: res.byteLen,
      });
    } catch {
      const local = await computeBrowserHashes(val);
      setDigest(local);
    }
  }, []);

  useEffect(() => {
    if (!text) {
      setDigest(null);
      return;
    }
    void compute(text);
  }, [text, compute]);

  const fmt = (s: string) => (upper ? s.toUpperCase() : s.toLowerCase());

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Hash className="h-6 w-6 text-accent" />
          文本 Hash 摘要计算
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">支持 SHA-1 / SHA-256 / SHA-384 / SHA-512 实时本地摘要计算。</p>
      </div>

      <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5">
        <textarea
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="输入文本实时计算..."
          className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void compute(text)}
              className="rounded-lg bg-accent px-4 py-1.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
            >
              计算摘要
            </button>
            <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
              <input type="checkbox" checked={upper} onChange={(e) => setUpper(e.target.checked)} className="accent-accent" />
              大写输出
            </label>
          </div>
          {digest && <span className="text-slate-500">UTF-8 长度：{digest.byteLen} 字节</span>}
        </div>

        {digest && (
          <div className="space-y-2.5 pt-1">
            {(
              [
                ["SHA-1", digest.sha1],
                ["SHA-256", digest.sha256],
                ["SHA-384", digest.sha384],
                ["SHA-512", digest.sha512],
              ] as const
            ).map(([label, raw]) => {
              const val = fmt(raw);
              return (
                <div key={label} className="space-y-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-bold text-slate-300">{label}</span>
                    <button
                      type="button"
                      onClick={() => void copyHelper(val, ` ${label}`, onNotify)}
                      className="text-xs text-slate-400 hover:text-accent"
                    >
                      复制
                    </button>
                  </div>
                  <div className="break-all rounded-lg border border-slate-800 bg-code px-3 py-2 font-mono text-xs text-slate-200">
                    {val}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ===========================================================================
// 3. AES-256-GCM 文本加解密
// ===========================================================================

export function AesCryptoPanel({ onNotify }: NotifyProps) {
  const [passphrase, setPassphrase] = useState("oxihelm-secret-key");
  const [plain, setPlain] = useState("敏感配置内容");
  const [cipher, setCipher] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const encrypt = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await aesGcmEncrypt(plain, passphrase);
      setCipher(out);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const decrypt = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await aesGcmDecrypt(cipher, passphrase);
      setPlain(out);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Lock className="h-6 w-6 text-accent" />
          AES-256-GCM 文本加解密
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">基于 WebCrypto PBKDF2-SHA256 + AES-256-GCM 纯本地运行，密钥绝不出本机。</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder="输入加解密密钥..."
          className="min-w-60 flex-1 rounded-xl border border-slate-700 bg-surface px-3.5 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => void encrypt()}
          className="rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          加密 →
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void decrypt()}
          className="rounded-xl border border-slate-700 bg-surface px-4 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-50"
        >
          ← 解密
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">明文</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{plain.length} 字符</span>
              <button
                type="button"
                onClick={() => void copyHelper(plain, "明文", onNotify)}
                className="text-xs text-slate-400 hover:text-accent"
              >
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="AES 明文"
            rows={9}
            value={plain}
            onChange={(e) => setPlain(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>

        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">Base64 密文</span>
            <div className="flex items-center gap-2 text-slate-500">
              <span>{cipher.length} 字符</span>
              <button
                type="button"
                disabled={!cipher}
                onClick={() => void copyHelper(cipher, " Base64 密文", onNotify)}
                className="text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                复制
              </button>
            </div>
          </div>
          <textarea
            aria-label="Base64 密文"
            rows={9}
            value={cipher}
            onChange={(e) => setCipher(e.target.value)}
            placeholder="输入 Base64 密文"
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
          />
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// 4. RSA 密钥对生成
// ===========================================================================

export function RsaKeyGenPanel({ onNotify }: NotifyProps) {
  const [bits, setBits] = useState<2048 | 4096>(2048);
  const [publicPem, setPublicPem] = useState("");
  const [privatePem, setPrivatePem] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const pair = await generateRsaKeyPairPem(bits);
      setPublicPem(pair.publicPem);
      setPrivatePem(pair.privatePem);
      onNotify(`已生成 ${bits} bit RSA 密钥对`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <ShieldCheck className="h-6 w-6 text-accent" />
          RSA 密钥对生成
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">纯本地 WebCrypto 生成标准 SPKI 公钥与 PKCS#8 私钥 PEM，支持一键下载。</p>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm text-slate-200">
        <label className="flex cursor-pointer items-center gap-1.5">
          <input type="radio" name="rsa-bits" checked={bits === 2048} onChange={() => setBits(2048)} />
          2048 bit
        </label>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input type="radio" name="rsa-bits" checked={bits === 4096} onChange={() => setBits(4096)} />
          4096 bit
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => void generate()}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          {busy ? "生成中..." : "生成密钥对"}
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">公钥 (SPKI PEM)</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!publicPem}
                onClick={() => void copyHelper(publicPem, "公钥 PEM", onNotify)}
                className="text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                复制
              </button>
              <button
                type="button"
                disabled={!publicPem}
                onClick={() => downloadPem(publicPem, "public_key.pem")}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                <Download className="h-3 w-3" />
                下载
              </button>
            </div>
          </div>
          <textarea
            readOnly
            rows={11}
            value={publicPem}
            placeholder="点击「生成密钥对」输出公钥..."
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs text-slate-100 outline-none"
          />
        </div>

        <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4">
          <div className="flex items-center justify-between text-sm">
            <span className="font-bold text-slate-200">私钥 (PKCS#8 PEM)</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!privatePem}
                onClick={() => void copyHelper(privatePem, "私钥 PEM", onNotify)}
                className="text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                复制
              </button>
              <button
                type="button"
                disabled={!privatePem}
                onClick={() => downloadPem(privatePem, "private_key.pem")}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-accent disabled:opacity-45"
              >
                <Download className="h-3 w-3" />
                下载
              </button>
            </div>
          </div>
          <textarea
            readOnly
            rows={11}
            value={privatePem}
            placeholder="点击「生成密钥对」输出私钥..."
            className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs text-slate-100 outline-none"
          />
        </div>
      </div>
    </div>
  );
}
