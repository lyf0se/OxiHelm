import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ClipboardCopy,
  Download,
  ListChecks,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  XCircle,
} from "lucide-react";
import { RiskConfirmModal } from "../components/RiskConfirmModal";
import { oxiBridge } from "../lib/bridge";
import type {
  ApiTestCase,
  AssertionKind,
  EnvironmentTag,
  HttpHeader,
  RiskAssessInput,
  RiskAssessment,
  TestAssertion,
  TestCaseCategory,
  TestSuiteRunResult,
} from "../types/oxihelm";

export interface TestSuiteDraft {
  version: number;
  name: string;
  method: string;
  url: string;
  headers: HttpHeader[];
  body: string;
  sampleStatus: number | null;
  sampleBody: string | null;
  env: EnvironmentTag;
}

interface TestSuitePanelProps {
  draft: TestSuiteDraft | null;
  onNotify: (msg: string) => void;
}

const CATEGORY_META: Record<TestCaseCategory, { label: string; cls: string }> = {
  positive: {
    label: "正向",
    cls: "border-accent-border bg-accent-soft text-accent",
  },
  negative: {
    label: "负向",
    cls: "border-amber-500/35 bg-amber-500/10 text-amber-400",
  },
  boundary: {
    label: "边界",
    cls: "border-sky-500/35 bg-sky-500/10 text-sky-400",
  },
  security: {
    label: "安全",
    cls: "border-red-500/35 bg-red-500/10 text-red-400",
  },
};

const ASSERTION_OPTIONS: { value: AssertionKind; label: string; needTarget: boolean }[] = [
  { value: "status_equals", label: "状态码等于", needTarget: false },
  { value: "status_in_range", label: "状态码区间", needTarget: false },
  { value: "response_time_lt_ms", label: "耗时小于(ms)", needTarget: false },
  { value: "body_contains", label: "响应体包含", needTarget: false },
  { value: "body_not_contains", label: "响应体不含", needTarget: false },
  { value: "header_equals", label: "响应头等于", needTarget: true },
  { value: "json_path_equals", label: "JSON 路径等于", needTarget: true },
  { value: "json_path_exists", label: "JSON 路径存在", needTarget: true },
];

const METHOD_OPTIONS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/**
 * 自动化测试用例生成与断言执行面板（带计数分类芯片筛选 + 离线启发式与脱敏 AI 生成）。
 */
