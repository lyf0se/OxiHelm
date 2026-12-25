import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  Code2,
  FileCode2,
  Gauge,
  ListChecks,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Radar,
  Save,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import {
  encodeFormUrlEncoded,
  generateFetchSnippet,
  generateGoHttpSnippet,
  generatePythonRequestsSnippet,
} from "../lib/apiCodegen";
import { oxiBridge } from "../lib/bridge";
import { LoadTestPanel, type LoadTestDraft } from "./LoadTestPanel";
import { MitmCapturePanel } from "./MitmCapturePanel";
import { TestSuitePanel, type TestSuiteDraft } from "./TestSuitePanel";
import type {
  CapturedHttpDetail,
  EnvironmentTag,
  HttpHeader,
  HttpRequestInput,
  HttpResponseResult,
  RiskAssessInput,
  RiskAssessment,
  SavedHttpRequest,
} from "../types/oxihelm";

interface TestWorkbenchProps {
  isActive?: boolean;
  onNotify: (msg: string) => void;
}

type AuthType = "none" | "bearer" | "basic";
type BodyMode = "raw" | "form";

interface ApiTabState {
  tabId: string;
  savedId: string | null;
  folder: string;
  name: string;
  method: string;
  url: string;
  params: HttpHeader[];
  headers: HttpHeader[];
  bodyMode: BodyMode;
  body: string;
  formParams: HttpHeader[];
  authType: AuthType;
  authToken: string;
  authUser: string;
  authPass: string;
  timeoutMs: number;
  followRedirects: boolean;
  env: EnvironmentTag;
  response: HttpResponseResult | null;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const METHOD_COLOR: Record<string, string> = {
  GET: "text-accent",
  POST: "text-amber-400",
  PUT: "text-blue-400",
  PATCH: "text-purple-400",
  DELETE: "text-red-400",
  HEAD: "text-slate-400",
  OPTIONS: "text-cyan-400",
};

const METHOD_BADGE: Record<string, string> = {
  GET: "bg-accent-soft text-accent",
  POST: "bg-amber-500/15 text-amber-400",
  PUT: "bg-blue-500/15 text-blue-400",
  PATCH: "bg-purple-500/15 text-purple-400",
  DELETE: "bg-red-500/15 text-red-400",
  HEAD: "bg-elevated text-slate-400",
  OPTIONS: "bg-cyan-500/15 text-cyan-400",
};

function createEmptyTab(tabId: string): ApiTabState {
  return {
    tabId,
    savedId: null,
    folder: "默认集合",
    name: "未命名请求",
    method: "GET",
    url: "https://httpbin.org/get",
    params: [{ key: "", value: "", enabled: true }],
    headers: [{ key: "Accept", value: "application/json", enabled: true }],
    bodyMode: "raw",
    body: "",
    formParams: [{ key: "", value: "", enabled: true }],
    authType: "none",
    authToken: "",
    authUser: "",
    authPass: "",
    timeoutMs: 15000,
    followRedirects: true,
    env: "dev",
    response: null,
  };
}

/** 将 URL 查询参数解析到 Params 列表。 */
function parseUrlParams(rawUrl: string): HttpHeader[] {
  try {
    const u = new URL(rawUrl);
    const list: HttpHeader[] = [];
    u.searchParams.forEach((value, key) => {
      list.push({ key, value, enabled: true });
    });
    return list.length > 0 ? list : [{ key: "", value: "", enabled: true }];
  } catch {
    return [{ key: "", value: "", enabled: true }];
  }
}

/** 将已启用 Params 写回 URL 查询串。 */
function syncParamsToUrl(rawUrl: string, params: HttpHeader[]): string {
  try {
    const u = new URL(rawUrl);
    u.search = "";
    for (const row of params) {
      if (row.enabled && row.key.trim()) {
        u.searchParams.append(row.key.trim(), row.value);
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * 合并授权配置与请求头列表（不修改用户显式填写的 Authorization）。
 */
function buildEffectiveHeaders(tab: ApiTabState): HttpHeader[] {
  const base = tab.headers.filter((h) => h.key.trim().length > 0);
  const hasAuth = base.some((h) => h.enabled && h.key.toLowerCase() === "authorization");
  if (!hasAuth && tab.authType === "bearer" && tab.authToken.trim()) {
    return [
      ...base,
      { key: "Authorization", value: `Bearer ${tab.authToken.trim()}`, enabled: true },
    ];
  }
  if (!hasAuth && tab.authType === "basic" && (tab.authUser || tab.authPass)) {
    const encoded = btoa(`${tab.authUser}:${tab.authPass}`);
    return [...base, { key: "Authorization", value: `Basic ${encoded}`, enabled: true }];
  }
  return base;
}

/**
 * 规范化带表头 KV 表格编辑器（供 Params 与 Headers 复用）。
 */
function KvTableEditor({
  rows,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  onChange,
}: {
  rows: HttpHeader[];
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  onChange: (next: HttpHeader[]) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="overflow-hidden rounded-lg border border-slate-800 bg-panel">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="border-b border-slate-800 bg-elevated/70 text-[11px] text-slate-500">
            <tr>
              <th className="w-9 px-2.5 py-1.5 text-center font-medium">启用</th>
              <th className="w-2/5 border-l border-slate-800 px-2.5 py-1.5 font-medium">键</th>
              <th className="border-l border-slate-800 px-2.5 py-1.5 font-medium">值</th>
              <th className="w-9 border-l border-slate-800 px-1 py-1.5" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {rows.map((row, idx) => (
              <tr key={idx} className="hover:bg-elevated/35">
                <td className="px-2 py-1 text-center">
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    onChange={(e) =>
                      onChange(
                        rows.map((r, i) => (i === idx ? { ...r, enabled: e.target.checked } : r)),
                      )
                    }
                    className="accent-accent"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1.5 py-1">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) =>
                      onChange(rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                    }
                    placeholder={keyPlaceholder}
                    className="w-full bg-transparent px-1.5 py-1 font-mono text-xs text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:bg-code"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1.5 py-1">
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      onChange(
                        rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                      )
                    }
                    placeholder={valuePlaceholder}
                    className="w-full bg-transparent px-1.5 py-1 font-mono text-xs text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500 focus:bg-code"
                  />
                </td>
                <td className="border-l border-slate-800/70 px-1 py-1 text-center">
                  <button
                    type="button"
                    aria-label="删除行"
                    onClick={() => onChange(rows.filter((_, i) => i !== idx))}
                    className="rounded p-1 text-slate-500 hover:bg-elevated hover:text-red-400"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        onClick={() => onChange([...rows, { key: "", value: "", enabled: true }])}
        className="rounded-md border border-slate-800 bg-panel px-2.5 py-1 text-[11px] font-medium text-slate-400 transition hover:border-accent-border hover:text-accent"
      >
        {addLabel}
      </button>
    </div>
  );
}

/**
 * 测试实验室：API 多标签页调试、MITM 抓包、并发压测与自动化用例四步闭环。
 */
export function TestWorkbench({ isActive = true, onNotify }: TestWorkbenchProps) {
  const [testMode, setTestMode] = useState<"api" | "capture" | "loadtest" | "suite">("api");
  const [mountedModes, setMountedModes] = useState<
    Record<"api" | "capture" | "loadtest" | "suite", boolean>
  >({
    api: true,
    capture: false,
    loadtest: false,
    suite: false,
  });

  useEffect(() => {
    setMountedModes((prev) => (prev[testMode] ? prev : { ...prev, [testMode]: true }));
  }, [testMode]);
  const [collectionOpen, setCollectionOpen] = useState(true);
  const [respCollapsed, setRespCollapsed] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  const [loadDraft, setLoadDraft] = useState<LoadTestDraft | null>(null);
  const [suiteDraft, setSuiteDraft] = useState<TestSuiteDraft | null>(null);
  const [savedList, setSavedList] = useState<SavedHttpRequest[]>([]);

  const tabCounterRef = useRef(1);
  const [apiTabs, setApiTabs] = useState<ApiTabState[]>(() => [createEmptyTab("tab-1")]);
  const [activeTabId, setActiveTabId] = useState("tab-1");

  const [reqTab, setReqTab] = useState<"params" | "headers" | "body" | "auth" | "settings">(
    "headers",
  );
  const [respTab, setRespTab] = useState<"pretty" | "raw" | "headers">("pretty");
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [curlModalOpen, setCurlModalOpen] = useState(false);
  const [curlText, setCurlText] = useState("");

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  const activeTab = useMemo(
    () => apiTabs.find((t) => t.tabId === activeTabId) ?? apiTabs[0],
    [apiTabs, activeTabId],
  );

  const updateActiveTab = useCallback(
    (patch: Partial<ApiTabState> | ((prev: ApiTabState) => ApiTabState)) => {
      setApiTabs((prev) =>
        prev.map((t) => {
          if (t.tabId !== activeTabId) return t;
          return typeof patch === "function" ? patch(t) : { ...t, ...patch };
        }),
      );
    },
    [activeTabId],
  );

  const loadCollection = useCallback(async () => {
    try {
      const list = await oxiBridge.listHttpRequests();
      setSavedList(list);
    } catch {
      // 忽略预览模式或锁定态下的空集合读取错误
    }
  }, []);

  useEffect(() => {
    void loadCollection();
  }, [loadCollection]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [moreMenuOpen]);

  const buildRequestInput = (
    tab: ApiTabState,
    confirmed: boolean,
    confirmPhrase?: string,
  ): HttpRequestInput => {
    const baseHeaders = buildEffectiveHeaders(tab);
    let bodyPayload: string | null = tab.body.trim() ? tab.body : null;
    let effectiveHeaders = baseHeaders;
    if (tab.bodyMode === "form") {
      const encoded = encodeFormUrlEncoded(tab.formParams);
      bodyPayload = encoded.length > 0 ? encoded : null;
      const hasCt = baseHeaders.some(
        (h) => h.enabled && h.key.toLowerCase() === "content-type",
      );
      if (!hasCt) {
        effectiveHeaders = [
          ...baseHeaders,
          {
            key: "Content-Type",
            value: "application/x-www-form-urlencoded",
            enabled: true,
          },
        ];
      }
    }
    return {
      id: tab.savedId,
      name: tab.name.trim() || "未命名请求",
      method: tab.method,
      url: tab.url.trim(),
      headers: effectiveHeaders,
      body: bodyPayload,
      timeoutMs: Number(tab.timeoutMs) || 15000,
      followRedirects: tab.followRedirects,
      env: tab.env,
      confirmed,
      confirmPhrase: confirmPhrase ?? null,
    };
  };

  const handleCreateTab = () => {
    tabCounterRef.current += 1;
    const id = `tab-${tabCounterRef.current}`;
    setApiTabs((prev) => [...prev, createEmptyTab(id)]);
    setActiveTabId(id);
    setError(null);
  };

  const handleCloseTab = (tabId: string) => {
    if (apiTabs.length <= 1) {
      setApiTabs([createEmptyTab(tabId)]);
      return;
    }
    const idx = apiTabs.findIndex((t) => t.tabId === tabId);
    const nextTabs = apiTabs.filter((t) => t.tabId !== tabId);
    setApiTabs(nextTabs);
    if (activeTabId === tabId) {
      setActiveTabId(nextTabs[Math.max(0, idx - 1)].tabId);
    }
  };

  const handleLoadSaved = (item: SavedHttpRequest) => {
    const existing = apiTabs.find((t) => t.savedId === item.id);
    if (existing) {
      setActiveTabId(existing.tabId);
      setError(null);
      return;
    }
    updateActiveTab({
      savedId: item.id,
      folder: item.folder,
      name: item.name,
      method: item.method,
      url: item.url,
      params: parseUrlParams(item.url),
      headers: item.headers.length > 0 ? item.headers : [{ key: "", value: "", enabled: true }],
      body: item.body ?? "",
      response: null,
    });
    setError(null);
  };

  const handleSaveRequest = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await oxiBridge.saveHttpRequest({
        id: activeTab.savedId,
        folder: activeTab.folder,
        name: activeTab.name.trim() || activeTab.url.trim() || "未命名请求",
        method: activeTab.method,
        url: activeTab.url,
        headers: buildEffectiveHeaders(activeTab),
        body: activeTab.body.trim() ? activeTab.body : null,
      });
      updateActiveTab({ savedId: saved.id });
      await loadCollection();
      onNotify(`已加密保存请求「${saved.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSaved = async (item: SavedHttpRequest) => {
    try {
      await oxiBridge.deleteHttpRequest(item.id);
      if (activeTab.savedId === item.id) {
        updateActiveTab({ ...createEmptyTab(activeTab.tabId) });
      }
      await loadCollection();
      onNotify(`已删除请求「${item.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sendDirect = async (tab: ApiTabState, confirmed: boolean, confirmPhrase?: string) => {
    setSending(true);
    setError(null);
    try {
      const res = await oxiBridge.httpSendRequest(buildRequestInput(tab, confirmed, confirmPhrase));
      setApiTabs((prev) =>
        prev.map((t) => (t.tabId === tab.tabId ? { ...t, response: res } : t)),
      );
      setRespTab(res.isJson ? "pretty" : "raw");
      setRespCollapsed(false);
      onNotify(`响应 ${res.status} ${res.statusText} · ${res.elapsedMs} ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleSend = async () => {
    if (!activeTab.url.trim()) {
      setError("请输入请求 URL");
      return;
    }
    const req: RiskAssessInput = {
      domain: "http",
      command: `${activeTab.method} ${activeTab.url.trim()}`,
      env: activeTab.env,
      targetName: activeTab.name.trim() || activeTab.url.trim(),
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      const snapshot = { ...activeTab };
      setPendingRisk({
        req,
        assessment,
        run: (phrase) => sendDirect(snapshot, true, phrase),
      });
      return;
    }
    await sendDirect(activeTab, false);
  };

  const parseCurlAndApply = async (rawCurl: string, closeModal = false) => {
    setError(null);
    try {
      const parsed = await oxiBridge.httpParseCurl(rawCurl);
      updateActiveTab({
        savedId: null,
        name: parsed.name,
        method: parsed.method,
        url: parsed.url,
        params: parseUrlParams(parsed.url),
        headers:
          parsed.headers.length > 0
            ? parsed.headers
            : [{ key: "Accept", value: "application/json", enabled: true }],
        body: parsed.body ?? "",
        response: null,
      });
      if (parsed.body) setReqTab("body");
      if (closeModal) {
        setCurlModalOpen(false);
        setCurlText("");
      }
      onNotify(`已解析 cURL：${parsed.method} ${parsed.url}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportCurl = async () => {
    setMoreMenuOpen(false);
    try {
      const cmd = await oxiBridge.httpExportCurl(buildRequestInput(activeTab, false));
      await navigator.clipboard.writeText(cmd);
      onNotify("已复制 cURL 命令到剪贴板");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportSnippet = async (lang: "fetch" | "python" | "go") => {
    setMoreMenuOpen(false);
    try {
      const req = buildRequestInput(activeTab, false);
      const spec = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
      };
      const code =
        lang === "fetch"
          ? generateFetchSnippet(spec)
          : lang === "python"
            ? generatePythonRequestsSnippet(spec)
            : generateGoHttpSnippet(spec);
      const label =
        lang === "fetch"
          ? "JavaScript fetch"
          : lang === "python"
            ? "Python requests"
            : "Go net/http";
      await navigator.clipboard.writeText(code);
      onNotify(`已复制 ${label} 调用代码`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFormatJsonBody = () => {
    try {
      const parsed = JSON.parse(activeTab.body);
      updateActiveTab({ body: JSON.stringify(parsed, null, 2) });
    } catch {
      setError("当前请求体不是合法 JSON，无法格式化");
    }
  };

  const prettyBody = (() => {
    const resp = activeTab.response;
    if (!resp) return "";
    if (!resp.isJson) return resp.body;
    try {
      return JSON.stringify(JSON.parse(resp.body), null, 2);
    } catch {
      return resp.body;
    }
  })();

  const statusColor = !activeTab.response
    ? ""
    : activeTab.response.status >= 200 && activeTab.response.status < 300
      ? "bg-accent text-accent-fg"
      : activeTab.response.status >= 400
        ? "bg-red-600 text-white"
        : "bg-amber-500 text-white";

  const handleSendToLoadTest = () => {
    setLoadDraft((prev) => ({
      version: (prev?.version ?? 0) + 1,
      name: activeTab.name.trim() || "接口压测任务",
      method: activeTab.method,
      url: activeTab.url.trim(),
      headers: buildEffectiveHeaders(activeTab).map((h) => ({ ...h })),
      body: activeTab.body,
      timeoutMs: Number(activeTab.timeoutMs) || 10000,
      followRedirects: activeTab.followRedirects,
      env: activeTab.env,
    }));
    setTestMode("loadtest");
    onNotify("已将当前 API 请求载入并发压测面板");
  };

  const handleSendToTestSuite = () => {
    setSuiteDraft((prev) => ({
      version: (prev?.version ?? 0) + 1,
      name: activeTab.name.trim() || "接口用例",
      method: activeTab.method,
      url: activeTab.url.trim(),
      headers: buildEffectiveHeaders(activeTab).map((h) => ({ ...h })),
      body: activeTab.body,
      sampleStatus: activeTab.response?.status ?? null,
      sampleBody: activeTab.response?.body ?? null,
      env: activeTab.env,
    }));
    setTestMode("suite");
    onNotify("已将当前 API 请求载入自动化用例面板");
  };

  const filterReplayHeaders = (raw: HttpHeader[]): HttpHeader[] => {
    const skip = new Set([
      "host",
      "content-length",
      "connection",
      "transfer-encoding",
      "accept-encoding",
    ]);
    return raw.filter((h) => !skip.has(h.key.toLowerCase()));
  };

  const handleReplayFromCaptureToApi = (detail: CapturedHttpDetail) => {
    const cleaned = filterReplayHeaders(detail.reqHeaders);
    updateActiveTab({
      savedId: null,
      name: `${detail.summary.method} ${detail.summary.path}`.slice(0, 60),
      method: detail.summary.method,
      url: detail.summary.url,
      params: parseUrlParams(detail.summary.url),
      headers:
        cleaned.length > 0 ? cleaned : [{ key: "Accept", value: "application/json", enabled: true }],
      body: detail.reqBodyTruncated ? "" : (detail.reqBody ?? ""),
      response: null,
    });
    setReqTab(detail.reqBody ? "body" : "headers");
    setRespCollapsed(false);
    setError(null);
    setTestMode("api");
    onNotify(`已从抓包回放至 API 调试：${detail.summary.method} ${detail.summary.path}`);
  };

  const handleReplayFromCaptureToLoadTest = (detail: CapturedHttpDetail) => {
    setLoadDraft((prev) => ({
      version: (prev?.version ?? 0) + 1,
      name: `${detail.summary.method} ${detail.summary.path}`.slice(0, 60),
      method: detail.summary.method,
      url: detail.summary.url,
      headers: filterReplayHeaders(detail.reqHeaders),
      body: detail.reqBodyTruncated ? "" : (detail.reqBody ?? ""),
      timeoutMs: 10000,
      followRedirects: true,
      env: "dev",
    }));
    setTestMode("loadtest");
    onNotify(`已将抓包请求加入并发压测：${detail.summary.method} ${detail.summary.path}`);
  };

  const modeSwitchBar = (
    <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-canvas/55 px-4 py-2">
      <div className="inline-flex items-center gap-1 overflow-x-auto rounded-xl border border-slate-800/80 bg-elevated/75 p-1 text-xs">
        {[
          { id: "api" as const, label: "API 调试 & cURL", icon: Send },
          { id: "capture" as const, label: "MITM 抓包", icon: Radar },
          { id: "loadtest" as const, label: "并发压测", icon: Gauge },
          { id: "suite" as const, label: "自动化用例", icon: ListChecks },
        ].map(({ id, label, icon: Icon }) => {
          const active = testMode === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTestMode(id)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 font-medium transition ${
                active
                  ? "bg-panel font-semibold text-accent shadow-2xs ring-1 ring-slate-800/80"
                  : "text-slate-500 hover:text-slate-100"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );

  const activeParamsCount = activeTab.params.filter((p) => p.enabled && p.key.trim()).length;
  const activeHeadersCount = activeTab.headers.filter((h) => h.enabled && h.key.trim()).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {modeSwitchBar}

      {(testMode === "suite" || mountedModes.suite) && (
        <div
          hidden={testMode !== "suite"}
          className={testMode === "suite" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <TestSuitePanel draft={suiteDraft} onNotify={onNotify} />
        </div>
      )}

      {(testMode === "capture" || mountedModes.capture) && (
        <div
          hidden={testMode !== "capture"}
          className={testMode === "capture" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <MitmCapturePanel
            isActive={isActive && testMode === "capture"}
            onReplayToApi={handleReplayFromCaptureToApi}
            onReplayToLoadTest={handleReplayFromCaptureToLoadTest}
            onNotify={onNotify}
          />
        </div>
      )}

      {(testMode === "loadtest" || mountedModes.loadtest) && (
        <div
          hidden={testMode !== "loadtest"}
          className={testMode === "loadtest" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
        >
          <LoadTestPanel draft={loadDraft} onNotify={onNotify} />
        </div>
      )}

      <div
        hidden={testMode !== "api"}
        className={testMode === "api" ? "flex min-h-0 flex-1 overflow-hidden" : "hidden"}
      >
        {/* 左侧可折叠加密 API 集合栏 */}
        {collectionOpen && (
          <aside className="flex w-52 shrink-0 flex-col border-r border-slate-800 bg-panel">
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-slate-800 px-3">
              <span className="truncate text-xs font-semibold text-slate-200">
                加密请求集合 · {savedList.length}
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  title="新建请求标签"
                  onClick={handleCreateTab}
                  className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-accent"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title="折叠请求集合栏"
                  onClick={() => setCollectionOpen(false)}
                  className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
              {savedList.length === 0 ? (
                <div className="p-3 text-center text-[11px] leading-relaxed text-slate-500">
                  点击右侧「加密保存」将当前请求加密存入本地保险库
                </div>
              ) : (
                savedList.map((item) => {
                  const active = activeTab.savedId === item.id;
                  return (
                    <div
                      key={item.id}
                      onClick={() => handleLoadSaved(item)}
                      className={`group flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs transition ${
                        active
                          ? "bg-accent-soft font-semibold text-accent"
                          : "text-slate-300 hover:bg-elevated"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-bold ${
                              METHOD_BADGE[item.method] ?? "bg-elevated text-slate-400"
                            }`}
                          >
                            {item.method}
                          </span>
                          <span className="truncate">{item.name}</span>
                        </div>
                        <div className="mt-0.5 truncate pl-0.5 text-[10px] font-normal text-slate-500">
                          {item.folder}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteSaved(item);
                        }}
                        className="ml-1 rounded p-1 text-slate-400 opacity-0 hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100"
                        title="删除请求"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* 右侧主区域：多标签页栏 + 精简请求行 + 1:1 分栏 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* 多请求 Tab 栏 */}
          <div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-elevated/40 px-2">
            {!collectionOpen && (
              <button
                type="button"
                title="展开请求集合栏"
                onClick={() => setCollectionOpen(true)}
                className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-800 bg-panel text-slate-400 hover:text-accent"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            )}
            {apiTabs.map((tab) => {
              const active = tab.tabId === activeTab.tabId;
              return (
                <div
                  key={tab.tabId}
                  onClick={() => setActiveTabId(tab.tabId)}
                  className={`group flex max-w-48 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-2.5 py-1.5 text-xs transition ${
                    active
                      ? "border-slate-800 bg-panel font-semibold text-slate-100"
                      : "border-transparent text-slate-500 hover:bg-panel/60 hover:text-slate-200"
                  }`}
                >
                  <span
                    className={`font-mono text-[10px] font-bold ${
                      METHOD_COLOR[tab.method] ?? "text-slate-400"
                    }`}
                  >
                    {tab.method}
                  </span>
                  <span className="truncate">{tab.name || "未命名请求"}</span>
                  <button
                    type="button"
                    aria-label={`关闭 ${tab.name || "未命名请求"}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(tab.tabId);
                    }}
                    className="rounded p-0.5 text-slate-400 hover:bg-elevated hover:text-slate-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              title="新建请求标签"
              aria-label="新建请求标签"
              onClick={handleCreateTab}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-panel hover:text-accent"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* 精简请求元数据行 */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-panel px-4 py-1.5">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={activeTab.name}
                onChange={(e) => updateActiveTab({ name: e.target.value })}
                placeholder="请求名称"
                className="w-44 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-xs font-semibold text-slate-100 outline-none transition hover:border-slate-800 focus:border-accent focus:bg-elevated/40"
              />
              <input
                type="text"
                value={activeTab.folder}
                onChange={(e) => updateActiveTab({ folder: e.target.value })}
                placeholder="分组名"
                className="w-24 rounded-md border border-slate-800 bg-elevated/40 px-2 py-1 text-[11px] text-slate-400 outline-none focus:border-accent focus:bg-panel"
              />
              <select
                value={activeTab.env}
                onChange={(e) => updateActiveTab({ env: e.target.value as EnvironmentTag })}
                aria-label="请求环境"
                className="rounded-md border border-slate-800 bg-elevated/40 px-2 py-1 text-[11px] text-slate-300 outline-none focus:border-accent"
              >
                <option value="dev">DEV</option>
                <option value="test">TEST</option>
                <option value="staging">STAGING</option>
                <option value="prod">PROD 红线</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCurlModalOpen(true)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-panel px-2.5 py-1 text-xs text-slate-300 hover:bg-elevated"
              >
                <FileCode2 className="h-3.5 w-3.5" />
                导入 cURL
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveRequest()}
                className="inline-flex items-center gap-1 rounded-md border border-accent-border bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent hover:brightness-95 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? "保存中..." : "加密保存"}
              </button>
              <div className="relative" ref={moreMenuRef}>
                <button
                  type="button"
                  aria-label="更多"
                  onClick={() => setMoreMenuOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-panel px-2 py-1 text-xs text-slate-400 hover:bg-elevated hover:text-slate-100"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                  <span>更多</span>
                </button>
                {moreMenuOpen && (
                  <div className="absolute right-0 top-8 z-30 w-48 rounded-xl border border-slate-800 bg-surface p-1 shadow-xl">
                    <button
                      type="button"
                      onClick={() => void handleExportCurl()}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <Code2 className="h-3.5 w-3.5 text-slate-400" />
                      导出 cURL
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExportSnippet("fetch")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <FileCode2 className="h-3.5 w-3.5 text-slate-400" />
                      导出 fetch (JS)
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExportSnippet("python")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <FileCode2 className="h-3.5 w-3.5 text-slate-400" />
                      导出 Python requests
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExportSnippet("go")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <FileCode2 className="h-3.5 w-3.5 text-slate-400" />
                      导出 Go net/http
                    </button>
                    <div className="my-1 border-t border-slate-800" />
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        updateActiveTab({ ...createEmptyTab(activeTab.tabId) });
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-elevated"
                    >
                      <Trash2 className="h-3.5 w-3.5 text-slate-400" />
                      重置当前请求
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 一体化复合 Method + URL + 环境 + 发送栏（支持直接粘贴 cURL 自动识别） */}
          <div className="flex shrink-0 items-center gap-2 border-b border-slate-800 bg-panel px-4 py-2.5">
            <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-xl border border-slate-700 bg-code transition focus-within:border-accent focus-within:bg-panel focus-within:ring-2 focus-within:ring-accent/15">
              <select
                value={activeTab.method}
                onChange={(e) => updateActiveTab({ method: e.target.value })}
                aria-label="HTTP 方法"
                className={`w-24 shrink-0 border-r border-slate-800 bg-transparent px-2.5 py-2 font-mono text-xs font-bold outline-none ${
                  METHOD_COLOR[activeTab.method] ?? "text-slate-100"
                }`}
              >
                {HTTP_METHODS.map((m) => (
                  <option key={m} value={m} className="bg-surface text-slate-100">
                    {m}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={activeTab.url}
                onChange={(e) => {
                  const nextUrl = e.target.value;
                  updateActiveTab({
                    url: nextUrl,
                    params: parseUrlParams(nextUrl),
                  });
                }}
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData("text");
                  if (pasted.trim().toLowerCase().startsWith("curl ")) {
                    e.preventDefault();
                    void parseCurlAndApply(pasted.trim(), false);
                  }
                }}
                onKeyDown={(e) => e.key === "Enter" && void handleSend()}
                placeholder="输入请求 URL，或直接粘贴 cURL 自动解析"
                className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-xs text-slate-100 outline-none placeholder:font-sans placeholder:text-slate-500"
              />
              <button
                type="button"
                disabled={sending}
                onClick={() => void handleSend()}
                className="m-1 inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg transition hover:bg-accent-hover disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {sending ? "发送中..." : "发送"}
              </button>
            </div>
            <button
              type="button"
              title={respCollapsed ? "展开响应栏" : "折叠响应栏"}
              onClick={() => setRespCollapsed((v) => !v)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-800 bg-panel text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              {respCollapsed ? (
                <PanelRightOpen className="h-4 w-4" />
              ) : (
                <PanelRightClose className="h-4 w-4" />
              )}
            </button>
          </div>

          {error && (
            <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
              {error}
            </div>
          )}

          {/* 下方左右 1:1 分栏：左请求配置 / 右响应检视 */}
          <div
            className={`grid min-h-0 flex-1 grid-cols-1 divide-y divide-slate-800 overflow-hidden ${
              respCollapsed ? "" : "lg:grid-cols-2 lg:divide-x lg:divide-y-0"
            }`}
          >
            {/* 左栏：请求配置 */}
            <div className="flex min-h-0 flex-col overflow-hidden bg-panel">
              <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4">
                <div className="flex gap-4 overflow-x-auto text-xs">
                  {(
                    [
                      ["params", activeParamsCount > 0 ? `Params (${activeParamsCount})` : "Params"],
                      ["headers", `Headers (${activeHeadersCount})`],
                      ["body", "Body"],
                      ["auth", "授权"],
                      ["settings", "设置"],
                    ] as const
                  ).map(([tabId, label]) => (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => setReqTab(tabId)}
                      className={`shrink-0 border-b-2 py-2.5 font-medium transition ${
                        reqTab === tabId
                          ? "border-accent font-semibold text-accent"
                          : "border-transparent text-slate-400 hover:text-slate-100"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {reqTab === "body" && (
                  <div className="flex items-center gap-1.5">
                    <div className="inline-flex items-center gap-0.5 rounded-md bg-elevated p-0.5 text-[10px]">
                      <button
                        type="button"
                        onClick={() => updateActiveTab({ bodyMode: "raw" })}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          activeTab.bodyMode === "raw"
                            ? "bg-panel text-accent shadow-2xs"
                            : "text-slate-400 hover:text-slate-100"
                        }`}
                      >
                        Raw / JSON
                      </button>
                      <button
                        type="button"
                        onClick={() => updateActiveTab({ bodyMode: "form" })}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          activeTab.bodyMode === "form"
                            ? "bg-panel text-accent shadow-2xs"
                            : "text-slate-400 hover:text-slate-100"
                        }`}
                      >
                        x-www-form-urlencoded
                      </button>
                    </div>
                    {activeTab.bodyMode === "raw" && (
                      <button
                        type="button"
                        onClick={handleFormatJsonBody}
                        className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[10px] text-slate-300 hover:bg-elevated"
                      >
                        格式化 JSON
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="flex-1 overflow-auto p-3.5">
                {reqTab === "params" && (
                  <KvTableEditor
                    rows={activeTab.params}
                    keyPlaceholder="参数名"
                    valuePlaceholder="参数值"
                    addLabel="+ 添加参数"
                    onChange={(nextParams) => {
                      updateActiveTab((prev) => ({
                        ...prev,
                        params: nextParams,
                        url: syncParamsToUrl(prev.url, nextParams),
                      }));
                    }}
                  />
                )}

                {reqTab === "headers" && (
                  <KvTableEditor
                    rows={activeTab.headers}
                    keyPlaceholder="Header 名称"
                    valuePlaceholder="Header 值"
                    addLabel="+ 添加 Header"
                    onChange={(nextHeaders) => updateActiveTab({ headers: nextHeaders })}
                  />
                )}

                {reqTab === "body" &&
                  (activeTab.bodyMode === "form" ? (
                    <KvTableEditor
                      rows={activeTab.formParams}
                      keyPlaceholder="表单字段名"
                      valuePlaceholder="表单字段值"
                      addLabel="+ 添加表单字段"
                      onChange={(nextForm) => updateActiveTab({ formParams: nextForm })}
                    />
                  ) : (
                    <textarea
                      value={activeTab.body}
                      onChange={(e) => updateActiveTab({ body: e.target.value })}
                      placeholder='{"hello":"oxihelm"}'
                      className="h-full min-h-[220px] w-full resize-none rounded-xl border border-slate-800 bg-code p-3.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                    />
                  ))}

                {reqTab === "auth" && (
                  <div className="space-y-3 text-xs">
                    <div className="inline-flex rounded-lg bg-elevated p-0.5">
                      {(
                        [
                          ["none", "无认证"],
                          ["bearer", "Bearer Token"],
                          ["basic", "Basic Auth"],
                        ] as const
                      ).map(([aid, alabel]) => (
                        <button
                          key={aid}
                          type="button"
                          onClick={() => updateActiveTab({ authType: aid })}
                          className={`rounded-md px-3 py-1 font-medium transition ${
                            activeTab.authType === aid
                              ? "bg-panel font-semibold text-slate-100 shadow-xs"
                              : "text-slate-400 hover:text-slate-200"
                          }`}
                        >
                          {alabel}
                        </button>
                      ))}
                    </div>

                    {activeTab.authType === "bearer" && (
                      <div className="space-y-1">
                        <label className="block text-[11px] text-slate-500">Token</label>
                        <input
                          type="password"
                          value={activeTab.authToken}
                          onChange={(e) => updateActiveTab({ authToken: e.target.value })}
                          placeholder="输入 Bearer Token，发送时自动注入 Authorization 头"
                          className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                        />
                      </div>
                    )}

                    {activeTab.authType === "basic" && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-slate-500">用户名</label>
                          <input
                            type="text"
                            value={activeTab.authUser}
                            onChange={(e) => updateActiveTab({ authUser: e.target.value })}
                            className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-slate-500">密码</label>
                          <input
                            type="password"
                            value={activeTab.authPass}
                            onChange={(e) => updateActiveTab({ authPass: e.target.value })}
                            className="w-full rounded-lg border border-slate-700 bg-code px-3 py-2 text-xs text-slate-100 outline-none focus:border-accent"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {reqTab === "settings" && (
                  <div className="space-y-3 text-xs text-slate-300">
                    <label className="flex items-center gap-2.5">
                      <span className="w-28 text-slate-500">超时时间 (ms)</span>
                      <input
                        type="number"
                        min={500}
                        max={120000}
                        value={activeTab.timeoutMs}
                        onChange={(e) => updateActiveTab({ timeoutMs: Number(e.target.value) })}
                        className="w-28 rounded-lg border border-slate-700 bg-code px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
                      />
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={activeTab.followRedirects}
                        onChange={(e) => updateActiveTab({ followRedirects: e.target.checked })}
                        className="accent-accent"
                      />
                      <span>自动跟随 3xx 重定向</span>
                    </label>
                  </div>
                )}
              </div>
            </div>

            {/* 右栏：响应检视区 */}
            {!respCollapsed && (
              <div className="flex min-h-0 flex-col overflow-hidden bg-panel">
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4">
                  <div className="flex items-center gap-4 text-xs">
                    {activeTab.response ? (
                      (
                        [
                          ["pretty", "Pretty JSON"],
                          ["raw", "Raw"],
                          ["headers", `Headers (${activeTab.response.headers.length})`],
                        ] as const
                      ).map(([tabId, label]) => (
                        <button
                          key={tabId}
                          type="button"
                          onClick={() => setRespTab(tabId)}
                          className={`border-b-2 py-2.5 font-medium transition ${
                            respTab === tabId
                              ? "border-accent font-semibold text-accent"
                              : "border-transparent text-slate-400 hover:text-slate-100"
                          }`}
                        >
                          {label}
                        </button>
                      ))
                    ) : (
                      <span className="py-2.5 font-semibold text-slate-400">响应</span>
                    )}
                  </div>

                  {/* 将「加入压测 / 生成用例」下沉至响应栏右上角，克制无框次级动作 */}
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={handleSendToLoadTest}
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-slate-400 transition hover:bg-elevated hover:text-accent"
                    >
                      <Gauge className="h-3.5 w-3.5" />
                      加入压测
                    </button>
                    <button
                      type="button"
                      onClick={handleSendToTestSuite}
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-slate-400 transition hover:bg-elevated hover:text-sky-400"
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                      生成用例
                    </button>
                  </div>
                </div>

                {activeTab.response ? (
                  <>
                    <div className="flex shrink-0 items-center justify-between border-b border-slate-800/70 bg-elevated/35 px-4 py-1.5 text-[11px]">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] font-bold ${statusColor}`}
                        >
                          {activeTab.response.status} {activeTab.response.statusText}
                        </span>
                        <span className="font-mono tabular-nums text-slate-500">
                          {activeTab.response.elapsedMs} ms
                        </span>
                        <span className="font-mono tabular-nums text-slate-500">
                          {(activeTab.response.sizeBytes / 1024).toFixed(2)} KB
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(prettyBody);
                          onNotify("已复制响应正文");
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-[10px] text-slate-300 hover:bg-elevated"
                      >
                        <ClipboardCopy className="h-3 w-3" />
                        复制
                      </button>
                    </div>
                    <div className="flex-1 overflow-auto p-3.5">
                      {respTab === "headers" ? (
                        <div className="divide-y divide-slate-800/70 rounded-xl border border-slate-800 bg-code px-3 py-1 font-mono text-xs">
                          {activeTab.response.headers.map((h, i) => (
                            <div key={i} className="flex gap-3 py-1.5">
                              <span className="w-44 shrink-0 font-semibold text-slate-300">
                                {h.key}
                              </span>
                              <span className="break-all text-slate-400">{h.value}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <pre className="whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-code p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                          {respTab === "pretty" ? prettyBody : activeTab.response.body}
                        </pre>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-800 bg-elevated/60 font-mono text-sm font-bold text-slate-400">
                      &#123;-&#125;
                    </div>
                    <div className="text-sm font-semibold text-slate-200">等待发送请求</div>
                    <div className="text-xs text-slate-500">
                      输入 URL 或粘贴 cURL，在地址栏按 Enter 发送
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 导入 cURL 弹窗 */}
      {curlModalOpen && (
        <ModalBackdrop
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClose={() => setCurlModalOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100">导入 cURL 命令</h3>
              <button
                type="button"
                onClick={() => setCurlModalOpen(false)}
                className="rounded-full bg-elevated p-1 text-slate-400 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={6}
              value={curlText}
              onChange={(e) => setCurlText(e.target.value)}
              placeholder={"curl -X POST https://api.example.com/v1/demo \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"hello\":\"world\"}'"}
              className="w-full rounded-xl border border-slate-700 bg-code p-3 font-mono text-xs text-slate-100 outline-none focus:border-accent"
              autoFocus
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCurlModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-panel px-3.5 py-1.5 text-xs text-slate-300 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void parseCurlAndApply(curlText, true)}
                className="rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                解析并填入
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消拦截请求");
          }}
          onConfirm={(phrase) => {
            const action = pendingRisk.run;
            setPendingRisk(null);
            void action(phrase);
          }}
        />
      )}
    </div>
  );
}
