import type { HttpHeader } from "../types/oxihelm";

export interface CodegenRequestSpec {
  method: string;
  url: string;
  headers: HttpHeader[];
  body?: string | null;
}

/** 将启用的表单键值对编码为标准 `application/x-www-form-urlencoded` 负载。 */
export function encodeFormUrlEncoded(rows: HttpHeader[]): string {
  const params = new URLSearchParams();
  for (const row of rows) {
    if (row.enabled && row.key.trim()) {
      params.append(row.key.trim(), row.value);
    }
  }
  return params.toString();
}

function activeHeaders(headers: HttpHeader[]): Array<{ key: string; value: string }> {
  return headers
    .filter((h) => h.enabled && h.key.trim().length > 0)
    .map((h) => ({ key: h.key.trim(), value: h.value }));
}

function escapeSingleQuoted(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r?\n/g, "\\n");
}

function escapeGoString(raw: string): string {
  return JSON.stringify(raw);
}

/** 生成 JavaScript `fetch` 调用代码片段。 */
export function generateFetchSnippet(req: CodegenRequestSpec): string {
  const method = (req.method || "GET").toUpperCase();
  const hdrs = activeHeaders(req.headers);
  const body = req.body ?? "";
  const lines: string[] = [];

  const opts: string[] = [`  method: ${JSON.stringify(method)},`];
  if (hdrs.length > 0) {
    opts.push("  headers: {");
    for (const h of hdrs) {
      opts.push(`    ${JSON.stringify(h.key)}: ${JSON.stringify(h.value)},`);
    }
    opts.push("  },");
  }
  if (body.length > 0 && method !== "GET" && method !== "HEAD") {
    opts.push(`  body: ${JSON.stringify(body)},`);
  }

  lines.push(`const resp = await fetch(${JSON.stringify(req.url)}, {`);
  lines.push(...opts);
  lines.push("});");
  lines.push("const text = await resp.text();");
  lines.push("console.log(resp.status, text);");
  return lines.join("\n");
}

/** 生成 Python `requests` 调用代码片段。 */
export function generatePythonRequestsSnippet(req: CodegenRequestSpec): string {
  const method = (req.method || "GET").toUpperCase();
  const hdrs = activeHeaders(req.headers);
  const body = req.body ?? "";
  const lines: string[] = ["import requests", ""];

  lines.push(`url = '${escapeSingleQuoted(req.url)}'`);
  if (hdrs.length > 0) {
    lines.push("headers = {");
    for (const h of hdrs) {
      lines.push(`    '${escapeSingleQuoted(h.key)}': '${escapeSingleQuoted(h.value)}',`);
    }
    lines.push("}");
  }

  const callArgs: string[] = [`'${method}'`, "url"];
  if (hdrs.length > 0) {
    callArgs.push("headers=headers");
  }
  if (body.length > 0 && method !== "GET" && method !== "HEAD") {
    lines.push(`payload = '${escapeSingleQuoted(body)}'`);
    callArgs.push("data=payload.encode('utf-8')");
  }
  callArgs.push("timeout=15");

  lines.push(`resp = requests.request(${callArgs.join(", ")})`);
  lines.push("print(resp.status_code, resp.text)");
  return lines.join("\n");
}

/** 生成 Go `net/http` 调用代码片段。 */
export function generateGoHttpSnippet(req: CodegenRequestSpec): string {
  const method = (req.method || "GET").toUpperCase();
  const hdrs = activeHeaders(req.headers);
  const body = req.body ?? "";
  const hasBody = body.length > 0 && method !== "GET" && method !== "HEAD";

  const imports = ["fmt", "io", "net/http"];
  if (hasBody) imports.push("strings");

  const lines: string[] = [
    "package main",
    "",
    "import (",
    ...imports.map((pkg) => `\t"${pkg}"`),
    ")",
    "",
    "func main() {",
  ];

  if (hasBody) {
    lines.push(`\tbody := strings.NewReader(${escapeGoString(body)})`);
    lines.push(
      `\treq, err := http.NewRequest(${escapeGoString(method)}, ${escapeGoString(req.url)}, body)`,
    );
  } else {
    lines.push(
      `\treq, err := http.NewRequest(${escapeGoString(method)}, ${escapeGoString(req.url)}, nil)`,
    );
  }
  lines.push("\tif err != nil {");
  lines.push("\t\tpanic(err)");
  lines.push("\t}");
  for (const h of hdrs) {
    lines.push(`\treq.Header.Set(${escapeGoString(h.key)}, ${escapeGoString(h.value)})`);
  }
  lines.push("\tresp, err := http.DefaultClient.Do(req)");
  lines.push("\tif err != nil {");
  lines.push("\t\tpanic(err)");
  lines.push("\t}");
  lines.push("\tdefer resp.Body.Close()");
  lines.push("\tdata, _ := io.ReadAll(resp.Body)");
  lines.push('\tfmt.Println(resp.StatusCode, string(data))');
  lines.push("}");
  return lines.join("\n");
}
