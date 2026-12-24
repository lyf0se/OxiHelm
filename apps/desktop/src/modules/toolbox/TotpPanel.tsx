import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import {
  BookmarkPlus,
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { oxiBridge } from "../../lib/bridge";
import type {
  SaveTotpInput,
  TotpAlgorithm,
  TotpCodeSnapshot,
  TotpEphemeralResult,
} from "../../types/oxihelm";

interface TotpPanelProps {
  isActive?: boolean;
  onNotify: (msg: string) => void;
}

interface TotpFormState {
  id: string | null;
  issuer: string;
  account: string;
  secretBase32: string;
  algorithm: TotpAlgorithm;
  digits: 6 | 8;
  period: number;
}

const EMPTY_FORM: TotpFormState = {
  id: null,
  issuer: "",
  account: "",
  secretBase32: "",
  algorithm: "sha1",
  digits: 6,
  period: 30,
};

/** 格式化动态口令显示（6 位按 3-3 分组，8 位按 4-4 分组）。 */
function formatTotpDisplay(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

/** 清洗 Base32 密钥中的空格、连字符、换行及末尾填充符并转为大写。 */
function normalizeBase32(raw: string): string {
  return raw
    .trim()
    .replace(/[\s\-=]/g, "")
    .toUpperCase();
}

/**
 * 2FA 验证器面板：
 * 1. 上方保留纯内存即时生成与绑定二维码预览，支持一键保存到本地加密保险库；
 * 2. 下方管理 AES-256-GCM 加密保存的 2FA 账号（实时倒计时、点击复制、搜索、编辑与删除）。
 */
export function TotpPanel({ isActive = true, onNotify }: TotpPanelProps) {
  // --- 即时生成区状态 ---
  const [instantInput, setInstantInput] = useState("");
  const [instantResult, setInstantResult] = useState<TotpEphemeralResult | null>(null);
  const [instantSourceRaw, setInstantSourceRaw] = useState("");
  const [instantQrUrl, setInstantQrUrl] = useState<string | null>(null);
  const [instantError, setInstantError] = useState<string | null>(null);
  const [instantLoading, setInstantLoading] = useState(false);

  // --- 已保存加密账号列表状态 ---
  const [savedCodes, setSavedCodes] = useState<TotpCodeSnapshot[]>([]);
  const [savedLoading, setSavedLoading] = useState(false);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const refreshingSavedRef = useRef(false);
  const instantRefreshingRef = useRef(false);
  const savedSnapshotRef = useRef<{ fetchedAtMs: number; items: TotpCodeSnapshot[] } | null>(null);
  const instantSnapshotRef = useRef<{
    fetchedAtMs: number;
    result: TotpEphemeralResult;
    sourceRaw: string;
  } | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  // --- 新增 / 编辑弹窗状态 ---
  const [modalOpen, setModalOpen] = useState(false);
  const [formState, setFormState] = useState<TotpFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSaving, setFormSaving] = useState(false);
  const [formParsing, setFormParsing] = useState(false);

  // --- 删除确认弹窗状态 ---
  const [pendingDelete, setPendingDelete] = useState<TotpCodeSnapshot | null>(null);
  const [deleting, setDeleting] = useState(false);

  const copyText = useCallback(
    async (text: string, label: string, copiedKey?: string) => {
      try {
        await navigator.clipboard.writeText(text);
        onNotify(`已复制${label}`);
        if (copiedKey) {
          setCopiedId(copiedKey);
          if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
          }
          copiedTimerRef.current = window.setTimeout(() => {
            copiedTimerRef.current = null;
            setCopiedId((prev) => (prev === copiedKey ? null : prev));
          }, 1500);
        }
      } catch {
        onNotify("复制失败，请手动选中复制");
      }
    },
    [onNotify],
  );

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  /** 拉取已加密保存的 2FA 账号实时动态口令（防并发重复请求）。 */
  const refreshSavedCodes = useCallback(async (showSpinner = false) => {
    if (refreshingSavedRef.current) return;
    refreshingSavedRef.current = true;
    if (showSpinner) {
      setSavedLoading(true);
    }
    setSavedError(null);
    try {
      const list = await oxiBridge.toolboxListTotpCodes();
      savedSnapshotRef.current = { fetchedAtMs: Date.now(), items: list };
      setSavedCodes(list);
    } catch (err) {
      setSavedError(err instanceof Error ? err.message : String(err));
    } finally {
      refreshingSavedRef.current = false;
      if (showSpinner) {
        setSavedLoading(false);
      }
    }
  }, []);

  /** 执行即时动态口令计算并渲染离线二维码。 */
  const computeInstantTotp = useCallback(async (raw: string, preserveSourceRaw?: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      instantSnapshotRef.current = null;
      setInstantError("请输入 Base32 密钥或 otpauth:// 链接");
      return;
    }
    if (instantRefreshingRef.current) return;
    instantRefreshingRef.current = true;
    setInstantLoading(true);
    setInstantError(null);
    try {
      const res = await oxiBridge.toolboxComputeTotpEphemeral(trimmed);
      const nextSourceRaw = preserveSourceRaw ?? trimmed;
      instantSnapshotRef.current = {
        fetchedAtMs: Date.now(),
        result: res,
        sourceRaw: nextSourceRaw,
      };
      setInstantResult(res);
      setInstantSourceRaw(nextSourceRaw);
      try {
        const svg = await QRCode.toString(res.otpauthUri, {
          type: "svg",
          width: 180,
          errorCorrectionLevel: "M",
          margin: 1,
        });
        setInstantQrUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      } catch {
        setInstantQrUrl(null);
      }
    } catch (err) {
      instantSnapshotRef.current = null;
      setInstantResult(null);
      setInstantQrUrl(null);
      setInstantError(err instanceof Error ? err.message : String(err));
    } finally {
      instantRefreshingRef.current = false;
      setInstantLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void refreshSavedCodes(savedSnapshotRef.current === null);
    const inst = instantSnapshotRef.current;
    if (inst) {
      void computeInstantTotp(inst.result.otpauthUri, inst.sourceRaw);
    }
  }, [isActive, refreshSavedCodes, computeInstantTotp]);

  /** 基于真实时间戳驱动实时倒计时与跨窗口自动刷新（避免在 React state updater 内触发副作用）。 */
  useEffect(() => {
    if (!isActive) return;

    const tick = () => {
      if (document.hidden) return;
      const nowMs = Date.now();

      // 已保存账号：根据快照拉取时刻精确计算剩余秒数，到期立即向 Rust 内核重新取码
      const savedSnap = savedSnapshotRef.current;
      if (savedSnap && savedSnap.items.length > 0) {
        const elapsedSecs = Math.floor((nowMs - savedSnap.fetchedAtMs) / 1000);
        const expired = savedSnap.items.some((item) => item.remainingSecs - elapsedSecs <= 0);
        if (expired) {
          void refreshSavedCodes(false);
        } else {
          setSavedCodes((prev) => {
            let changed = false;
            const next = prev.map((item) => {
              const base = savedSnap.items.find((s) => s.id === item.id);
              if (!base) return item;
              const nextRem = Math.max(1, base.remainingSecs - elapsedSecs);
              if (nextRem !== item.remainingSecs) {
                changed = true;
                return { ...item, remainingSecs: nextRem };
              }
              return item;
            });
            return changed ? next : prev;
          });
        }
      }

      // 即时生成账号：同样基于快照时间戳精确倒计时并续期（透传完整 otpauthUri）
      const instSnap = instantSnapshotRef.current;
      if (instSnap) {
        const elapsedSecs = Math.floor((nowMs - instSnap.fetchedAtMs) / 1000);
        const nextRem = instSnap.result.remainingSecs - elapsedSecs;
        if (nextRem <= 0) {
          void computeInstantTotp(instSnap.result.otpauthUri, instSnap.sourceRaw);
        } else {
          setInstantResult((prev) => {
            if (!prev || prev.remainingSecs === nextRem) return prev;
            return { ...prev, remainingSecs: nextRem };
          });
        }
      }
    };

    const timer = window.setInterval(tick, 500);
    const onVisibilityChange = () => {
      if (!document.hidden && isActive) {
        void refreshSavedCodes(false);
        const inst = instantSnapshotRef.current;
        if (inst) {
          void computeInstantTotp(inst.result.otpauthUri, inst.sourceRaw);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isActive, refreshSavedCodes, computeInstantTotp]);

  /** 从即时生成区一键打开「保存到保险库」弹窗并智能预填字段。 */
  const openSaveFromInstant = async () => {
    setFormError(null);
    const trimmed = instantInput.trim();

    // 优先使用与当前输入一致的即时解析结果
    if (instantResult && trimmed === instantSourceRaw) {
      const hasMeta =
        instantResult.issuer !== "OxiHelm" || instantResult.account !== "temporary";
      setFormState({
        id: null,
        issuer: hasMeta ? instantResult.issuer : "",
        account: hasMeta ? instantResult.account : "",
        secretBase32: instantResult.secretBase32,
        algorithm: instantResult.algorithm,
        digits: instantResult.digits === 8 ? 8 : 6,
        period: instantResult.period,
      });
      setModalOpen(true);
      return;
    }

    if (!trimmed) {
      setFormState(EMPTY_FORM);
      setModalOpen(true);
      return;
    }

    if (trimmed.toLowerCase().startsWith("otpauth://")) {
      setInstantError(null);
      try {
        const parsed = await oxiBridge.toolboxParseOtpAuthUri(trimmed);
        setFormState({
          id: null,
          issuer: parsed.issuer,
          account: parsed.account,
          secretBase32: parsed.secretBase32,
          algorithm: parsed.algorithm,
          digits: parsed.digits === 8 ? 8 : 6,
          period: parsed.period,
        });
        setModalOpen(true);
      } catch (err) {
        setInstantError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    setFormState({
      ...EMPTY_FORM,
      secretBase32: normalizeBase32(trimmed),
    });
    setModalOpen(true);
  };

  /** 打开空白新增弹窗。 */
  const openCreateModal = () => {
    setFormError(null);
    setFormState(EMPTY_FORM);
    setModalOpen(true);
  };

  /** 打开编辑弹窗（留空密钥则保留原已加密密文）。 */
  const openEditModal = (entry: TotpCodeSnapshot) => {
    setFormError(null);
    setFormState({
      id: entry.id,
      issuer: entry.issuer,
      account: entry.account,
      secretBase32: "",
      algorithm: entry.algorithm ?? "sha1",
      digits: entry.digits === 8 ? 8 : 6,
      period: entry.period,
    });
    setModalOpen(true);
  };

  /** 在弹窗密钥输入框中识别并解析 otpauth:// 链接。 */
  const parseOtpAuthInForm = async (rawValue?: string) => {
    const raw = (rawValue ?? formState.secretBase32).trim();
    if (!raw.toLowerCase().startsWith("otpauth://")) return;
    setFormParsing(true);
    setFormError(null);
    try {
      const parsed = await oxiBridge.toolboxParseOtpAuthUri(raw);
      setFormState((prev) => ({
        ...prev,
        issuer: parsed.issuer || prev.issuer,
        account: parsed.account || prev.account,
        secretBase32: parsed.secretBase32,
        algorithm: parsed.algorithm,
        digits: parsed.digits === 8 ? 8 : 6,
        period: parsed.period,
      }));
      onNotify("已自动解析 otpauth:// 链接参数");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormParsing(false);
    }
  };

  /** 提交保存或更新加密 2FA 账号。 */
  const handleSaveSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const isEdit = Boolean(formState.id);
    const issuer = formState.issuer.trim();
    const account = formState.account.trim();
    const secretRaw = formState.secretBase32.trim();

    if (!issuer) {
      setFormError("请填写签发方 / 平台名称");
      return;
    }
    if (!account) {
      setFormError("请填写账号标识");
      return;
    }
    if (!isEdit && !secretRaw) {
      setFormError("请填写 Base32 密钥或粘贴 otpauth:// 链接");
      return;
    }
    const period = Number(formState.period);
    if (!Number.isFinite(period) || period < 15 || period > 120) {
      setFormError("刷新周期需在 15 至 120 秒之间");
      return;
    }

    setFormSaving(true);
    setFormError(null);
    try {
      let secretBase32 = secretRaw;
      let nextIssuer = issuer;
      let nextAccount = account;
      let nextAlgorithm = formState.algorithm;
      let nextDigits = formState.digits;
      let nextPeriod = Math.round(period);

      // 提交时若仍为 otpauth:// 原串，自动解析后再加密保存
      if (secretRaw.toLowerCase().startsWith("otpauth://")) {
        const parsed = await oxiBridge.toolboxParseOtpAuthUri(secretRaw);
        secretBase32 = parsed.secretBase32;
        if (!nextIssuer) nextIssuer = parsed.issuer;
        if (!nextAccount) nextAccount = parsed.account;
        nextAlgorithm = parsed.algorithm;
        nextDigits = parsed.digits === 8 ? 8 : 6;
        nextPeriod = parsed.period;
      } else if (secretRaw) {
        secretBase32 = normalizeBase32(secretRaw);
      }

      const payload: SaveTotpInput = {
        id: formState.id,
        issuer: nextIssuer,
        account: nextAccount,
        secretBase32,
        algorithm: nextAlgorithm,
        digits: nextDigits,
        period: nextPeriod,
      };
      await oxiBridge.toolboxSaveTotp(payload);
      setModalOpen(false);
      await refreshSavedCodes(false);
      onNotify(isEdit ? `已更新 2FA 账号「${nextIssuer}」` : `已加密保存「${nextIssuer}」至保险库`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormSaving(false);
    }
  };

  /** 执行确认删除。 */
  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await oxiBridge.toolboxDeleteTotp(target.id);
      setPendingDelete(null);
      await refreshSavedCodes(false);
      onNotify(`已删除 2FA 账号「${target.issuer}」`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const filteredSavedCodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return savedCodes;
    return savedCodes.filter(
      (item) =>
        item.issuer.toLowerCase().includes(q) || item.account.toLowerCase().includes(q),
    );
  }, [savedCodes, searchQuery]);

  const canSaveInstant = Boolean(instantResult || instantInput.trim());

  return (
    <div className="space-y-5">
      {/* 标题与本地加密说明 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-100">2FA 验证器</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            输入双重密钥在本机即时生成 TOTP 验证码，或加密保存至本地保险库随时取用，密钥永不上传。
          </p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-400">
          <ShieldCheck className="h-3.5 w-3.5" />
          AES-256-GCM 本地加密保存
        </span>
      </div>

      {/* 区块 1：即时生成与一键保存卡片 */}
      <div className="rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-bold text-slate-100">2FA 密钥</span>
              <button
                type="button"
                onClick={() => {
                  setInstantInput("JBSWY3DPEHPK3PXP");
                  setInstantError(null);
                }}
                className="font-medium text-slate-400 underline underline-offset-2 hover:text-accent"
              >
                填入演示密钥
              </button>
            </div>
            <textarea
              rows={8}
              value={instantInput}
              onChange={(e) => setInstantInput(e.target.value)}
              placeholder="BK5V TVQ7 D2RB..."
              className="min-h-52 flex-1 resize-none rounded-xl border border-slate-700 bg-panel p-3.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
            />
            {instantError && (
              <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-sm text-red-500">
                {instantError}
              </div>
            )}
            <button
              type="button"
              disabled={instantLoading}
              onClick={() => void computeInstantTotp(instantInput)}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-accent py-2.5 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${instantLoading ? "animate-spin" : ""}`} />
              提交
            </button>
          </div>

          <div className="flex flex-col gap-2.5">
            <div className="text-sm font-bold text-slate-100">2FA 验证码</div>
            <div className="flex h-20 items-center justify-between rounded-xl border border-slate-700 bg-panel px-4">
              {instantResult ? (
                <>
                  <span
                    className={`font-mono text-2xl font-bold tracking-widest tabular-nums ${
                      instantResult.remainingSecs <= 5 ? "text-red-500" : "text-slate-100"
                    }`}
                  >
                    {formatTotpDisplay(instantResult.code)}
                  </span>
                  <span className="text-sm text-slate-500 tabular-nums">
                    {instantResult.remainingSecs}s 后刷新
                  </span>
                </>
              ) : (
                <span className="font-mono text-sm text-slate-500">ABC | 2FA Code</span>
              )}
            </div>

            <div className="flex min-h-36 flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/35 p-4 text-center">
              {instantQrUrl ? (
                <>
                  <div className="rounded-lg bg-white p-2 shadow-xs">
                    <img
                      src={instantQrUrl}
                      alt="2FA 绑定二维码"
                      className="h-32 w-32 object-contain"
                    />
                  </div>
                  <span className="text-xs text-slate-500">
                    离线生成 · 兼容 Google / Microsoft Authenticator
                  </span>
                </>
              ) : (
                <>
                  <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-700 bg-panel text-slate-400">
                    <KeyRound className="h-4 w-4" />
                  </span>
                  <span className="text-sm text-slate-500">
                    提交密钥后，这里会显示验证码和二维码
                  </span>
                </>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={!instantResult}
                onClick={() =>
                  instantResult && void copyText(instantResult.code, "临时 2FA 验证码")
                }
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-panel py-2.5 text-sm font-semibold text-slate-100 transition hover:bg-elevated disabled:opacity-45"
              >
                <Copy className="h-3.5 w-3.5" />
                复制
              </button>
              <button
                type="button"
                disabled={!canSaveInstant}
                onClick={() => void openSaveFromInstant()}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-accent-border bg-accent-soft py-2.5 text-sm font-semibold text-accent transition hover:bg-accent-soft/80 disabled:opacity-45"
              >
                <BookmarkPlus className="h-3.5 w-3.5" />
                保存到保险库
              </button>
            </div>
          </div>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          兼容 Google Authenticator、Microsoft Authenticator 等 30 秒动态口令，也可以直接粘贴
          otpauth:// 链接；点击「保存到保险库」即可加密持久化存储。
        </p>
      </div>

      {/* 区块 2：已保存的 2FA 账号（加密保险库） */}
      <div className="space-y-4 rounded-2xl border border-slate-800 bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-base font-bold text-slate-100">已保存的 2FA 账号</h3>
              <span className="rounded-full border border-slate-800 bg-panel px-2 py-0.5 text-xs font-medium text-slate-400 tabular-nums">
                {savedCodes.length}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              随 .oxhvault 加密备份同步，点击验证码即可快速复制。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {savedCodes.length > 0 && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索签发方或账号..."
                  className="w-48 rounded-lg border border-slate-700 bg-panel py-1.5 pl-8 pr-3 text-xs text-slate-100 outline-none placeholder:text-slate-500 focus:border-accent"
                />
              </div>
            )}
            <button
              type="button"
              onClick={() => void refreshSavedCodes(true)}
              disabled={savedLoading}
              aria-label="刷新已保存 2FA 列表"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700 bg-panel text-slate-300 transition hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${savedLoading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover"
            >
              <Plus className="h-3.5 w-3.5" />
              新增账号
            </button>
          </div>
        </div>

        {savedError && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-400">
            <span>读取已保存 2FA 账号失败：{savedError}</span>
            <button
              type="button"
              onClick={() => void refreshSavedCodes(true)}
              className="rounded-md border border-red-500/40 bg-panel px-2.5 py-1 font-medium text-red-400 hover:bg-elevated"
            >
              重试
            </button>
          </div>
        )}

        {savedLoading && savedCodes.length === 0 ? (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/25 py-10 text-sm text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin" />
            正在读取加密保险库...
          </div>
        ) : savedCodes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-elevated/25 py-10 text-center">
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-slate-800 bg-panel text-slate-400">
              <KeyRound className="h-4 w-4" />
            </span>
            <div className="text-sm font-medium text-slate-300">尚未保存任何 2FA 账号</div>
            <p className="max-w-sm text-xs text-slate-500">
              可在上方输入密钥后点击「保存到保险库」，或点击右上角「新增账号」直接录入。
            </p>
          </div>
        ) : filteredSavedCodes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-elevated/25 py-8 text-center text-xs text-slate-500">
            未找到匹配「{searchQuery.trim()}」的 2FA 账号
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filteredSavedCodes.map((item) => {
              const isExpiring = item.remainingSecs <= 5;
              const isCopied = copiedId === item.id;
              const period = item.period > 0 ? item.period : 30;
              const pct = Math.max(0, Math.min(100, Math.round((item.remainingSecs / period) * 100)));
              const badges: string[] = [];
              if (item.digits !== 6) badges.push(`${item.digits}位`);
              if (item.algorithm && item.algorithm !== "sha1") {
                badges.push(item.algorithm.toUpperCase());
              }
              if (item.period !== 30) badges.push(`${item.period}s`);

              return (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-panel p-4 transition hover:border-slate-700"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-bold text-slate-100">
                          {item.issuer}
                        </span>
                        {badges.map((badge) => (
                          <span
                            key={badge}
                            className="rounded border border-slate-800 bg-elevated px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-400"
                          >
                            {badge}
                          </span>
                        ))}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-slate-500" title={item.account}>
                        {item.account}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={`编辑 ${item.issuer}`}
                        title="编辑账号"
                        onClick={() => openEditModal(item)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition hover:bg-elevated hover:text-slate-100"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${item.issuer}`}
                        title="删除账号"
                        onClick={() => setPendingDelete(item)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition hover:bg-red-500/10 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(item.code, `${item.issuer} 验证码`, item.id)
                      }
                      title="点击复制验证码"
                      className="inline-flex items-center gap-2 rounded-lg py-0.5 pr-2 text-left transition hover:bg-elevated/70"
                    >
                      <span
                        className={`font-mono text-2xl font-bold tracking-widest tabular-nums ${
                          isExpiring ? "text-red-500" : "text-slate-100"
                        }`}
                      >
                        {formatTotpDisplay(item.code)}
                      </span>
                      {isCopied ? (
                        <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                      )}
                    </button>
                    <span
                      className={`text-xs font-medium tabular-nums ${
                        isExpiring ? "text-red-400" : "text-slate-500"
                      }`}
                    >
                      {item.remainingSecs}s
                    </span>
                  </div>

                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        isExpiring ? "bg-red-500" : "bg-sky-500"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 新增 / 编辑 2FA 账号弹窗 */}
      {modalOpen && (
        <ModalBackdrop
          onClose={() => !formSaving && setModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <h3 className="text-base font-bold text-slate-100">
                {formState.id ? "编辑已保存的 2FA 账号" : "保存 2FA 账号到保险库"}
              </h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                disabled={formSaving}
                onClick={() => setModalOpen(false)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-elevated hover:text-slate-100 disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveSubmit(e)} className="space-y-4 p-5">
              <div>
                <label
                  htmlFor="totp-issuer"
                  className="mb-1.5 block text-xs font-semibold text-slate-300"
                >
                  签发方 / 平台
                </label>
                <input
                  id="totp-issuer"
                  type="text"
                  value={formState.issuer}
                  onChange={(e) => setFormState((prev) => ({ ...prev, issuer: e.target.value }))}
                  placeholder="例如：GitHub、阿里云、Cloudflare"
                  className="w-full rounded-xl border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-accent"
                />
              </div>

              <div>
                <label
                  htmlFor="totp-account"
                  className="mb-1.5 block text-xs font-semibold text-slate-300"
                >
                  账号标识
                </label>
                <input
                  id="totp-account"
                  type="text"
                  value={formState.account}
                  onChange={(e) => setFormState((prev) => ({ ...prev, account: e.target.value }))}
                  placeholder="例如：dev@example.com 或用户名"
                  className="w-full rounded-xl border border-slate-700 bg-panel px-3 py-2 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-accent"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="totp-secret"
                    className="text-xs font-semibold text-slate-300"
                  >
                    Base32 密钥
                  </label>
                  {formState.secretBase32.trim().toLowerCase().startsWith("otpauth://") && (
                    <button
                      type="button"
                      disabled={formParsing}
                      onClick={() => void parseOtpAuthInForm()}
                      className="text-xs font-medium text-accent hover:underline disabled:opacity-50"
                    >
                      {formParsing ? "解析中..." : "解析链接"}
                    </button>
                  )}
                </div>
                <input
                  id="totp-secret"
                  type="text"
                  value={formState.secretBase32}
                  onChange={(e) =>
                    setFormState((prev) => ({ ...prev, secretBase32: e.target.value }))
                  }
                  onBlur={(e) => void parseOtpAuthInForm(e.target.value)}
                  placeholder={
                    formState.id
                      ? "留空则保持当前已加密密钥不变"
                      : "粘贴 Base32 密钥或 otpauth:// 链接"
                  }
                  className="w-full rounded-xl border border-slate-700 bg-panel px-3 py-2 font-mono text-sm text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:border-accent"
                />
                {formState.id && (
                  <p className="mt-1 text-[11px] text-slate-500">
                    留空则保持当前已加密密钥不变；如需更换密钥请重新输入或粘贴 otpauth:// 链接。
                  </p>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label
                    htmlFor="totp-algorithm"
                    className="mb-1.5 block text-xs font-semibold text-slate-300"
                  >
                    摘要算法
                  </label>
                  <select
                    id="totp-algorithm"
                    value={formState.algorithm}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        algorithm: e.target.value as TotpAlgorithm,
                      }))
                    }
                    className="w-full rounded-xl border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                  >
                    <option value="sha1">SHA-1</option>
                    <option value="sha256">SHA-256</option>
                    <option value="sha512">SHA-512</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="totp-digits"
                    className="mb-1.5 block text-xs font-semibold text-slate-300"
                  >
                    口令位数
                  </label>
                  <select
                    id="totp-digits"
                    value={String(formState.digits)}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        digits: Number(e.target.value) === 8 ? 8 : 6,
                      }))
                    }
                    className="w-full rounded-xl border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                  >
                    <option value="6">6 位</option>
                    <option value="8">8 位</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="totp-period"
                    className="mb-1.5 block text-xs font-semibold text-slate-300"
                  >
                    刷新周期（秒）
                  </label>
                  <input
                    id="totp-period"
                    type="number"
                    min={15}
                    max={120}
                    value={formState.period}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        period: Number(e.target.value) || 30,
                      }))
                    }
                    className="w-full rounded-xl border border-slate-700 bg-panel px-2.5 py-2 text-xs text-slate-100 outline-none tabular-nums focus:border-accent"
                  />
                </div>
              </div>

              {formError && (
                <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400">
                  {formError}
                </div>
              )}

              <div className="flex items-start gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>密钥将经 AES-256-GCM 加密写入本地保险库，绝不上传至任何服务器。</span>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={formSaving}
                  onClick={() => setModalOpen(false)}
                  className="rounded-xl border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={formSaving}
                  className="rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
                >
                  {formSaving ? "保存中..." : "确认保存"}
                </button>
              </div>
            </form>
          </div>
        </ModalBackdrop>
      )}

      {/* 删除确认弹窗 */}
      {pendingDelete && (
        <ModalBackdrop
          onClose={() => !deleting && setPendingDelete(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl">
            <h3 className="text-base font-bold text-slate-100">确认删除 2FA 账号</h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              删除后无法恢复该加密密钥，请确认你已备份或不再需要{" "}
              <span className="font-semibold text-slate-100">{pendingDelete.issuer}</span>（
              <span className="font-mono text-slate-200">{pendingDelete.account}</span>）。
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
                className="rounded-xl border border-slate-700 bg-panel px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-elevated disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
              >
                {deleting ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
}
