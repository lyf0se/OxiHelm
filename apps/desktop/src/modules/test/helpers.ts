import type {
  EnvironmentTag,
  HttpHeader,
  HttpResponseResult,
} from "../../types/oxihelm";

export type AuthType = "none" | "bearer" | "basic";
export type BodyMode = "raw" | "form";

export interface ApiTabState {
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

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

export const METHOD_COLOR: Record<string, string> = {
  GET: "text-accent",
  POST: "text-amber-400",
  PUT: "text-blue-400",
  PATCH: "text-purple-400",
  DELETE: "text-red-400",
  HEAD: "text-slate-400",
  OPTIONS: "text-cyan-400",
};

export const METHOD_BADGE: Record<string, string> = {
  GET: "bg-accent-soft text-accent",
  POST: "bg-amber-500/15 text-amber-400",
  PUT: "bg-blue-500/15 text-blue-400",
  PATCH: "bg-purple-500/15 text-purple-400",
  DELETE: "bg-red-500/15 text-red-400",
  HEAD: "bg-elevated text-slate-400",
  OPTIONS: "bg-cyan-500/15 text-cyan-400",
};

export function createEmptyTab(tabId: string): ApiTabState {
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
export function parseUrlParams(rawUrl: string): HttpHeader[] {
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
export function syncParamsToUrl(rawUrl: string, params: HttpHeader[]): string {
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
export function buildEffectiveHeaders(tab: ApiTabState): HttpHeader[] {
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