export function TestSuitePanel({ draft, onNotify }: TestSuitePanelProps) {
  const [suiteName, setSuiteName] = useState("API 自动化回归套件");
  const [env, setEnv] = useState<EnvironmentTag>("dev");
  const [categoryFilter, setCategoryFilter] = useState<"all" | TestCaseCategory>("all");
  const [cases, setCases] = useState<ApiTestCase[]>([]);
  const [genNotice, setGenNotice] = useState<string | null>(null);
  const [generating, setGenerating] = useState<"offline" | "ai" | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<TestSuiteRunResult | null>(null);

  const [pendingRisk, setPendingRisk] = useState<{
    req: RiskAssessInput;
    assessment: RiskAssessment;
    run: (phrase?: string) => Promise<void>;
  } | null>(null);

  useEffect(() => {
    if (!draft) return;
    setSuiteName(`${draft.name || "接口"} · 自动化套件`);
    setEnv(draft.env);
    setError(null);
  }, [draft]);

  const categoryCounts = useMemo(() => {
    const counts: Record<TestCaseCategory, number> = {
      positive: 0,
      negative: 0,
      boundary: 0,
      security: 0,
    };
    cases.forEach((c) => {
      if (counts[c.category] !== undefined) counts[c.category] += 1;
    });
    return counts;
  }, [cases]);

  const visibleCases = useMemo(
    () =>
      categoryFilter === "all"
        ? cases
        : cases.filter((c) => c.category === categoryFilter),
    [cases, categoryFilter],
  );

  const handleGenerate = async (useAi: boolean) => {
    const baseUrl = draft?.url?.trim() || "https://httpbin.org/get";
    const baseMethod = draft?.method || "GET";
    const baseName = draft?.name?.trim() || "目标接口";
    setGenerating(useAi ? "ai" : "offline");
    setError(null);
    setGenNotice(null);
    try {
      const res = await oxiBridge.testGenerateCases({
        name: baseName,
        method: baseMethod,
        url: baseUrl,
        headers: draft?.headers ?? [],
        body: draft?.body?.trim() ? draft.body : null,
        sampleResponseStatus: draft?.sampleStatus ?? null,
        sampleResponseBody: draft?.sampleBody ?? null,
        useAi,
      });
      setCases(res.cases);
      setRunResult(null);
      setGenNotice(res.notice ?? null);
      onNotify(
        res.source === "ai"
          ? `AI（${res.model ?? "BYOK"}）已生成 ${res.cases.length} 条用例`
          : `离线引擎已生成 ${res.cases.length} 条测试用例`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(null);
    }
  };

  const handleAddCase = () => {
    setCases((prev) => [
      ...prev,
      {
        id: `case-${Date.now()}-${prev.length}`,
        name: `自定义用例 #${prev.length + 1}`,
        category: "positive",
        description: "自定义接口断言验证",
        method: draft?.method || "GET",
        url: draft?.url || "https://httpbin.org/get",
        headers: draft?.headers ? draft.headers.map((h) => ({ ...h })) : [],
        body: draft?.body || null,
        assertions: [
          {
            kind: "status_in_range",
            target: null,
            expected: "200..299",
          },
        ],
      },
    ]);
  };

  const updateCase = (id: string, patch: Partial<ApiTestCase>) => {
    setCases((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const removeCase = (id: string) => {
    setCases((prev) => prev.filter((c) => c.id !== id));
  };

  const addAssertion = (caseId: string) => {
    setCases((prev) =>
      prev.map((c) =>
        c.id === caseId
          ? {
              ...c,
              assertions: [
                ...c.assertions,
                { kind: "status_equals", target: null, expected: "200" },
              ],
            }
          : c,
      ),
    );
  };

  const updateAssertion = (caseId: string, idx: number, patch: Partial<TestAssertion>) => {
    setCases((prev) =>
      prev.map((c) =>
        c.id === caseId
          ? {
              ...c,
              assertions: c.assertions.map((a, i) => (i === idx ? { ...a, ...patch } : a)),
            }
          : c,
      ),
    );
  };

  const removeAssertion = (caseId: string, idx: number) => {
    setCases((prev) =>
      prev.map((c) =>
        c.id === caseId
          ? { ...c, assertions: c.assertions.filter((_, i) => i !== idx) }
          : c,
      ),
    );
  };

  const runSuiteDirect = async (confirmed: boolean, confirmPhrase?: string) => {
    setRunning(true);
    setError(null);
    try {
      const res = await oxiBridge.testRunSuite({
        suiteName: suiteName.trim() || "API 自动化测试套件",
        cases,
        timeoutMs: 15000,
        followRedirects: true,
        env,
        confirmed,
        confirmPhrase: confirmPhrase ?? null,
      });
      setRunResult(res);
      onNotify(
        `测试套件完成：通过 ${res.passedCases}/${res.totalCases}（${res.passRatePct}%）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleRunSuite = async () => {
    if (cases.length === 0) {
      setError("请先生成或添加至少 1 条测试用例");
      return;
    }
    const hasWrite = cases.some(
      (c) => !["GET", "HEAD", "OPTIONS"].includes(c.method.trim().toUpperCase()),
    );
    const req: RiskAssessInput = {
      domain: "http",
      command: `TESTSUITE ${hasWrite ? "WRITE" : "READONLY"} CASES=${cases.length} ${cases[0].url}`,
      env,
      targetName: suiteName.trim() || cases[0].url,
    };
    const assessment = await oxiBridge.assessCommandRisk(req);
    if (assessment.requiresConfirmation) {
      setPendingRisk({
        req,
        assessment,
        run: (phrase) => runSuiteDirect(true, phrase),
      });
      return;
    }
    await runSuiteDirect(false);
  };

  const handleCopyReport = async () => {
    if (!runResult) return;
    try {
      await navigator.clipboard.writeText(runResult.markdownReport);
      onNotify("已复制自动化测试 Markdown 报告");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadReport = () => {
    if (!runResult) return;
    const blob = new Blob([runResult.markdownReport], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(runResult.suiteName || "oxihelm-suite").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "_")}.md`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify("已导出自动化测试 Markdown 报告");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel">
      {/* 顶部控制栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={suiteName}
            onChange={(e) => setSuiteName(e.target.value)}
            placeholder="测试套件名称"
            className="w-56 rounded-lg border border-slate-700 bg-elevated/40 px-2.5 py-1 text-xs font-semibold text-slate-100 outline-none focus:border-accent focus:bg-panel"
          />
          <select
            value={env}
            onChange={(e) => setEnv(e.target.value as EnvironmentTag)}
            aria-label="测试套件环境"
            className="rounded-lg border border-slate-700 bg-elevated/40 px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent"
          >
            <option value="dev">DEV</option>
            <option value="test">TEST</option>
            <option value="staging">STAGING</option>
            <option value="prod">PROD 红线</option>
          </select>
          <span className="hidden text-[11px] text-slate-500 xl:inline">
            基准：{draft ? `${draft.method} ${draft.url}` : "未载入（默认 httpbin）"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={generating !== null}
            onClick={() => void handleGenerate(false)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated disabled:opacity-50"
          >
            <Wand2 className="h-3.5 w-3.5 text-sky-400" />
            {generating === "offline" ? "生成中..." : "本地模板生成"}
          </button>
          <button
            type="button"
            disabled={generating !== null}
            onClick={() => void handleGenerate(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-purple-500/35 bg-purple-500/10 px-2.5 py-1.5 text-xs font-medium text-purple-400 hover:bg-purple-500/20 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {generating === "ai" ? "AI 生成中..." : "AI 智能生成"}
          </button>
          <button
            type="button"
            onClick={handleAddCase}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1.5 text-xs text-slate-200 hover:bg-elevated"
          >
            <Plus className="h-3.5 w-3.5" />
            手动添加
          </button>
          <button
            type="button"
            disabled={running || cases.length === 0}
            onClick={() => void handleRunSuite()}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {running ? "执行中..." : "执行全部用例"}
          </button>
        </div>
      </div>

      {/* 分类计数芯片过滤栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-800 bg-elevated/35 px-4 py-2 text-xs">
        {[
          { id: "all" as const, label: `全部 (${cases.length})` },
          { id: "positive" as const, label: `正向 (${categoryCounts.positive})` },
          { id: "negative" as const, label: `负向 (${categoryCounts.negative})` },
          { id: "boundary" as const, label: `边界 (${categoryCounts.boundary})` },
          { id: "security" as const, label: `安全 (${categoryCounts.security})` },
        ].map((chip) => {
          const active = categoryFilter === chip.id;
          return (
            <button
              key={chip.id}
              type="button"
              onClick={() => setCategoryFilter(chip.id)}
              className={`rounded-full px-3 py-1 text-[11px] font-medium transition ${
                active
                  ? "border border-accent-border bg-accent-soft font-semibold text-accent"
                  : "border border-slate-800 bg-panel text-slate-400 hover:text-slate-100"
              }`}
            >
              {chip.label}
            </button>
          );
        })}
      </div>

      {genNotice && (
        <div className="shrink-0 border-b border-sky-500/25 bg-sky-500/10 px-4 py-1.5 text-[11px] text-sky-400">
          {genNotice}
        </div>
      )}

      {error && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {/* 主内容区 */}
      <div className="flex min-h-0 flex-1 overflow-y-auto bg-canvas/45">
        <div className="flex-1 space-y-4 p-4">
          {runResult && (
            <div className="space-y-3 rounded-xl border border-slate-800 bg-surface p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span className="font-bold text-slate-100">{runResult.suiteName}</span>
                  <span className="rounded-full border border-accent-border bg-accent-soft px-2.5 py-0.5 font-mono text-[11px] font-semibold text-accent">
                    通过率 {runResult.passRatePct.toFixed(2)}%
                  </span>
                  <span className="font-mono text-slate-300">
                    {runResult.passedCases}/{runResult.totalCases} 通过
                  </span>
                  <span className="font-mono text-slate-500">
                    总耗时 {runResult.totalElapsedMs} ms
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyReport()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-[11px] text-slate-200 hover:bg-elevated"
                  >
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    复制 Markdown 报告
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadReport}
                    className="inline-flex items-center gap-1 rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:brightness-95"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 .md
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {runResult.results.map((r) => (
                  <div
                    key={r.caseId}
                    className={`rounded-xl border p-3 text-xs ${
                      r.passed
                        ? "border-accent-border bg-accent-soft/45"
                        : "border-red-500/30 bg-red-500/5"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {r.passed ? (
                        <CheckCircle2 className="h-4 w-4 text-accent" />
                      ) : (
                        <XCircle className="h-4 w-4 text-red-400" />
                      )}
                      <span className="font-semibold text-slate-100">{r.caseName}</span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {r.method} · HTTP {r.status || "ERR"} · {r.elapsedMs} ms
                      </span>
                    </div>
                    {r.error && (
                      <div className="mt-1.5 text-[11px] text-red-400">执行异常：{r.error}</div>
                    )}
                    {r.assertionResults.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {r.assertionResults.map((ao, idx) => (
                          <div
                            key={idx}
                            className={`font-mono text-[11px] ${
                              ao.passed ? "text-accent" : "text-red-400"
                            }`}
                          >
                            {ao.passed ? "✓" : "✗"} {ao.message}（实际：{ao.actual}）
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {visibleCases.length === 0 ? (
            <div className="oxi-hero-glow flex h-72 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-800 bg-surface text-center text-xs text-slate-500">
              <ListChecks className="h-9 w-9 text-accent/70" />
              <p className="font-medium text-slate-300">
                {cases.length === 0
                  ? "点击「本地模板生成」或「AI 智能生成」构建正向/负向/边界/安全测试用例"
                  : "当前分类下暂无用例"}
              </p>
              <p className="text-[11px] text-slate-500">
                AI 模式会自动脱敏 Authorization / Token / Cookie 等敏感请求头
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleCases.map((tc) => {
                const meta = CATEGORY_META[tc.category] ?? CATEGORY_META.positive;
                return (
                  <div
                    key={tc.id}
                    className="space-y-2.5 rounded-xl border border-slate-800 bg-surface p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-1 flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${meta.cls}`}
                        >
                          {meta.label}
                        </span>
                        <input
                          type="text"
                          value={tc.name}
                          onChange={(e) => updateCase(tc.id, { name: e.target.value })}
                          className="min-w-[180px] flex-1 rounded-lg border border-slate-700 bg-code px-2.5 py-1 text-xs font-medium text-slate-100 outline-none focus:border-accent"
                        />
                        <select
                          value={tc.method}
                          onChange={(e) => updateCase(tc.id, { method: e.target.value })}
                          className="rounded-lg border border-slate-700 bg-code px-2 py-1 font-mono text-xs text-slate-100 outline-none"
                        >
                          {METHOD_OPTIONS.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeCase(tc.id)}
                        className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                        title="删除用例"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <input
                      type="text"
                      value={tc.url}
                      onChange={(e) => updateCase(tc.id, { url: e.target.value })}
                      className="w-full rounded-lg border border-slate-800 bg-code px-2.5 py-1.5 font-mono text-[11px] text-slate-200 outline-none focus:border-accent"
                    />
                    {tc.description && (
                      <div className="text-[11px] text-slate-500">{tc.description}</div>
                    )}

                    <div className="space-y-1.5 rounded-xl border border-slate-800 bg-elevated/40 p-2.5">
                      <div className="flex items-center justify-between text-[10px] text-slate-500">
                        <span>断言规则（{tc.assertions.length}）</span>
                        <button
                          type="button"
                          onClick={() => addAssertion(tc.id)}
                          className="font-semibold text-accent hover:underline"
                        >
                          + 添加断言
                        </button>
                      </div>
                      {tc.assertions.map((a, idx) => {
                        const opt =
                          ASSERTION_OPTIONS.find((o) => o.value === a.kind) ?? ASSERTION_OPTIONS[0];
                        return (
                          <div key={idx} className="flex flex-wrap items-center gap-1.5">
                            <select
                              value={a.kind}
                              onChange={(e) =>
                                updateAssertion(tc.id, idx, {
                                  kind: e.target.value as AssertionKind,
                                })
                              }
                              className="rounded-lg border border-slate-700 bg-panel px-2 py-1 text-[11px] text-slate-200 outline-none"
                            >
                              {ASSERTION_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                            {opt.needTarget && (
                              <input
                                type="text"
                                value={a.target ?? ""}
                                onChange={(e) =>
                                  updateAssertion(tc.id, idx, { target: e.target.value })
                                }
                                placeholder="头名或 $.path"
                                className="w-32 rounded-lg border border-slate-700 bg-panel px-2 py-1 font-mono text-[11px] text-slate-100 outline-none"
                              />
                            )}
                            <input
                              type="text"
                              value={a.expected}
                              onChange={(e) =>
                                updateAssertion(tc.id, idx, { expected: e.target.value })
                              }
                              placeholder="期望值"
                              className="min-w-[100px] flex-1 rounded-lg border border-slate-700 bg-panel px-2 py-1 font-mono text-[11px] text-slate-100 outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => removeAssertion(tc.id, idx)}
                              className="rounded p-1 text-slate-400 hover:bg-elevated hover:text-red-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {pendingRisk && (
        <RiskConfirmModal
          request={pendingRisk.req}
          assessment={pendingRisk.assessment}
          onCancel={() => {
            setPendingRisk(null);
            onNotify("已取消执行测试套件");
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
