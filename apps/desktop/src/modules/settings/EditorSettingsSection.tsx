import { Switch } from "../../components/ui";
import type { DbPreferences, SqlKeywordCase } from "../../lib/theme";

export interface EditorSettingsSectionProps {
  dbPrefs: DbPreferences;
  onChange: (patch: Partial<DbPreferences>) => void;
}

/**
 * 设置 -> 数据库：SQL 编辑器与 SQL 格式化偏好区块（自 SettingsWorkbench 拆出，保持大文件只缩不增）。
 */
export function EditorSettingsSection({ dbPrefs, onChange: updateDbPrefs }: EditorSettingsSectionProps) {
  return (
    <>
        {/* SQL 编辑器 */}
        <div className="space-y-2.5">
          <div className="text-sm font-bold text-slate-100">SQL 编辑器</div>
          <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">编辑器字号</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  与编辑器内的缩放同步，默认 13 px。
                </p>
              </div>
              <select
                aria-label="编辑器字号"
                value={dbPrefs.fontSize}
                onChange={(e) => updateDbPrefs({ fontSize: Number(e.target.value) })}
                className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 font-mono text-sm text-slate-100 outline-none focus:border-accent"
              >
                {[12, 13, 14, 15, 16].map((sz) => (
                  <option key={sz} value={sz}>
                    {sz} px
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">显示行号</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  在编辑器左侧显示行号，方便定位报错。
                </p>
              </div>
              <Switch
                ariaLabel="显示行号"
                checked={dbPrefs.showLineNumbers}
                onToggle={() =>
                  updateDbPrefs({ showLineNumbers: !dbPrefs.showLineNumbers })
                }
              />
            </div>
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">高亮当前行</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  用浅色背景标记光标所在行。
                </p>
              </div>
              <Switch
                ariaLabel="高亮当前行"
                checked={dbPrefs.highlightCurrentLine}
                onToggle={() =>
                  updateDbPrefs({ highlightCurrentLine: !dbPrefs.highlightCurrentLine })
                }
              />
            </div>
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">自动换行</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  长语句随编辑区宽度折行，不改变 SQL 内容。
                </p>
              </div>
              <Switch
                ariaLabel="自动换行"
                checked={dbPrefs.wordWrap}
                onToggle={() => updateDbPrefs({ wordWrap: !dbPrefs.wordWrap })}
              />
            </div>
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">自动补全</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  输入时提示表名、字段和关键字。关闭后仍可手动触发。
                </p>
              </div>
              <Switch
                ariaLabel="自动补全"
                checked={dbPrefs.autoComplete}
                onToggle={() => updateDbPrefs({ autoComplete: !dbPrefs.autoComplete })}
              />
            </div>
          </div>
        </div>

        {/* SQL 格式化 */}
        <div className="space-y-2.5">
          <div className="text-sm font-bold text-slate-100">SQL 格式化</div>
          <div className="divide-y divide-slate-800/80 overflow-hidden rounded-xl border border-slate-800 bg-panel">
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">关键字大小写</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  点击「格式化」时应用，保留表名和字段名的大小写。
                </p>
              </div>
              <select
                aria-label="关键字大小写"
                value={dbPrefs.formatKeywordCase}
                onChange={(e) =>
                  updateDbPrefs({ formatKeywordCase: e.target.value as SqlKeywordCase })
                }
                className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
              >
                <option value="upper">大写 SELECT</option>
                <option value="lower">小写 select</option>
                <option value="preserve">保持原样</option>
              </select>
            </div>
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-slate-100">缩进宽度</div>
                <p className="mt-0.5 text-ui-sm text-slate-400">
                  用于编辑器缩进和 SQL 格式化。
                </p>
              </div>
              <select
                aria-label="缩进宽度"
                value={dbPrefs.indentSpaces}
                onChange={(e) =>
                  updateDbPrefs({ indentSpaces: Number(e.target.value) === 4 ? 4 : 2 })
                }
                className="w-36 rounded-lg border border-slate-700 bg-panel px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-accent"
              >
                <option value={2}>2 个空格</option>
                <option value={4}>4 个空格</option>
              </select>
            </div>
            <div className="px-5 py-4">
              <div className="mb-2 text-xs text-slate-500">格式化预览</div>
              <pre
                style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.65 }}
                className="overflow-x-auto bg-transparent font-mono text-slate-100"
              >
                {(() => {
                  const pad = " ".repeat(dbPrefs.indentSpaces);
                  const kw = (word: string) =>
                    dbPrefs.formatKeywordCase === "upper"
                      ? word.toUpperCase()
                      : dbPrefs.formatKeywordCase === "lower"
                        ? word.toLowerCase()
                        : word;
                  return `${kw("Select")}\n${pad}id,\n${pad}name\n${kw("From")}\n${pad}users\n${kw("Where")}\n${pad}active = 1`;
                })()}
              </pre>
            </div>
          </div>
        </div>
    </>
  );
}
