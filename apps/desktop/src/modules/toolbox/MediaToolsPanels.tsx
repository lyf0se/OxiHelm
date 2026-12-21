import { useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { Download, Eraser, ImageDown, Upload, Wifi } from "lucide-react";
import { removeImageBackgroundPixels } from "../../lib/toolboxUtils";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function triggerDownload(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// ===========================================================================
// 1. 纯本地图片压缩
// ===========================================================================

export function ImageCompressPanel() {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [srcUrl, setSrcUrl] = useState<string | null>(null);
  const [srcName, setSrcName] = useState("image");
  const [srcSize, setSrcSize] = useState(0);
  const [format, setFormat] = useState<"image/jpeg" | "image/webp" | "image/png">("image/jpeg");
  const [quality, setQuality] = useState(75);
  const [maxWidth, setMaxWidth] = useState(1920);
  const [outUrl, setOutUrl] = useState<string | null>(null);
  const [outSize, setOutSize] = useState(0);
  const [outDim, setOutDim] = useState("");

  const loadFile = (file: File) => {
    setSrcName(file.name.replace(/\.[^.]+$/, ""));
    setSrcSize(file.size);
    const reader = new FileReader();
    reader.onload = () => setSrcUrl(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  };

  useEffect(() => {
    if (!srcUrl) return;
    const img = new Image();
    img.onload = () => {
      const scale = img.width > maxWidth ? maxWidth / img.width : 1;
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      if (format === "image/jpeg") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL(format, quality / 100);
      setOutUrl(dataUrl);
      const base64Len = dataUrl.length - (dataUrl.indexOf(",") + 1);
      setOutSize(Math.round((base64Len * 3) / 4));
      setOutDim(`${w} × ${h}`);
    };
    img.src = srcUrl;
  }, [srcUrl, format, quality, maxWidth]);

  const ext = format === "image/png" ? "png" : format === "image/webp" ? "webp" : "jpg";
  const ratio = srcSize > 0 && outSize > 0 ? Math.round((1 - outSize / srcSize) * 100) : 0;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <ImageDown className="h-6 w-6 text-accent" />
          压缩图片
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">缩小尺寸并转成 JPG / WebP / PNG。质量越低，文件越小；纯本地 Canvas 处理。</p>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) loadFile(f);
        }}
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (f) loadFile(f);
        }}
        className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface px-6 py-8 text-sm text-slate-400 hover:border-accent hover:text-slate-200"
      >
        <Upload className="h-6 w-6 text-accent/80" />
        <span>点击选择图片，或拖到这里</span>
      </button>

      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-800 bg-surface px-4 py-3 text-sm text-slate-300">
        <label className="flex items-center gap-2">
          格式
          <select
            value={format}
            onChange={(e) => setFormat(e.target.value as "image/jpeg" | "image/webp" | "image/png")}
            className="rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-slate-100"
          >
            <option value="image/jpeg">JPG</option>
            <option value="image/webp">WebP</option>
            <option value="image/png">PNG</option>
          </select>
        </label>
        <label className="flex items-center gap-2">
          质量 {quality}%
          <input
            type="range"
            min={10}
            max={100}
            value={quality}
            onChange={(e) => setQuality(Number(e.target.value))}
          />
        </label>
        <label className="flex items-center gap-2">
          最大宽
          <input
            type="number"
            min={100}
            max={8000}
            value={maxWidth}
            onChange={(e) => setMaxWidth(Math.max(100, Number(e.target.value) || 1920))}
            className="w-20 rounded-lg border border-slate-700 bg-panel px-2 py-1 font-mono text-slate-100"
          />
          px
        </label>
      </div>

      {outUrl && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4 text-sm">
            <div className="font-bold text-slate-200">原图（{formatBytes(srcSize)}）</div>
            {srcUrl && <img src={srcUrl} alt="原图预览" className="max-h-64 w-full rounded-lg bg-panel object-contain" />}
          </div>
          <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-200">
                压缩后（{formatBytes(outSize)} · {outDim} · 压缩率 {ratio}%）
              </span>
              <button
                type="button"
                onClick={() => triggerDownload(outUrl, `${srcName}-compressed.${ext}`)}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 font-semibold text-accent-fg"
              >
                <Download className="h-3.5 w-3.5" />
                下载
              </button>
            </div>
            <img src={outUrl} alt="压缩结果预览" className="max-h-64 w-full rounded-lg bg-panel object-contain" />
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 2. 纯本地边缘连通域去背景抠图
// ===========================================================================

const BG_SWATCHES: { label: string; color: string | null }[] = [
  { label: "透明", color: null },
  { label: "白色", color: "#FFFFFF" },
  { label: "证件红", color: "#D9383A" },
  { label: "证件蓝", color: "#438EDB" },
];

export function ImageBgRemovePanel() {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [srcUrl, setSrcUrl] = useState<string | null>(null);
  const [srcName, setSrcName] = useState("cutout");
  const [bgRgb, setBgRgb] = useState<[number, number, number]>([255, 255, 255]);
  const [tolerance, setTolerance] = useState(22);
  const [feather, setFeather] = useState(2);
  const [autoCrop, setAutoCrop] = useState(false);
  const [fillColor, setFillColor] = useState<string | null>(null);
  const [outUrl, setOutUrl] = useState<string | null>(null);
  const [removedPct, setRemovedPct] = useState(0);

  const loadFile = (file: File) => {
    setSrcName(file.name.replace(/\.[^.]+$/, ""));
    const reader = new FileReader();
    reader.onload = () => setSrcUrl(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  };

  useEffect(() => {
    if (!srcUrl) return;
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, img.width, img.height);
      const res = removeImageBackgroundPixels(imageData.data, img.width, img.height, {
        bgRgb,
        tolerance,
        feather,
        autoCrop,
        fillColor,
      });
      const outCanvas = document.createElement("canvas");
      outCanvas.width = res.width;
      outCanvas.height = res.height;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) return;
      const nextImg = outCtx.createImageData(res.width, res.height);
      nextImg.data.set(res.pixels);
      outCtx.putImageData(nextImg, 0, 0);
      setOutUrl(outCanvas.toDataURL("image/png"));
      setRemovedPct(Math.round(res.removedRatio * 100));
    };
    img.src = srcUrl;
  }, [srcUrl, bgRgb, tolerance, feather, autoCrop, fillColor]);

  const sampleOriginColor = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!srcUrl) return;
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const img = new Image();
    img.onload = () => {
      const x = Math.max(0, Math.min(img.width - 1, Math.round(((e.clientX - rect.left) / rect.width) * img.width)));
      const y = Math.max(0, Math.min(img.height - 1, Math.round(((e.clientY - rect.top) / rect.height) * img.height)));
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(x, y, 1, 1).data;
      setBgRgb([d[0], d[1], d[2]]);
    };
    img.src = srcUrl;
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Eraser className="h-6 w-6 text-accent" />
          去背景
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">
          默认采用边缘连通抠图，自动保护人物白色衣服与眼白不被误删，支持柔化去白边、自动裁切与换底色。
        </p>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) loadFile(f);
        }}
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (f) loadFile(f);
        }}
        className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-surface px-6 py-8 text-sm text-slate-400 hover:border-accent hover:text-slate-200"
      >
        <Upload className="h-6 w-6 text-accent/80" />
        <span>点击选择图片，或拖到这里</span>
      </button>

      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-800 bg-surface px-4 py-3 text-sm text-slate-300">
        <label className="flex items-center gap-2">
          容差 {tolerance}
          <input type="range" min={5} max={80} value={tolerance} onChange={(e) => setTolerance(Number(e.target.value))} />
        </label>
        <label className="flex items-center gap-2">
          边缘柔化 {feather}
          <input type="range" min={0} max={5} value={feather} onChange={(e) => setFeather(Number(e.target.value))} />
        </label>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input type="checkbox" checked={autoCrop} onChange={(e) => setAutoCrop(e.target.checked)} className="accent-accent" />
          自动裁切
        </label>
        <div className="flex items-center gap-1.5">
          <span>底色：</span>
          {BG_SWATCHES.map((sw) => (
            <button
              key={sw.label}
              type="button"
              onClick={() => setFillColor(sw.color)}
              className={`rounded-md border px-2 py-0.5 text-xs ${
                fillColor === sw.color
                  ? "border-accent-border bg-accent-soft font-semibold text-accent"
                  : "border-slate-700 bg-panel text-slate-300"
              }`}
            >
              {sw.label}
            </button>
          ))}
        </div>
      </div>

      {outUrl && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-200">原图（点击可吸取背景色）</span>
              <span
                className="h-4 w-4 rounded border border-slate-700"
                style={{ backgroundColor: `rgb(${bgRgb[0]},${bgRgb[1]},${bgRgb[2]})` }}
              />
            </div>
            {srcUrl && (
              <img
                src={srcUrl}
                alt="抠图原图"
                onClick={sampleOriginColor}
                className="max-h-64 w-full cursor-crosshair rounded-lg bg-panel object-contain"
              />
            )}
          </div>
          <div className="space-y-2 rounded-2xl border border-slate-800 bg-surface p-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-200">抠图结果（已移除约 {removedPct}% 像素）</span>
              <button
                type="button"
                onClick={() => triggerDownload(outUrl, `${srcName}-nobg.png`)}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 font-semibold text-accent-fg"
              >
                <Download className="h-3.5 w-3.5" />
                下载 PNG
              </button>
            </div>
            <img
              src={outUrl}
              alt="抠图结果预览"
              className="max-h-64 w-full rounded-lg border border-slate-800 object-contain"
              style={{
                backgroundImage:
                  "linear-gradient(45deg,#e2e8f0 25%,transparent 25%),linear-gradient(-45deg,#e2e8f0 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#e2e8f0 75%),linear-gradient(-45deg,transparent 75%,#e2e8f0 75%)",
                backgroundSize: "16px 16px",
                backgroundPosition: "0 0,0 8px,8px -8px,-8px 0",
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// 3. Wi-Fi 二维码生成器（纯本地 qrcode）
// ===========================================================================

function escapeWifi(val: string): string {
  return val.replace(/([\\;,:"])/g, "\\$1");
}

export function WifiQrPanel() {
  const [ssid, setSsid] = useState("");
  const [password, setPassword] = useState("");
  const [auth, setAuth] = useState<"WPA" | "WEP" | "nopass">("WPA");
  const [hidden, setHidden] = useState(false);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrSvgUrl, setQrSvgUrl] = useState<string | null>(null);

  const payload = useMemo(() => {
    const name = ssid.trim();
    if (!name) return "";
    return `WIFI:T:${auth};S:${escapeWifi(name)};P:${auth === "nopass" ? "" : escapeWifi(password)};H:${hidden ? "true" : "false"};;`;
  }, [ssid, password, auth, hidden]);

  useEffect(() => {
    if (!payload) {
      setQrUrl(null);
      setQrSvgUrl(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const svg = await QRCode.toString(payload, { type: "svg", width: 280, margin: 2 });
        const svgData = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        if (!cancelled) {
          setQrSvgUrl(svgData);
          setQrUrl(svgData);
        }
        try {
          const png = await QRCode.toDataURL(payload, { width: 320, margin: 2 });
          if (!cancelled) setQrUrl(png);
        } catch {
          // 测试环境无 Canvas 时保留 SVG 预览
        }
      } catch {
        if (!cancelled) {
          setQrUrl(null);
          setQrSvgUrl(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [payload]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Wifi className="h-6 w-6 text-accent" />
          Wi-Fi 二维码生成器
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">手机扫码即可直接连接该 Wi-Fi，所有密码仅在本机离线编码。</p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-3 rounded-2xl border border-slate-800 bg-surface p-5 text-sm lg:col-span-7">
          <div className="space-y-1.5">
            <label className="font-bold text-slate-200">Wi-Fi 名称 (SSID)</label>
            <input
              type="text"
              value={ssid}
              onChange={(e) => setSsid(e.target.value)}
              placeholder="例如 MyWiFi"
              className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 text-slate-100 outline-none focus:border-accent"
            />
          </div>

          {auth !== "nopass" && (
            <div className="space-y-1.5">
              <label className="font-bold text-slate-200">密码</label>
              <input
                type="text"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入 Wi-Fi 密码（仅本地生成）"
                className="w-full rounded-lg border border-slate-700 bg-panel px-3 py-2 font-mono text-slate-100 outline-none focus:border-accent"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <div className="font-bold text-slate-200">加密方式</div>
            <div className="flex flex-wrap gap-4 text-slate-300">
              {(
                [
                  ["WPA", "WPA/WPA2"],
                  ["WEP", "WEP"],
                  ["nopass", "无密码"],
                ] as const
              ).map(([val, label]) => (
                <label key={val} className="flex cursor-pointer items-center gap-1.5">
                  <input type="radio" name="wifi-auth" checked={auth === val} onChange={() => setAuth(val)} />
                  {label}
                </label>
              ))}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-slate-300">
            <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} className="accent-accent" />
            隐藏网络
          </label>
        </div>

        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-slate-800 bg-surface p-5 lg:col-span-5">
          {qrUrl ? (
            <>
              <div className="rounded-xl border border-slate-800 bg-white p-3">
                <img src={qrUrl} alt="Wi-Fi 二维码预览" className="h-48 w-48 object-contain" />
              </div>
              <div className="flex gap-2 text-sm">
                <button
                  type="button"
                  onClick={() => triggerDownload(qrUrl, "wifi-qrcode.png")}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent px-3.5 py-1.5 font-semibold text-accent-fg"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载 PNG
                </button>
                {qrSvgUrl && (
                  <button
                    type="button"
                    onClick={() => triggerDownload(qrSvgUrl, "wifi-qrcode.svg")}
                    className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-slate-200"
                  >
                    导出 SVG
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="flex h-56 w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/35 text-sm text-slate-500">
              <Wifi className="h-8 w-8 text-slate-400" />
              <span>输入 Wi-Fi 名称后自动生成二维码</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
