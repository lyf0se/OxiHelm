import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  MariaSQL,
  MySQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql as sqlLang,
} from "@codemirror/lang-sql";
import type { SQLNamespace } from "@codemirror/lang-sql";
import {
  HighlightStyle,
  bracketMatching,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { DbPreferences } from "../../lib/theme";
import type { ConnectionKind } from "../../types/oxihelm";

/** SQL 编辑器对外暴露的控制句柄（兼容 CodeMirror 6 与 jsdom 兜底模式）。 */
export interface SqlEditorHandle {
  getSelectedText: () => string;
  getCursorOffset: () => number;
  insertAtCursor: (text: string) => void;
  focus: () => void;
}

export interface SqlCodeMirrorProps {
  value: string;
  kind: ConnectionKind;
  schema: SQLNamespace;
  defaultSchema?: string;
  dbPrefs: DbPreferences;
  placeholder?: string;
  onChange: (nextVal: string) => void;
  onRunSelectionOrCurrent: () => void;
  onRunAll: () => void;
  /** 仅在 jsdom 测试环境或无 layout 引擎时退回原生 textarea。 */
  forceFallback?: boolean;
}

/** 根据 OxiHelm 连接类型选择对应的 CodeMirror SQL 方言。 */
export function resolveCodeMirrorDialect(kind: ConnectionKind) {
  switch (kind) {
    case "mysql":
      return MySQL;
    case "mariadb":
      return MariaSQL;
    case "postgres":
      return PostgreSQL;
    case "sqlite":
      return SQLite;
    default:
      return StandardSQL;
  }
}

/** 适配 OxiHelm 浅色/暖白/深海/极夜四套主题的 SQL 语法高亮配色。 */
const oxiSqlHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: "var(--color-accent)", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "#10b981" },
  { tag: [tags.number, tags.bool], color: "#f59e0b" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#64748b", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.standard(tags.name)], color: "#38bdf8" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#a78bfa" },
  { tag: [tags.punctuation, tags.operator], color: "#94a3b8" },
]);

