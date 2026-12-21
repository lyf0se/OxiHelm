import { useCallback, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Copy, Download, Minus, Plus, QrCode, RefreshCw } from "lucide-react";

type QrMode = "text" | "url" | "wifi" | "vcard" | "batch";
type QrEcc = "L" | "M" | "Q" | "H";
type QrFormat = "png" | "svg";

interface BatchQrItem {
  id: string;
  text: string;
  dataUrl: string;
  format: QrFormat;
}

const QR_MODES: { id: QrMode; label: string }[] = [
  { id: "text", label: "文本" },
  { id: "url", label: "网址" },
  { id: "wifi", label: "Wi-Fi" },
  { id: "vcard", label: "名片" },
  { id: "batch", label: "批量生码" },
];

const QR_SIZES = [200, 300, 400, 512];

interface QrCodePanelProps {
  onNotify: (msg: string) => void;
}

function escapeWifiField(val: string): string {
  return val.replace(/([\\;,:"])/g, "\\$1");
}

function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

async function renderQrDataUrl(
  content: string,
  size: number,
  ecc: QrEcc,
  format: QrFormat,
  margin: number,
): Promise<{ dataUrl: string; actualFormat: QrFormat }> {
  if (format === "svg") {
    const svg = await QRCode.toString(content, {
      type: "svg",
      width: size,
      errorCorrectionLevel: ecc,
      margin,
    });
    return { dataUrl: svgToDataUrl(svg), actualFormat: "svg" };
  }
  try {
    const pngUrl = await QRCode.toDataURL(content, {
      width: size,
      errorCorrectionLevel: ecc,
      margin,
    });
    return { dataUrl: pngUrl, actualFormat: "png" };
  } catch {
    // 兼容无 Canvas 2D 上下文环境（如测试沙箱），自动回退为矢量 SVG Data URL
    const svg = await QRCode.toString(content, {
      type: "svg",
      width: size,
      errorCorrectionLevel: ecc,
      margin,
    });
    return { dataUrl: svgToDataUrl(svg), actualFormat: "svg" };
  }
}

function triggerDownload(dataUrl: string, filename: string) {
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * 纯本地离线二维码生成面板（基于 qrcode npm 引擎，零外部 API Key、零数据上传）。
 */
export function QrCodePanel({ onNotify }: QrCodePanelProps) {
  const [size, setSize] = useState(400);
  const [ecc, setEcc] = useState<QrEcc>("M");
  const [format, setFormat] = useState<QrFormat>("png");
  const [margin, setMargin] = useState(2);
  const [mode, setMode] = useState<QrMode>("text");

  // 各类输入状态
  const [textVal, setTextVal] = useState("");
  const [urlVal, setUrlVal] = useState("https://github.com/lyf0se/OxiHelm");
  const [wifiSsid, setWifiSsid] = useState("");
  const [wifiPass, setWifiPass] = useState("");
  const [wifiAuth, setWifiAuth] = useState<"WPA" | "WEP" | "nopass">("WPA");
  const [wifiHidden, setWifiHidden] = useState(false);

  const [vcName, setVcName] = useState("");
  const [vcPhone, setVcPhone] = useState("");
  const [vcEmail, setVcEmail] = useState("");
  const [vcOrg, setVcOrg] = useState("");
  const [vcUrl, setVcUrl] = useState("");

  const [batchInput, setBatchInput] = useState(
    "https://example.com/item-1\nhttps://example.com/item-2\nOxiHelm-Offline-QR",
  );

  // 预览状态
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewFormat, setPreviewFormat] = useState<QrFormat>("png");
  const [batchItems, setBatchItems] = useState<BatchQrItem[]>([]);
  const [qrError, setQrError] = useState<string | null>(null);

  const singlePayload = useMemo(() => {
    switch (mode) {
      case "text":
        return textVal.trim();
      case "url":
        return urlVal.trim();
      case "wifi": {
        const ssid = wifiSsid.trim();
        if (!ssid) return "";
        return `WIFI:T:${wifiAuth};S:${escapeWifiField(ssid)};P:${
          wifiAuth === "nopass" ? "" : escapeWifiField(wifiPass)
        };H:${wifiHidden ? "true" : "false"};;`;
      }
      case "vcard": {
        const name = vcName.trim();
        if (!name && !vcPhone.trim() && !vcEmail.trim()) return "";
        const lines = ["BEGIN:VCARD", "VERSION:3.0", `FN:${name}`, `N:${name};;;;`];
        if (vcOrg.trim()) lines.push(`ORG:${vcOrg.trim()}`);
        if (vcPhone.trim()) lines.push(`TEL:${vcPhone.trim()}`);
        if (vcEmail.trim()) lines.push(`EMAIL:${vcEmail.trim()}`);
        if (vcUrl.trim()) lines.push(`URL:${vcUrl.trim()}`);
        lines.push("END:VCARD");
        return lines.join("\n");
      }
      default:
        return "";
    }
  }, [mode, textVal, urlVal, wifiSsid, wifiPass, wifiAuth, wifiHidden, vcName, vcPhone, vcEmail, vcOrg, vcUrl]);

  const generatePreview = useCallback(async () => {
    setQrError(null);
    if (mode === "batch") {
      const lines = batchInput
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 20);
      if (lines.length === 0) {
        setBatchItems([]);
        return;
      }
      try {
        const results = await Promise.all(
          lines.map(async (text, idx) => {
            const rendered = await renderQrDataUrl(text, Math.min(size, 256), ecc, format, margin);
            return {
              id: `${idx}-${text}`,
              text,
              dataUrl: rendered.dataUrl,
              format: rendered.actualFormat,
            };
          }),
        );
        setBatchItems(results);
      } catch (err) {
        setQrError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!singlePayload) {
      setPreviewUrl(null);
      return;
    }
    try {
      const rendered = await renderQrDataUrl(singlePayload, size, ecc, format, margin);
      setPreviewUrl(rendered.dataUrl);
      setPreviewFormat(rendered.actualFormat);
    } catch (err) {
      setPreviewUrl(null);
      setQrError(err instanceof Error ? err.message : String(err));
    }
  }, [mode, batchInput, singlePayload, size, ecc, format, margin]);

  useEffect(() => {
    void generatePreview();
  }, [generatePreview]);

  const copyPayload = async () => {
    if (!singlePayload) return;
    try {
      await navigator.clipboard.writeText(singlePayload);
      onNotify("已复制二维码内容");
    } catch {
      onNotify("复制失败，请手动复制");
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">二维码</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          纯本地离线生成文本、网址、Wi-Fi、名片与批量二维码，支持 PNG / SVG 导出。
        </p>
      </div>

      {/* 纯本地安全声明条 */}
      <div className="rounded-xl border border-slate-800 bg-panel px-4 py-2.5 text-sm text-slate-400">
        本工具采用纯本地离线二维码引擎，所有文本、密码与名片信息均在本机实时编码，无需任何 API Key，绝不上传至第三方服务器。
      </div>

      {/* 参数条 */}
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-800 bg-surface px-4 py-3 text-sm text-slate-400">
        <label className="flex items-center gap-2">
          <span>尺寸</span>
          <select
            aria-label="二维码尺寸"
            value={size}
            onChange={(e) => setSize(Number(e.target.value))}
            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
          >
            {QR_SIZES.map((s) => (
              <option key={s} value={s}>
                {s} px
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-2">
          <span>纠错</span>
          <select
            aria-label="二维码纠错等级"
            value={ecc}
            onChange={(e) => setEcc(e.target.value as QrEcc)}
            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
          >
            <option value="L">L (7%)</option>
            <option value="M">M (15%)</option>
            <option value="Q">Q (25%)</option>
            <option value="H">H (30%)</option>
          </select>
        </label>

        <label className="flex items-center gap-2">
          <span>格式</span>
          <select
            aria-label="二维码格式"
            value={format}
            onChange={(e) => setFormat(e.target.value as QrFormat)}
            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
          >
            <option value="png">PNG</option>
            <option value="svg">SVG</option>
          </select>
        </label>

        <div className="flex items-center gap-2">
          <span>边框</span>
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700 bg-panel">
            <button
              type="button"
              aria-label="减少边框"
              onClick={() => setMargin((m) => Math.max(0, m - 1))}
              className="px-2 py-1.5 text-slate-300 hover:bg-elevated"
            >
              <Minus className="h-3 w-3" />
            </button>
            <input
              type="number"
              aria-label="边框宽度"
              min={0}
              max={8}
              value={margin}
              onChange={(e) => setMargin(Math.max(0, Math.min(8, Number(e.target.value) || 0)))}
              className="w-10 border-x border-slate-800 bg-transparent py-1 text-center font-mono text-sm text-slate-100 outline-none"
            />
            <button
              type="button"
              aria-label="增加边框"
              onClick={() => setMargin((m) => Math.min(8, m + 1))}
              className="px-2 py-1.5 text-slate-300 hover:bg-elevated"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {/* 模式切换胶囊 */}
      <div className="flex flex-wrap items-center gap-2">
        {QR_MODES.map((m) => {
          const active = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium transition ${
                active
                  ? "bg-accent text-accent-fg shadow-xs"
                  : "border border-slate-800 bg-surface text-slate-300 hover:border-accent-border hover:text-slate-100"
              }`}
            >
              {m.label}
            </button>
          );
        })}
      </div>

      {qrError && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          二维码生成失败：{qrError}
        </div>
      )}

      {mode === "batch" ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 lg:col-span-5">
            <div className="text-base font-bold text-slate-100">批量内容（每行一条，最多 20 条）</div>
            <textarea
              rows={9}
              value={batchInput}
              onChange={(e) => setBatchInput(e.target.value)}
              placeholder="每行输入一段文本或 URL..."
              className="w-full resize-none rounded-xl border border-slate-700 bg-panel p-3 font-mono text-sm text-slate-100 outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={() => void generatePreview()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新批量预览
            </button>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-surface p-5 lg:col-span-7">
            <div className="mb-3 flex items-center justify-between text-sm text-slate-400">
              <span className="font-bold text-slate-100">批量预览（{batchItems.length} 个）</span>
              <span>点击单个卡片下载</span>
            </div>
            {batchItems.length === 0 ? (
              <div className="flex h-60 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/35 text-sm text-slate-500">
                <QrCode className="h-8 w-8 text-slate-400" />
                <span>在左侧输入多行内容后自动生码</span>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {batchItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex flex-col items-center gap-2 rounded-xl border border-slate-800 bg-panel p-3"
                  >
                    <div className="rounded-lg bg-white p-1.5">
                      <img src={item.dataUrl} alt={`批量二维码 ${idx + 1}`} className="h-24 w-24 object-contain" />
                    </div>
                    <div className="w-full truncate text-center font-mono text-xs text-slate-300" title={item.text}>
                      {item.text}
                    </div>
                    <button
                      type="button"
                      onClick={() => triggerDownload(item.dataUrl, `oxihelm-qr-${idx + 1}.${item.format}`)}
                      className="inline-flex w-full items-center justify-center gap-1 rounded-md border border-slate-700 bg-surface py-1 text-xs text-slate-300 hover:border-accent-border hover:text-accent"
                    >
                      <Download className="h-3 w-3" />
                      下载
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* 左栏：内容表单 */}
          <div className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-800 bg-surface p-5 lg:col-span-7">
            <div className="space-y-3">
              {mode === "text" && (
                <>
                  <div className="text-base font-bold text-slate-100">文本内容</div>
                  <textarea
                    rows={8}
                    value={textVal}
                    onChange={(e) => setTextVal(e.target.value)}
                    placeholder="输入要写进二维码的文字，输入后右侧实时预览"
                    className="w-full resize-none rounded-xl border border-slate-700 bg-panel p-3 text-sm text-slate-100 outline-none focus:border-accent"
                  />
                </>
              )}

              {mode === "url" && (
                <>
                  <div className="text-base font-bold text-slate-100">网址链接</div>
                  <input
                    type="text"
                    value={urlVal}
                    onChange={(e) => setUrlVal(e.target.value)}
                    placeholder="https://example.com"
                    className="w-full rounded-xl border border-slate-700 bg-panel px-3 py-2.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
                  />
                  <p className="text-xs text-slate-500">支持 HTTP / HTTPS / 自定义协议 Deep Link。</p>
                </>
              )}

              {mode === "wifi" && (
                <div className="space-y-3">
                  <div className="text-base font-bold text-slate-100">Wi-Fi 配网信息</div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      type="text"
                      value={wifiSsid}
                      onChange={(e) => setWifiSsid(e.target.value)}
                      placeholder="Wi-Fi 名称（SSID）"
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                    <select
                      aria-label="Wi-Fi 加密方式"
                      value={wifiAuth}
                      onChange={(e) => setWifiAuth(e.target.value as "WPA" | "WEP" | "nopass")}
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    >
                      <option value="WPA">WPA / WPA2 / WPA3</option>
                      <option value="WEP">WEP</option>
                      <option value="nopass">无密码开放网络</option>
                    </select>
                  </div>
                  {wifiAuth !== "nopass" && (
                    <input
                      type="text"
                      value={wifiPass}
                      onChange={(e) => setWifiPass(e.target.value)}
                      placeholder="Wi-Fi 密码（仅在本地生成，不会外传）"
                      className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
                    />
                  )}
                  <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-300">
                    <input
                      type="checkbox"
                      checked={wifiHidden}
                      onChange={(e) => setWifiHidden(e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    <span>隐藏网络（不广播 SSID）</span>
                  </label>
                </div>
              )}

              {mode === "vcard" && (
                <div className="space-y-3">
                  <div className="text-base font-bold text-slate-100">电子名片（vCard 3.0）</div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      type="text"
                      value={vcName}
                      onChange={(e) => setVcName(e.target.value)}
                      placeholder="姓名"
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                    <input
                      type="text"
                      value={vcPhone}
                      onChange={(e) => setVcPhone(e.target.value)}
                      placeholder="电话号码"
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                    <input
                      type="text"
                      value={vcEmail}
                      onChange={(e) => setVcEmail(e.target.value)}
                      placeholder="邮箱"
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                    <input
                      type="text"
                      value={vcOrg}
                      onChange={(e) => setVcOrg(e.target.value)}
                      placeholder="公司 / 团队"
                      className="rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none focus:border-accent"
                    />
                  </div>
                  <input
                    type="text"
                    value={vcUrl}
                    onChange={(e) => setVcUrl(e.target.value)}
                    placeholder="个人主页或公司网址（可选）"
                    className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-accent"
                  />
                </div>
              )}
            </div>

            <div className="space-y-2.5">
              <p className="text-xs text-slate-500">
                静态码：内容直接编码在点阵图案中，离线扫码即可读取。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void generatePreview()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新预览
                </button>
                <button
                  type="button"
                  disabled={!singlePayload}
                  onClick={() => void copyPayload()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-panel px-3 py-2 text-sm font-medium text-slate-200 hover:bg-elevated disabled:opacity-45"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制内容
                </button>
              </div>
            </div>
          </div>

          {/* 右栏：实时预览与下载 */}
          <div className="flex flex-col items-center justify-center gap-4 rounded-2xl border border-slate-800 bg-surface p-5 lg:col-span-5">
            {previewUrl ? (
              <>
                <div className="rounded-xl border border-slate-800 bg-white p-3 shadow-xs">
                  <img
                    src={previewUrl}
                    alt="离线二维码预览"
                    className="h-56 w-56 object-contain"
                  />
                </div>
                <div className="text-xs text-slate-500">
                  {size} px · 纠错 {ecc} · 边距 {margin} · {previewFormat.toUpperCase()}
                </div>
                <button
                  type="button"
                  onClick={() => triggerDownload(previewUrl, `oxihelm-qrcode.${previewFormat}`)}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载 {previewFormat.toUpperCase()}
                </button>
              </>
            ) : (
              <div className="flex h-72 w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/35 text-sm text-slate-500">
                <QrCode className="h-8 w-8 text-slate-400" />
                <span>生成后在这里预览和下载</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
