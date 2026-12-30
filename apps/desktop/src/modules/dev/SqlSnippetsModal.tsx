import { useState } from "react";
import { Bookmark, Copy, Plus, Search, Trash2, X } from "lucide-react";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { deleteSqlSnippet, saveSqlSnippet } from "../../lib/sqlSnippets";
import type { SqlSnippet } from "../../lib/sqlSnippets";

/**
 * SQL 常用片段收藏弹窗：支持搜索、新增/编辑、插入当前编辑器或新标签页打开。
 */
export interface SqlSnippetsModalProps {
  snippets: SqlSnippet[];
  setSnippets: (next: SqlSnippet[]) => void;
  currentSql: string;
  onInsertSql: (sql: string) => void;
  onOpenInNewTab: (sql: string) => void;
  onCopyText: (text: string, label: string) => Promise<void>;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export function SqlSnippetsModal({
  snippets,
  setSnippets,
  currentSql,
  onInsertSql,
  onOpenInNewTab,
  onCopyText,
  onClose,
  onNotify,
}: SqlSnippetsModalProps) {
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [sqlDraft, setSqlDraft] = useState(currentSql.trim());

  const kw = search.trim().toLowerCase();
  const filtered = snippets.filter((item) => {
    if (!kw) return true;
    return (
      item.title.toLowerCase().includes(kw) ||
      item.sql.toLowerCase().includes(kw) ||
      item.tags.some((t) => t.toLowerCase().includes(kw))
    );
  });

  const handleSave = () => {
    if (!title.trim() || !sqlDraft.trim()) {
      onNotify("请填写片段标题与 SQL 内容");
      return;
    }
    const tags = tagsInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const next = saveSqlSnippet({ title, sql: sqlDraft, tags });
    setSnippets(next);
    setCreating(false);
    setTitle("");
    setTagsInput("");
    onNotify(`已收藏 SQL 片段「${title.trim()}」`);
  };

  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-label="SQL 收藏片段库"
        className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-700/90 bg-surface shadow-2xl"
      >
        {/* 顶栏 */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Bookmark className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-slate-100">SQL 收藏片段</h3>
            <span className="rounded-full bg-elevated px-2 py-0.5 font-mono text-2xs text-slate-400">
              {snippets.length}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setCreating((v) => !v);
                setSqlDraft(currentSql.trim());
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{creating ? "取消新建" : "收藏当前 SQL"}</span>
            </button>
            <button
              type="button"
              title="关闭"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 新建片段表单 */}
        {creating && (
          <div className="shrink-0 space-y-2.5 border-b border-slate-800 bg-elevated/35 px-5 py-3.5 text-xs">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                aria-label="片段标题"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="片段标题，例如：按日统计订单金额"
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
              />
              <input
                type="text"
                aria-label="片段标签"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="标签（逗号分隔，如 报表, 订单）"
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-accent"
              />
            </div>
            <textarea
              aria-label="片段 SQL 内容"
              rows={4}
              value={sqlDraft}
              onChange={(e) => setSqlDraft(e.target.value)}
              placeholder="输入可复用的 SQL 语句..."
              className="w-full resize-none rounded-lg border border-slate-700 bg-code p-2.5 font-mono text-xs text-slate-100 outline-none focus:border-accent"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="rounded-lg border border-slate-700 bg-panel px-3 py-1 text-xs text-slate-300 hover:bg-elevated"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSave}
                className="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                保存片段
              </button>
            </div>
          </div>
        )}

        {/* 搜索框 */}
        <div className="shrink-0 border-b border-slate-800 px-5 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="按标题、标签或 SQL 关键字检索..."
              className="w-full rounded-lg border border-slate-700 bg-panel py-1.5 pr-3 pl-8 text-xs text-slate-100 outline-none focus:border-accent"
            />
          </div>
        </div>

        {/* 片段列表 */}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-5 py-3">
          {filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 py-10 text-center text-xs text-slate-500">
              {snippets.length === 0
                ? "暂无收藏片段，点击右上角「收藏当前 SQL」即可快速保存常用查询。"
                : "没有匹配的 SQL 片段"}
            </div>
          ) : (
            filtered.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-slate-800 bg-panel/80 p-3 transition hover:border-slate-700"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-slate-100">{item.title}</span>
                    {item.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-full bg-accent-soft px-2 py-0.5 text-2xs font-medium text-accent"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        onInsertSql(item.sql);
                        onClose();
                      }}
                      className="rounded-md bg-accent-soft px-2 py-0.5 text-2xs font-semibold text-accent hover:bg-accent hover:text-accent-fg"
                    >
                      插入编辑器
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenInNewTab(item.sql);
                        onClose();
                      }}
                      className="rounded-md border border-slate-700 bg-panel px-2 py-0.5 text-2xs text-slate-300 hover:bg-elevated"
                    >
                      新标签打开
                    </button>
                    <button
                      type="button"
                      title="复制 SQL"
                      onClick={() => void onCopyText(item.sql, `片段「${item.title}」`)}
                      className="rounded-md p-1 text-slate-400 hover:bg-elevated hover:text-slate-100"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除片段"
                      onClick={() => {
                        setSnippets(deleteSqlSnippet(item.id));
                        onNotify(`已删除片段「${item.title}」`);
                      }}
                      className="rounded-md p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <pre className="mt-2 max-h-24 overflow-auto rounded-lg bg-code p-2 font-mono text-2xs leading-relaxed text-slate-300">
                  {item.sql}
                </pre>
              </div>
            ))
          )}
        </div>
      </div>
    </ModalBackdrop>
  );
}
