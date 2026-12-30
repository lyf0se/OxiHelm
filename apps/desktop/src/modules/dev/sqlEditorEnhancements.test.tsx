import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySQL, PostgreSQL, SQLite } from "@codemirror/lang-sql";
import { loadSqlSnippets } from "../../lib/sqlSnippets";
import { DEFAULT_DB_PREFS } from "../../lib/theme";
import { resolveCodeMirrorDialect } from "./SqlCodeMirror";
import { SqlResultPanel } from "./SqlResultPanel";
import { SqlSnippetsModal } from "./SqlSnippetsModal";
import type { SqlSnippet } from "../../lib/sqlSnippets";
import type { SqlResultEntry } from "./SqlResultPanel";

function ResultPanelHarness({ results }: { results: SqlResultEntry[] }) {
  const [idx, setIdx] = useState(0);
  return (
    <SqlResultPanel
      dbPrefs={DEFAULT_DB_PREFS}
      results={results}
      activeResultIndex={idx}
      onSelectResultIndex={setIdx}
    />
  );
}

function SnippetsModalHarness({ onInsert }: { onInsert: (sql: string) => void }) {
  const [snippets, setSnippets] = useState<SqlSnippet[]>(() => loadSqlSnippets());
  return (
    <SqlSnippetsModal
      snippets={snippets}
      setSnippets={setSnippets}
      currentSql="SELECT COUNT(*) FROM orders;"
      onInsertSql={onInsert}
      onOpenInNewTab={vi.fn()}
      onCopyText={vi.fn().mockResolvedValue(undefined)}
      onClose={vi.fn()}
      onNotify={vi.fn()}
    />
  );
}

describe("M1.2 SQL 编辑器增强（方言 / 多结果集 / 片段库）", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("按连接类型映射到正确的 CodeMirror SQL 方言", () => {
    expect(resolveCodeMirrorDialect("mysql")).toBe(MySQL);
    expect(resolveCodeMirrorDialect("postgres")).toBe(PostgreSQL);
    expect(resolveCodeMirrorDialect("sqlite")).toBe(SQLite);
  });

  it("SqlResultPanel 支持多语句多结果集 Tab 切换展示", () => {
    const entries: SqlResultEntry[] = [
      {
        id: "r-1",
        sql: "SELECT 1 AS a",
        result: {
          columns: ["a"],
          rows: [[101]],
          affectedRows: 0,
          elapsedMs: 4,
          truncated: false,
          message: "返回 1 行",
        },
      },
      {
        id: "r-2",
        sql: "SELECT 'hello' AS b",
        result: {
          columns: ["b"],
          rows: [["hello_world"]],
          affectedRows: 0,
          elapsedMs: 6,
          truncated: false,
          message: "返回 1 行",
        },
      },
    ];

    render(<ResultPanelHarness results={entries} />);
    expect(screen.getByRole("tablist", { name: "多结果集切换" })).toBeInTheDocument();
    expect(screen.getByText("101")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /结果 2/ }));
    expect(screen.getByText("hello_world")).toBeInTheDocument();
  });

  it("SqlSnippetsModal 支持收藏当前 SQL、持久化与插入编辑器", () => {
    const onInsert = vi.fn();
    render(<SnippetsModalHarness onInsert={onInsert} />);

    fireEvent.click(screen.getByRole("button", { name: /收藏当前 SQL/ }));
    fireEvent.change(screen.getByLabelText("片段标题"), { target: { value: "订单总数统计" } });
    fireEvent.change(screen.getByLabelText("片段标签"), { target: { value: "订单, 报表" } });
    fireEvent.click(screen.getByRole("button", { name: "保存片段" }));

    expect(screen.getByText("订单总数统计")).toBeInTheDocument();
    expect(loadSqlSnippets()).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "插入编辑器" }));
    expect(onInsert).toHaveBeenCalledWith("SELECT COUNT(*) FROM orders;");
  });
});
