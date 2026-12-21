/**
 * 工具箱纯本地离线算法库：Cron 解析、LCS 行级 Diff、WebCrypto AES-256-GCM / RSA / 多算法哈希、
 * 安全 Markdown 结构化解析与边缘 BFS 连通域抠图。
 */

/** 获取当前运行时可用的 SubtleCrypto（兼容桌面 WebView 与 Node/jsdom 测试环境）。 */
export function getSubtleCrypto(): SubtleCrypto {
  const subtle =
    (typeof globalThis !== "undefined" ? globalThis.crypto?.subtle : undefined) ??
    (typeof window !== "undefined" ? window.crypto?.subtle : undefined);
  if (!subtle) {
    throw new Error("当前环境不支持 WebCrypto 加密 API");
  }
  return subtle;
}

function getCryptoRandomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(length);
  const out = new Uint8Array(buf);
  const c =
    (typeof globalThis !== "undefined" ? globalThis.crypto : undefined) ??
    (typeof window !== "undefined" ? window.crypto : undefined);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(out);
  } else {
    for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const cleaned = b64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

function toHexLower(buf: ArrayBuffer): string {
  const view = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, "0");
  }
  return out;
}

// ===========================================================================
// 1. 标准 5 段 Cron 表达式解析器（分 时 日 月 周）
// ===========================================================================

export interface CronParseResult {
  fields: { label: string; raw: string; summary: string }[];
  nextRuns: Date[];
}

function parseCronField(raw: string, min: number, max: number, normalizeSeven = false): Set<number> {
  const set = new Set<number>();
  const parts = raw.split(",").map((s) => s.trim());
  for (const part of parts) {
    if (!part) throw new Error(`存在空的 Cron 子项：${raw}`);
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) {
      throw new Error(`无效步长：${part}`);
    }

    let start = min;
    let end = max;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [aStr, bStr] = rangePart.split("-");
      let a = Number(aStr);
      let b = Number(bStr);
      if (normalizeSeven) {
        if (a === 7) a = 0;
        if (b === 7) b = 0;
      }
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
        throw new Error(`范围超出 [${min}-${max}]：${part}`);
      }
      start = a;
      end = b;
    } else {
      let val = Number(rangePart);
      if (normalizeSeven && val === 7) val = 0;
      if (!Number.isInteger(val) || val < min || val > max) {
        throw new Error(`数值超出 [${min}-${max}]：${part}`);
      }
      start = val;
      end = stepPart === undefined ? val : max;
    }

    for (let v = start; v <= end; v += step) {
      set.add(v);
    }
  }
  if (set.size === 0) throw new Error(`Cron 字段未命中任何取值：${raw}`);
  return set;
}

