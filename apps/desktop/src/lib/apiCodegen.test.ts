import { describe, expect, it } from "vitest";
import {
  encodeFormUrlEncoded,
  generateFetchSnippet,
  generateGoHttpSnippet,
  generatePythonRequestsSnippet,
} from "./apiCodegen";

describe("apiCodegen 多语言代码导出与表单编码", () => {
  it("正确编码启用的 x-www-form-urlencoded 表单字段并忽略禁用项", () => {
    const encoded = encodeFormUrlEncoded([
      { key: "grant_type", value: "client_credentials", enabled: true },
      { key: "scope", value: "read write", enabled: true },
      { key: "ignored", value: "1", enabled: false },
    ]);
    expect(encoded).toBe("grant_type=client_credentials&scope=read+write");
  });

  it("生成合法的 fetch / Python requests / Go net/http 代码片段", () => {
    const spec = {
      method: "POST",
      url: "https://api.example.com/v1/items",
      headers: [
        { key: "Content-Type", value: "application/json", enabled: true },
        { key: "X-Disabled", value: "skip", enabled: false },
      ],
      body: '{"name":"oxihelm"}',
    };

    const js = generateFetchSnippet(spec);
    expect(js).toContain('method: "POST"');
    expect(js).toContain('"Content-Type": "application/json"');
    expect(js).not.toContain("X-Disabled");

    const py = generatePythonRequestsSnippet(spec);
    expect(py).toContain("import requests");
    expect(py).toContain("requests.request('POST', url, headers=headers, data=payload.encode('utf-8'), timeout=15)");

    const go = generateGoHttpSnippet(spec);
    expect(go).toContain('http.NewRequest("POST", "https://api.example.com/v1/items", body)');
    expect(go).toContain('req.Header.Set("Content-Type", "application/json")');
  });
});
