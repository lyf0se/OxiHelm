import { useCallback, useEffect, useState } from "react";
import {
  ClipboardCopy,
  Code2,
  FileCode2,
  Gauge,
  ListChecks,
  Plus,
  Radar,
  Save,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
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
  onNotify: (msg: string) => void;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const METHOD_COLOR: Record<string, string> = {
  GET: "text-emerald-400",
  POST: "text-amber-400",
  PUT: "text-blue-400",
  PATCH: "text-purple-400",
  DELETE: "text-red-400",
  HEAD: "text-slate-300",
  OPTIONS: "text-cyan-400",
};

/**
 * 测试实验室：真实 HTTP API 请求调试、cURL 导入导出与 AES-256-GCM 加密集合管理。
 */
export function TestWorkbench({ onNotify }: TestWorkbenchProps) {
  const [testMode, setTestMode] = useState<"api" | "capture" | "loadtest" | "suite">("api");
  const [loadDraft, setLoadDraft] = useState<LoadTestDraft | null>(null);
  const [suiteDraft, setSuiteDraft] = useState<TestSuiteDraft | null>(null);
  const [savedList, setSavedList] = useState<SavedHttpRequest[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [folder, setFolder] = useState("默认集合");
  const [name, setName] = useState("未命名请求");
  const [method, setMethod] = useState("GET");
  const [url, setUrl] = useState("https://httpbin.org/get");
  const [headers, setHeaders] = useState<HttpHeader[]>([
    { key: "Accept", value: "application/json", enabled: true },
  ]);
  const [body, setBody] = useState("");
  const [timeoutMs, setTimeoutMs] = useState(15000);
  const [followRedirects, setFollowRedirects] = useState(true);
  const [env, setEnv] = useState<EnvironmentTag>("dev");

  const [reqTab, setReqTab] = useState<"headers" | "body" | "settings">("headers");
  const [respTab, setRespTab] = useState<"pretty" | "raw" | "headers">("pretty");
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<HttpResponseResult | null>(null);

  const [curlModalOpen, setCurlModalOpen] = useState(false);
  const [curlText, setCurlText] = useState("");

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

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

  const buildRequestInput = (confirmed: boolean, confirmPhrase?: string): HttpRequestInput => ({
    id: activeId,
    name: name.trim() || "未命名请求",
    method,
    url: url.trim(),
    headers,
    body: body.trim() ? body : null,
    timeoutMs: Number(timeoutMs) || 15000,
    followRedirects,
    env,
    confirmed,
    confirmPhrase: confirmPhrase ?? null,
  });

  const handleLoadSaved = (item: SavedHttpRequest) => {
    setActiveId(item.id);
    setFolder(item.folder);
    setName(item.name);
    setMethod(item.method);
    setUrl(item.url);
    setHeaders(item.headers.length > 0 ? item.headers : [{ key: "", value: "", enabled: true }]);
    setBody(item.body ?? "");
    setError(null);
  };

  const handleNewRequest = () => {
    setActiveId(null);
    setName("未命名请求");
    setMethod("GET");
    setUrl("https://httpbin.org/get");
    setHeaders([{ key: "Accept", value: "application/json", enabled: true }]);
    setBody("");
    setResponse(null);
    setError(null);
  };

  const handleSaveRequest = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await oxiBridge.saveHttpRequest({
        id: activeId,
        folder,
        name: name.trim() || url.trim() || "未命名请求",
        method,
        url,
        headers: headers.filter((h) => h.key.trim().length > 0),
        body: body.trim() ? body : null,
      });
      setActiveId(saved.id);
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
      if (activeId === item.id) handleNewRequest();
      await loadCollection();
      onNotify(`已删除请求「${item.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sendDirect = async (confirmed: boolean, confirmPhrase?: string) => {
    setSending(true);
    setError(null);
    try {
      const res = await oxiBridge.httpSendRequest(buildRequestInput(confirmed, confirmPhrase));
      setResponse(res);
      setRespTab(res.isJson ? "pretty" : "raw");
      onNotify(`响应 ${res.status} ${res.statusText} · ${res.elapsedMs} ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleSend = async () => {
    if (!url.trim()) {
      setError("请输入请求 URL");
      return;
    }
    const req: RiskAssessInput = {
      domain: "http",
      command: `${method} ${url.trim()}`,
      env,
      targetName: name.trim() || url.trim(),
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      setPendingRisk({
        req,
        assessment,
        run: (phrase) => sendDirect(true, phrase),
      });
      return;
    }
    await sendDirect(false);
  };

  const handleImportCurl = async () => {
    setError(null);
    try {
      const parsed = await oxiBridge.httpParseCurl(curlText);
      setActiveId(null);
      setName(parsed.name);
      setMethod(parsed.method);
      setUrl(parsed.url);
      setHeaders(
        parsed.headers.length > 0
          ? parsed.headers
          : [{ key: "Accept", value: "application/json", enabled: true }],
      );
      setBody(parsed.body ?? "");
      if (parsed.body) setReqTab("body");
      setCurlModalOpen(false);
      setCurlText("");
      onNotify(`已成功解析 cURL：${parsed.method} ${parsed.url}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportCurl = async () => {
    try {
      const cmd = await oxiBridge.httpExportCurl(buildRequestInput(false));
      await navigator.clipboard.writeText(cmd);
      onNotify("已复制 cURL 命令到剪贴板");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFormatJsonBody = () => {
    try {
      const parsed = JSON.parse(body);
      setBody(JSON.stringify(parsed, null, 2));
    } catch {
      setError("当前请求体不是合法 JSON，无法格式化");
    }
  };

  const prettyBody = (() => {
    if (!response) return "";
    if (!response.isJson) return response.body;
    try {
      return JSON.stringify(JSON.parse(response.body), null, 2);
    } catch {
      return response.body;
    }
  })();

  const statusColor = !response
    ? ""
    : response.status >= 200 && response.status < 300
      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
      : response.status >= 400
        ? "bg-red-500/15 text-red-300 border-red-500/30"
        : "bg-amber-500/15 text-amber-300 border-amber-500/30";

  const handleSendToLoadTest = () => {
    setLoadDraft((prev) => ({
      version: (prev?.version ?? 0) + 1,
      name: name.trim() || "接口压测任务",
      method,
      url: url.trim(),
      headers: headers.map((h) => ({ ...h })),
      body,
      timeoutMs: Number(timeoutMs) || 10000,
      followRedirects,
      env,
    }));
    setTestMode("loadtest");
    onNotify("已将当前 API 请求载入并发压测面板");
  };

  const handleSendToTestSuite = () => {
    setSuiteDraft((prev) => ({
      version: (prev?.version ?? 0) + 1,
      name: name.trim() || "接口用例",
      method,
      url: url.trim(),
      headers: headers.map((h) => ({ ...h })),
      body,
      sampleStatus: response?.status ?? null,
      sampleBody: response?.body ?? null,
      env,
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
    setActiveId(null);
    setName(`${detail.summary.method} ${detail.summary.path}`.slice(0, 60));
    setMethod(detail.summary.method);
    setUrl(detail.summary.url);
    setHeaders(cleaned.length > 0 ? cleaned : [{ key: "Accept", value: "application/json", enabled: true }]);
    setBody(detail.reqBodyTruncated ? "" : (detail.reqBody ?? ""));
    setReqTab(detail.reqBody ? "body" : "headers");
    setResponse(null);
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
    <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-[#13161C] px-4 py-1.5">
      <div className="flex items-center gap-1.5 text-xs">
        <button
          type="button"
          onClick={() => setTestMode("api")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            testMode === "api"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <Send className="h-3.5 w-3.5" />
          API 调试 &amp; cURL
        </button>
        <button
          type="button"
          onClick={() => setTestMode("capture")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            testMode === "capture"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <Radar className="h-3.5 w-3.5" />
          MITM 抓包
        </button>
        <button
          type="button"
          onClick={() => setTestMode("loadtest")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            testMode === "loadtest"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <Gauge className="h-3.5 w-3.5" />
          并发压测
        </button>
        <button
          type="button"
          onClick={() => setTestMode("suite")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
            testMode === "suite"
              ? "bg-[#E06C3A]/15 text-[#E06C3A]"
              : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          }`}
        >
          <ListChecks className="h-3.5 w-3.5" />
          自动化用例
        </button>
      </div>
      <span className="text-[10px] text-slate-500">
        {testMode === "loadtest"
          ? "Rust 原生异步连接池压测 · 支持 P50/P95/P99 与 Markdown 报告"
          : testMode === "capture"
            ? "纯 Rust ring 本地 MITM 代理 · 一键回放 API 与并发压测"
            : testMode === "suite"
              ? "离线启发式 + 脱敏 BYOK AI 用例生成 · 8 类断言与 Markdown 报告"
              : "AES-256-GCM 加密集合 · 支持 cURL 双向转换"}
      </span>
    </div>
  );

  if (testMode === "suite") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <TestSuitePanel draft={suiteDraft} onNotify={onNotify} />
      </div>
    );
  }

  if (testMode === "capture") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <MitmCapturePanel
          onReplayToApi={handleReplayFromCaptureToApi}
          onReplayToLoadTest={handleReplayFromCaptureToLoadTest}
          onNotify={onNotify}
        />
      </div>
    );
  }

  if (testMode === "loadtest") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {modeSwitchBar}
        <LoadTestPanel draft={loadDraft} onNotify={onNotify} />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {modeSwitchBar}
      <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* 左侧加密 API 集合栏 */}
      <div className="flex w-64 shrink-0 flex-col border-r border-slate-800 bg-[#11141A]">
        <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
          <span className="text-xs font-semibold text-slate-200">
            加密请求集合 · {savedList.length}
          </span>
          <button
            type="button"
            onClick={handleNewRequest}
            className="flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            <Plus className="h-3 w-3" />
            新建
          </button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {savedList.length === 0 ? (
            <div className="p-4 text-center text-[11px] leading-relaxed text-slate-500">
              点击右侧「保存」将当前请求（含 Bearer Token 请求头）加密保存在本地保险库。
            </div>
          ) : (
            savedList.map((item) => (
              <div
                key={item.id}
                onClick={() => handleLoadSaved(item)}
                className={`group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs transition ${
                  activeId === item.id
                    ? "bg-[#E06C3A]/15 text-white"
                    : "text-slate-300 hover:bg-slate-800/70"
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`shrink-0 font-mono text-[10px] font-bold ${
                        METHOD_COLOR[item.method] ?? "text-slate-300"
                      }`}
                    >
                      {item.method}
                    </span>
                    <span className="truncate">{item.name}</span>
                  </div>
                  <div className="truncate text-[10px] text-slate-500">{item.folder}</div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteSaved(item);
                  }}
                  className="ml-1 rounded p-1 text-slate-500 opacity-0 hover:bg-red-500/20 hover:text-red-400 group-hover:opacity-100"
                  title="删除请求"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 右侧请求编辑与响应区 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶部名称/集合/cURL工具条 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#13161C] px-4 py-2">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="请求名称"
              className="w-44 rounded-md border border-slate-700 bg-[#0F1115] px-2.5 py-1 text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
            />
            <input
              type="text"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder="分组名"
              className="w-28 rounded-md border border-slate-700 bg-[#0F1115] px-2 py-1 text-xs text-slate-300 outline-none focus:border-[#E06C3A]"
            />
            <select
              value={env}
              onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
              className="rounded-md border border-slate-700 bg-[#0F1115] px-2 py-1 text-xs text-slate-200 outline-none"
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
              className="flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              导入 cURL
            </button>
            <button
              type="button"
              onClick={() => void handleExportCurl()}
              className="flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
            >
              <Code2 className="h-3.5 w-3.5" />
              导出 cURL
            </button>
            <button
              type="button"
              onClick={handleSendToLoadTest}
              className="flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
            >
              <Gauge className="h-3.5 w-3.5 text-[#E06C3A]" />
              加入压测
            </button>
            <button
              type="button"
              onClick={handleSendToTestSuite}
              className="flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
            >
              <ListChecks className="h-3.5 w-3.5 text-sky-400" />
              生成用例
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveRequest()}
              className="flex items-center gap-1 rounded-md border border-[#E06C3A]/50 bg-[#E06C3A]/15 px-2.5 py-1 text-xs font-medium text-[#E06C3A] hover:bg-[#E06C3A]/25 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? "保存中..." : "加密保存"}
            </button>
          </div>
        </div>

        {/* URL 发送栏 */}
        <div className="flex shrink-0 gap-2 border-b border-slate-800 bg-[#13161C]/60 px-4 py-2.5">
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            className={`w-28 rounded-lg border border-slate-700 bg-[#0B0D11] px-2.5 py-2 font-mono text-xs font-bold outline-none ${
              METHOD_COLOR[method] ?? "text-slate-100"
            }`}
          >
            {HTTP_METHODS.map((m) => (
              <option key={m} value={m} className="bg-[#161920] text-slate-100">
                {m}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void handleSend()}
            placeholder="输入完整 URL，如 https://httpbin.org/get"
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-[#0B0D11] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
          />
          <button
            type="button"
            disabled={sending}
            onClick={() => void handleSend()}
            className="flex items-center gap-1.5 rounded-lg bg-[#E06C3A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#ea7d4f] disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {sending ? "发送中..." : "发送"}
          </button>
        </div>

        {error && (
          <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        {/* 上半部分：请求配置 */}
        <div className="flex h-56 shrink-0 flex-col border-b border-slate-800 bg-[#0F1115]">
          <div className="flex items-center justify-between border-b border-slate-800 px-4">
            <div className="flex gap-4 text-xs">
              {(
                [
                  ["headers", `Headers (${headers.filter((h) => h.enabled && h.key).length})`],
                  ["body", "Body"],
                  ["settings", "设置"],
                ] as const
              ).map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  onClick={() => setReqTab(tabId)}
                  className={`border-b-2 py-2 font-medium transition ${
                    reqTab === tabId
                      ? "border-[#E06C3A] text-[#E06C3A]"
                      : "border-transparent text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {reqTab === "body" && (
              <button
                type="button"
                onClick={handleFormatJsonBody}
                className="rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
              >
                格式化 JSON
              </button>
            )}
          </div>

          <div className="flex-1 overflow-auto p-3">
            {reqTab === "headers" && (
              <div className="space-y-2">
                {headers.map((h, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={h.enabled}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, enabled: e.target.checked } : row,
                          ),
                        )
                      }
                      className="accent-[#E06C3A]"
                    />
                    <input
                      type="text"
                      value={h.key}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, key: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="Header 名称"
                      className="w-48 rounded border border-slate-800 bg-[#161920] px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                    <input
                      type="text"
                      value={h.value}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, value: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="Header 值"
                      className="flex-1 rounded border border-slate-800 bg-[#161920] px-2.5 py-1 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setHeaders((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-red-400"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setHeaders((prev) => [...prev, { key: "", value: "", enabled: true }])
                  }
                  className="rounded-md border border-dashed border-slate-700 px-2.5 py-1 text-[11px] text-slate-400 hover:border-[#E06C3A] hover:text-slate-200"
                >
                  + 添加 Header
                </button>
              </div>
            )}

            {reqTab === "body" && (
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder='{"hello":"oxihelm"}'
                className="h-full w-full resize-none rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
              />
            )}

            {reqTab === "settings" && (
              <div className="flex flex-wrap items-center gap-6 text-xs text-slate-300">
                <label className="flex items-center gap-2">
                  <span>超时时间 (ms)：</span>
                  <input
                    type="number"
                    min={500}
                    max={120000}
                    value={timeoutMs}
                    onChange={(e) => setTimeoutMs(Number(e.target.value))}
                    className="w-28 rounded border border-slate-700 bg-[#161920] px-2 py-1 font-mono text-xs text-slate-100"
                  />
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={followRedirects}
                    onChange={(e) => setFollowRedirects(e.target.checked)}
                    className="accent-[#E06C3A]"
                  />
                  <span>自动跟随 3xx 重定向</span>
                </label>
              </div>
            )}
          </div>
        </div>

        {/* 下半部分：响应检视区 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0F1115]">
          {response ? (
            <>
              <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-[#13161C]/70 px-4">
                <div className="flex items-center gap-4 text-xs">
                  {(
                    [
                      ["pretty", "Pretty JSON"],
                      ["raw", "Raw"],
                      ["headers", `Headers (${response.headers.length})`],
                    ] as const
                  ).map(([tabId, label]) => (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => setRespTab(tabId)}
                      className={`border-b-2 py-2 font-medium transition ${
                        respTab === tabId
                          ? "border-[#E06C3A] text-[#E06C3A]"
                          : "border-transparent text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2.5 text-[11px]">
                  <span className={`rounded-full border px-2 py-0.5 font-mono font-semibold ${statusColor}`}>
                    {response.status} {response.statusText}
                  </span>
                  <span className="font-mono text-slate-400">{response.elapsedMs} ms</span>
                  <span className="font-mono text-slate-400">
                    {(response.sizeBytes / 1024).toFixed(2)} KB
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(prettyBody);
                      onNotify("已复制响应正文");
                    }}
                    className="flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                  >
                    <ClipboardCopy className="h-3 w-3" />
                    复制
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-auto p-3">
                {respTab === "headers" ? (
                  <div className="space-y-1 font-mono text-xs">
                    {response.headers.map((h, i) => (
                      <div key={i} className="flex gap-3 border-b border-slate-800/60 py-1">
                        <span className="w-56 shrink-0 font-semibold text-slate-300">{h.key}</span>
                        <span className="break-all text-slate-400">{h.value}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <pre className="whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-[#0B0D11] p-3 font-mono text-xs leading-relaxed text-slate-100">
                    {respTab === "pretty" ? prettyBody : response.body}
                  </pre>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
              点击「发送」发起真实 HTTP 请求，非只读及生产环境请求将自动触发风控弹窗
            </div>
          )}
        </div>
      </div>

      {/* 导入 cURL 弹窗 */}
      {curlModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#161920] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">导入 cURL 命令</h3>
              <button
                type="button"
                onClick={() => setCurlModalOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={6}
              value={curlText}
              onChange={(e) => setCurlText(e.target.value)}
              placeholder={"curl -X POST https://api.example.com/v1/demo \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"hello\":\"world\"}'"}
              className="w-full rounded-lg border border-slate-700 bg-[#0B0D11] p-3 font-mono text-xs text-slate-100 outline-none focus:border-[#E06C3A]"
              autoFocus
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCurlModalOpen(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleImportCurl()}
                className="rounded-lg bg-[#E06C3A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#ea7d4f]"
              >
                解析并填入
              </button>
            </div>
          </div>
        </div>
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
    </div>
  );
}