/** 解析标准 5 段 Cron 表达式并计算接下来 N 次触发时间。 */
export function parseCronExpression(
  expr: string,
  count = 10,
  fromDate = new Date(),
): CronParseResult {
  const tokens = expr.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 5) {
    throw new Error("请填写标准 5 段 Cron 表达式：分 时 日 月 周（例如 */15 * * * *）");
  }

  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = tokens;
  const minutes = parseCronField(minRaw, 0, 59);
  const hours = parseCronField(hourRaw, 0, 23);
  const doms = parseCronField(domRaw, 1, 31);
  const months = parseCronField(monRaw, 1, 12);
  const dows = parseCronField(dowRaw, 0, 6, true);

  const domWild = domRaw === "*";
  const dowWild = dowRaw === "*";

  const cursor = new Date(fromDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const nextRuns: Date[] = [];
  const maxYear = cursor.getFullYear() + 5;

  while (nextRuns.length < count && cursor.getFullYear() <= maxYear) {
    if (!months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const domMatch = doms.has(cursor.getDate());
    const dowMatch = dows.has(cursor.getDay());
    const dayOk =
      domWild || dowWild ? domMatch && dowMatch : domMatch || dowMatch;

    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    nextRuns.push(new Date(cursor.getTime()));
    cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
  }

  return {
    fields: [
      { label: "分", raw: minRaw, summary: minRaw === "*" ? "每分钟" : `取值 ${minRaw}` },
      { label: "时", raw: hourRaw, summary: hourRaw === "*" ? "每小时" : `取值 ${hourRaw}` },
      { label: "日", raw: domRaw, summary: domRaw === "*" ? "每日" : `每月第 ${domRaw} 日` },
      { label: "月", raw: monRaw, summary: monRaw === "*" ? "每月" : `第 ${monRaw} 月` },
      { label: "周", raw: dowRaw, summary: dowRaw === "*" ? "不限星期" : `星期 ${dowRaw}` },
    ],
    nextRuns,
  };
}

// ===========================================================================
// 2. LCS 行级文本 Diff 对比
// ===========================================================================

export interface DiffRow {
  type: "equal" | "add" | "remove";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffSummary {
  rows: DiffRow[];
  added: number;
  removed: number;
  unchanged: number;
}

/** 计算两段文本的行级 LCS 差异明细与增删统计。 */
export function computeLineDiff(
  oldText: string,
  newText: string,
  ignoreTrailingSpace = false,
): DiffSummary {
  const norm = (s: string) => (ignoreTrailingSpace ? s.replace(/\s+$/, "") : s);
  const a = oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").split("\n");
  const m = a.length;
  const n = b.length;

  // 超大文本回退为逐行对齐，避免 O(m*n) 内存暴涨
  if (m * n > 250_000) {
    const maxLen = Math.max(m, n);
    const rows: DiffRow[] = [];
    let added = 0;
    let removed = 0;
    let unchanged = 0;
    for (let i = 0; i < maxLen; i++) {
      const av = i < m ? a[i] : undefined;
      const bv = i < n ? b[i] : undefined;
      if (av !== undefined && bv !== undefined && norm(av) === norm(bv)) {
        rows.push({ type: "equal", oldLine: i + 1, newLine: i + 1, text: bv });
        unchanged++;
      } else {
        if (av !== undefined) {
          rows.push({ type: "remove", oldLine: i + 1, newLine: null, text: av });
          removed++;
        }
        if (bv !== undefined) {
          rows.push({ type: "add", oldLine: null, newLine: i + 1, text: bv });
          added++;
        }
      }
    }
    return { rows, added, removed, unchanged };
  }

  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (norm(a[i]) === norm(b[j])) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  let unchanged = 0;

  while (i < m && j < n) {
    if (norm(a[i]) === norm(b[j])) {
      rows.push({ type: "equal", oldLine: i + 1, newLine: j + 1, text: b[j] });
      unchanged++;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: "remove", oldLine: i + 1, newLine: null, text: a[i] });
      removed++;
      i++;
    } else {
      rows.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j] });
      added++;
      j++;
    }
  }
  while (i < m) {
    rows.push({ type: "remove", oldLine: i + 1, newLine: null, text: a[i] });
    removed++;
    i++;
  }
  while (j < n) {
    rows.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j] });
    added++;
    j++;
  }

  return { rows, added, removed, unchanged };
}

// ===========================================================================
// 3. WebCrypto AES-256-GCM / RSA-OAEP / 多算法哈希
// ===========================================================================

const AES_MAGIC = new Uint8Array([0x4f, 0x58, 0x41, 0x31]); // "OXA1"
const PBKDF2_ITERATIONS = 100_000;