function isJsdomEnvironment(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

/**
 * 基于 CodeMirror 6 的轻量级 SQL 编辑器：
 * - 方言感知语法高亮 + 括号配对 + 撤销历史；
 * - 注入当前库表与缓存字段 Schema，实现光标旁智能补全；
 * - `Ctrl+Enter` 执行选中或当前光标所在语句，`Ctrl+Shift+Enter` 执行全部语句。
 */
export const SqlCodeMirror = forwardRef<SqlEditorHandle, SqlCodeMirrorProps>(
  function SqlCodeMirror(
    {
      value,
      kind,
      schema,
      defaultSchema,
      dbPrefs,
      placeholder = "输入 SQL 语句，或输入中文需求后点击「AI 生成 SQL」；写操作与生产变更将自动触发风控弹窗...",
      onChange,
      onRunSelectionOrCurrent,
      onRunAll,
      forceFallback = false,
    },
    ref,
  ) {
    const useFallback = forceFallback || isJsdomEnvironment();
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const langCompartment = useRef(new Compartment());
    const prefsCompartment = useRef(new Compartment());

    // 用 ref 保存最新回调，避免重建 EditorView
    const callbacksRef = useRef({
      onChange,
      onRunSelectionOrCurrent,
      onRunAll,
    });
    callbacksRef.current = { onChange, onRunSelectionOrCurrent, onRunAll };

    useImperativeHandle(
      ref,
      () => ({
        getSelectedText: () => {
          if (useFallback) {
            const el = textareaRef.current;
            if (!el || el.selectionStart === el.selectionEnd) return "";
            return el.value.slice(el.selectionStart, el.selectionEnd);
          }
          const view = viewRef.current;
          if (!view) return "";
          const { from, to } = view.state.selection.main;
          return from === to ? "" : view.state.sliceDoc(from, to);
        },
        getCursorOffset: () => {
          if (useFallback) {
            return textareaRef.current?.selectionStart ?? value.length;
          }
          return viewRef.current?.state.selection.main.head ?? value.length;
        },
        insertAtCursor: (text: string) => {
          if (useFallback) {
            const el = textareaRef.current;
            if (!el) {
              callbacksRef.current.onChange(value ? `${value}\n${text}` : text);
              return;
            }
            const start = el.selectionStart ?? value.length;
            const end = el.selectionEnd ?? start;
            const next = value.slice(0, start) + text + value.slice(end);
            callbacksRef.current.onChange(next);
            return;
          }
          const view = viewRef.current;
          if (!view) return;
          const { from, to } = view.state.selection.main;
          view.dispatch({
            changes: { from, to, insert: text },
            selection: { anchor: from + text.length },
          });
          view.focus();
        },
        focus: () => {
          if (useFallback) {
            textareaRef.current?.focus();
          } else {
            viewRef.current?.focus();
          }
        },
      }),
      [useFallback, value],
    );

    const buildLangExtension = useMemo(
      () => () =>
        sqlLang({
          dialect: resolveCodeMirrorDialect(kind),
          schema,
          defaultSchema: defaultSchema || undefined,
          upperCaseKeywords: dbPrefs.formatKeywordCase !== "lower",
        }),
      [kind, schema, defaultSchema, dbPrefs.formatKeywordCase],
    );

    const buildPrefsExtension = useMemo(
      () => () => {
        const exts = [
          indentUnit.of(" ".repeat(Math.max(2, dbPrefs.indentSpaces))),
          EditorView.theme({
            "&": {
              height: "100%",
              fontSize: `${dbPrefs.fontSize}px`,
              backgroundColor: "transparent",
              color: "inherit",
            },
            ".cm-scroller": {
              overflow: "auto",
              fontFamily:
                'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
              lineHeight: "1.6",
            },
            ".cm-content": {
              padding: "10px 12px",
              caretColor: "var(--color-accent)",
            },
            ".cm-gutters": {
              backgroundColor: "color-mix(in srgb, var(--color-elevated) 55%, transparent)",
              color: "#64748b",
              borderRight: "1px solid color-mix(in srgb, var(--color-border) 80%, transparent)",
              minWidth: "40px",
            },
            ".cm-activeLine": {
              backgroundColor: "color-mix(in srgb, var(--color-accent) 10%, transparent)",
            },
            ".cm-activeLineGutter": {
              backgroundColor: "color-mix(in srgb, var(--color-accent) 14%, transparent)",
              color: "var(--color-accent)",
              fontWeight: "600",
            },
            ".cm-cursor, .cm-dropCursor": {
              borderLeftColor: "var(--color-accent)",
            },
            "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
              backgroundColor: "color-mix(in srgb, var(--color-accent) 26%, transparent)",
            },
            ".cm-tooltip": {
              backgroundColor: "var(--color-surface)",
              border: "1px solid var(--color-border)",
              borderRadius: "8px",
              boxShadow: "0 10px 24px rgba(0, 0, 0, 0.25)",
              color: "var(--color-text)",
            },
            ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
              backgroundColor: "color-mix(in srgb, var(--color-accent) 20%, transparent)",
              color: "var(--color-accent)",
            },
            ".cm-placeholder": {
              color: "#64748b",
              fontFamily: "inherit",
              fontSize: "12px",
            },
          }),
        ];
        if (dbPrefs.showLineNumbers) {
          exts.push(lineNumbers());
        }
        if (dbPrefs.highlightCurrentLine) {
          exts.push(highlightActiveLine(), highlightActiveLineGutter());
        }
        if (dbPrefs.wordWrap) {
          exts.push(EditorView.lineWrapping);
        }
        return exts;
      },
      [dbPrefs],
    );

    // 初始化 CodeMirror 6 实例
    useEffect(() => {
      if (useFallback || !hostRef.current) return;

      const runShortcuts = keymap.of([
        {
          key: "Mod-Enter",
          run: () => {
            callbacksRef.current.onRunSelectionOrCurrent();
            return true;
          },
        },
        {
          key: "Mod-Shift-Enter",
          run: () => {
            callbacksRef.current.onRunAll();
            return true;
          },
        },
      ]);

      const state = EditorState.create({
        doc: value,
        extensions: [
          runShortcuts,
          history(),
          drawSelection(),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ activateOnTyping: true, maxRenderedOptions: 40 }),
          syntaxHighlighting(oxiSqlHighlightStyle),
          cmPlaceholder(placeholder),
          keymap.of([
            ...closeBracketsKeymap,
            ...completionKeymap,
            ...historyKeymap,
            ...defaultKeymap,
            indentWithTab,
          ]),
          langCompartment.current.of(buildLangExtension()),
          prefsCompartment.current.of(buildPrefsExtension()),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              callbacksRef.current.onChange(update.state.doc.toString());
            }
          }),
        ],
      });

      const view = new EditorView({ state, parent: hostRef.current });
      viewRef.current = view;

      return () => {
        view.destroy();
        viewRef.current = null;
      };
      // 仅在挂载或切换回退模式时初始化，内容/语言/偏好通过下方 dispatch 增量更新
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [useFallback]);

    // 外部 value 变更时（切换标签、AI 回填、格式化、清空、历史回填）同步到编辑器
    useEffect(() => {
      if (useFallback) return;
      const view = viewRef.current;
      if (!view) return;
      const currentDoc = view.state.doc.toString();
      if (currentDoc !== value) {
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: value },
        });
      }
    }, [useFallback, value]);

    // 动态更新方言与 Schema 补全表
    useEffect(() => {
      if (useFallback || !viewRef.current) return;
      viewRef.current.dispatch({
        effects: langCompartment.current.reconfigure(buildLangExtension()),
      });
    }, [useFallback, buildLangExtension]);

    // 动态更新字体/行号/换行/缩进偏好
    useEffect(() => {
      if (useFallback || !viewRef.current) return;
      viewRef.current.dispatch({
        effects: prefsCompartment.current.reconfigure(buildPrefsExtension()),
      });
    }, [useFallback, buildPrefsExtension]);

    if (useFallback) {
      return (
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "Enter") {
              e.preventDefault();
              onRunAll();
            } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              onRunSelectionOrCurrent();
            }
          }}
          style={{ fontSize: `${dbPrefs.fontSize}px`, lineHeight: 1.6 }}
          placeholder={placeholder}
          className={`h-full w-full resize-none bg-transparent px-3.5 py-2.5 font-mono text-slate-100 outline-none placeholder:font-sans placeholder:text-xs placeholder:text-slate-500 ${
            dbPrefs.wordWrap ? "whitespace-pre-wrap" : "overflow-x-auto whitespace-pre"
          }`}
        />
      );
    }

    return <div ref={hostRef} className="h-full w-full overflow-hidden text-slate-100" />;
  },
);