async function deriveAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const raw = new TextEncoder().encode(passphrase);
  const keyMaterial = await subtle.importKey(
    "raw",
    toArrayBuffer(raw),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: toArrayBuffer(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** 使用 PBKDF2-SHA256 + AES-256-GCM 纯本地加密文本，输出 Base64 密文包。 */
export async function aesGcmEncrypt(plainText: string, passphrase: string): Promise<string> {
  if (!passphrase) throw new Error("请输入加密密钥");
  const subtle = getSubtleCrypto();
  const salt = getCryptoRandomBytes(16);
  const iv = getCryptoRandomBytes(12);
  const key = await deriveAesKey(passphrase, salt);
  const plainBytes = new TextEncoder().encode(plainText);
  const cipherBuf = await subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(plainBytes),
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const packed = new Uint8Array(AES_MAGIC.length + salt.length + iv.length + cipherBytes.length);
  packed.set(AES_MAGIC, 0);
  packed.set(salt, AES_MAGIC.length);
  packed.set(iv, AES_MAGIC.length + salt.length);
  packed.set(cipherBytes, AES_MAGIC.length + salt.length + iv.length);
  return bytesToBase64(packed);
}

/** 解密由 `aesGcmEncrypt` 生成的 Base64 密文包。 */
export async function aesGcmDecrypt(cipherB64: string, passphrase: string): Promise<string> {
  if (!passphrase) throw new Error("请输入解密密钥");
  if (!cipherB64.trim()) throw new Error("请输入 Base64 密文");
  const packed = base64ToBytes(cipherB64);
  const headerLen = AES_MAGIC.length + 16 + 12;
  if (packed.length <= headerLen) {
    throw new Error("密文长度不足或格式无效");
  }
  for (let i = 0; i < AES_MAGIC.length; i++) {
    if (packed[i] !== AES_MAGIC[i]) {
      throw new Error("密文格式不匹配（非 OxiHelm AES-256-GCM 密文包）");
    }
  }
  const salt = packed.slice(AES_MAGIC.length, AES_MAGIC.length + 16);
  const iv = packed.slice(AES_MAGIC.length + 16, headerLen);
  const ciphertext = packed.slice(headerLen);
  const key = await deriveAesKey(passphrase, salt);
  const subtle = getSubtleCrypto();
  try {
    const plainBuf = await subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(ciphertext),
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new Error("解密失败：密钥错误或密文已被篡改");
  }
}

function wrapPem(label: string, der: ArrayBuffer): string {
  const b64 = bytesToBase64(new Uint8Array(der));
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

/** 生成纯本地 RSA-OAEP 密钥对并导出为 SPKI 公钥与 PKCS#8 私钥 PEM。 */
export async function generateRsaKeyPairPem(
  modulusLength: 2048 | 4096 = 2048,
): Promise<{ publicPem: string; privatePem: string }> {
  const subtle = getSubtleCrypto();
  const keyPair = await subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  );
  const spki = await subtle.exportKey("spki", keyPair.publicKey);
  const pkcs8 = await subtle.exportKey("pkcs8", keyPair.privateKey);
  return {
    publicPem: wrapPem("PUBLIC KEY", spki),
    privatePem: wrapPem("PRIVATE KEY", pkcs8),
  };
}

/** 使用 WebCrypto 计算字节或文本的 SHA-1 / SHA-256 / SHA-384 / SHA-512 摘要。 */
export async function computeBrowserHashes(input: Uint8Array | string): Promise<{
  sha1: string;
  sha256: string;
  sha384: string;
  sha512: string;
  byteLen: number;
}> {
  const subtle = getSubtleCrypto();
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const buf = toArrayBuffer(bytes);
  const [d1, d256, d384, d512] = await Promise.all([
    subtle.digest("SHA-1", buf),
    subtle.digest("SHA-256", buf),
    subtle.digest("SHA-384", buf),
    subtle.digest("SHA-512", buf),
  ]);
  return {
    sha1: toHexLower(d1),
    sha256: toHexLower(d256),
    sha384: toHexLower(d384),
    sha512: toHexLower(d512),
    byteLen: bytes.byteLength,
  };
}

// ===========================================================================
// 4. 安全 Markdown 块级解析（供 React JSX 渲染，绝不使用 dangerouslySetInnerHTML）
// ===========================================================================

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "blockquote"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "hr" }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "paragraph"; text: string };

/** 将 Markdown 原文解析为安全的结构化块序列。 */
export function parseMarkdownBlocks(md: string): MarkdownBlock[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, code: buf.join("\n") });
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // 标题
    const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      blocks.push({ type: "heading", level: hMatch[1].length, text: hMatch[2] });
      i++;
      continue;
    }

    // 表格
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // 引用
    if (trimmed.startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        buf.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", text: buf.join("\n") });
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i++;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // 普通段落
    const buf: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith(">") &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      buf.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: "paragraph", text: buf.join(" ") });
  }

  return blocks;
}

// ===========================================================================
// 5. 纯本地边缘 BFS 连通域抠图（保护内部白衣与眼白不被误删）
// ===========================================================================

export interface BgRemoveOptions {
  bgRgb: [number, number, number];
  tolerance: number;
  feather: number;
  autoCrop: boolean;
  fillColor: string | null;
}

export interface BgRemoveResult {
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  removedRatio: number;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.padEnd(6, "0");
  const num = Number.parseInt(full.slice(0, 6), 16);
  if (Number.isNaN(num)) return [255, 255, 255];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/**
 * 基于边缘洪泛（BFS）的背景扣除算法：仅从四条边框连通扩散移除背景色，
 * 避免误伤人物白色衣服、眼白等内部封闭区域。
 */
export function removeImageBackgroundPixels(
  srcData: Uint8ClampedArray,
  width: number,
  height: number,
  opts: BgRemoveOptions,
): BgRemoveResult {
  const total = width * height;
  const out = new Uint8ClampedArray(srcData);
  if (total === 0) {
    return { pixels: out, width, height, removedRatio: 0 };
  }

  const visited = new Uint8Array(total);
  const bgMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const [br, bg, bb] = opts.bgRgb;
  const tolSq = (opts.tolerance * 2.55) ** 2 * 3;
  const distSqAt = (idx: number) => {
    const p = idx * 4;
    const dr = srcData[p] - br;
    const dg = srcData[p + 1] - bg;
    const db = srcData[p + 2] - bb;
    return dr * dr + dg * dg + db * db;
  };

  const pushIfBg = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    visited[idx] = 1;
    const a = srcData[idx * 4 + 3];
    if (a < 16 || distSqAt(idx) <= tolSq) {
      bgMask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  // 从图像四条边界入队
  for (let x = 0; x < width; x++) {
    pushIfBg(x, 0);
    if (height > 1) pushIfBg(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    pushIfBg(0, y);
    if (width > 1) pushIfBg(width - 1, y);
  }

  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % width;
    const cy = Math.floor(cur / width);
    if (cx > 0) pushIfBg(cx - 1, cy);
    if (cx + 1 < width) pushIfBg(cx + 1, cy);
    if (cy > 0) pushIfBg(cx, cy - 1);
    if (cy + 1 < height) pushIfBg(cx, cy + 1);
  }

  let removedCount = 0;
  const fillRgb = opts.fillColor ? parseHexRgb(opts.fillColor) : null;

  for (let idx = 0; idx < total; idx++) {
    const p = idx * 4;
    if (bgMask[idx]) {
      removedCount++;
      if (fillRgb) {
        out[p] = fillRgb[0];
        out[p + 1] = fillRgb[1];
        out[p + 2] = fillRgb[2];
        out[p + 3] = 255;
      } else {
        out[p + 3] = 0;
      }
      continue;
    }

    // 边缘柔化：对紧邻背景的前景像素按色差做半透明羽化
    if (opts.feather > 0) {
      const x = idx % width;
      const y = Math.floor(idx / width);
      const nearBg =
        (x > 0 && bgMask[idx - 1]) ||
        (x + 1 < width && bgMask[idx + 1]) ||
        (y > 0 && bgMask[idx - width]) ||
        (y + 1 < height && bgMask[idx + width]);
      if (nearBg) {
        const dRatio = Math.min(1, Math.sqrt(distSqAt(idx)) / Math.max(1, Math.sqrt(tolSq) * (1 + opts.feather * 0.4)));
        const alpha = Math.round(out[p + 3] * Math.max(0.25, dRatio));
        if (fillRgb) {
          const blend = alpha / 255;
          out[p] = Math.round(out[p] * blend + fillRgb[0] * (1 - blend));
          out[p + 1] = Math.round(out[p + 1] * blend + fillRgb[1] * (1 - blend));
          out[p + 2] = Math.round(out[p + 2] * blend + fillRgb[2] * (1 - blend));
          out[p + 3] = 255;
        } else {
          out[p + 3] = alpha;
        }
      }
    }
  }

  // 自动裁切多余透明/背景边缘
  if (opts.autoCrop) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (!bgMask[idx] && srcData[idx * 4 + 3] >= 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX >= minX && maxY >= minY) {
      const pad = 4;
      const sx = Math.max(0, minX - pad);
      const sy = Math.max(0, minY - pad);
      const ex = Math.min(width - 1, maxX + pad);
      const ey = Math.min(height - 1, maxY + pad);
      const nw = ex - sx + 1;
      const nh = ey - sy + 1;
      const cropped = new Uint8ClampedArray(nw * nh * 4);
      for (let y = 0; y < nh; y++) {
        const srcStart = ((sy + y) * width + sx) * 4;
        cropped.set(out.subarray(srcStart, srcStart + nw * 4), y * nw * 4);
      }
      return {
        pixels: cropped,
        width: nw,
        height: nh,
        removedRatio: removedCount / total,
      };
    }
  }

  return {
    pixels: out,
    width,
    height,
    removedRatio: removedCount / total,
  };
}
