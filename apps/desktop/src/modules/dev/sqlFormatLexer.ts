import type { SqlKeywordCase } from "../../lib/theme";

/** SQL 格式化词法单元类型。 */
export type SqlFormatTokenKind =
  | "lineComment"
  | "blockComment"
  | "string"
  | "quotedIdent"
  | "word"
  | "number"
  | "param"
  | "punct"
  | "operator";

export interface SqlFormatToken {
  kind: SqlFormatTokenKind;
  text: string;
}

const WORD_START_RE = /[A-Za-z_\u0080-\uFFFF]/;
const WORD_PART_RE = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const THREE_CHAR_OPERATORS = new Set(["->>", "#>>", "<=>", "!~*"]);
const TWO_CHAR_OPERATORS = new Set([
  "::",
  "<>",
  "!=",
  ">=",
  "<=",
  "||",
  "->",
  "&&",
  "<<",
  ">>",
  ":=",
  "=>",
  "@>",
  "<@",
  "#>",
  "#-",
  "?|",
  "?&",
  "~*",
  "!~",
  "^@",
  "@@",
  "@?",
]);

/** 常见 SQL 关键字（仅用于统一大小写，字符串/注释/引号标识符不会被改写）。 */
export const SQL_FORMAT_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "GROUP",
  "ORDER",
  "BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "JOIN",
  "LEFT",
  "RIGHT",
  "FULL",
  "INNER",
  "OUTER",
  "CROSS",
  "ON",
  "USING",
  "UNION",
  "ALL",
  "DISTINCT",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "TABLE",
  "VIEW",
  "INDEX",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "NOT",
  "NULL",
  "AND",
  "OR",
  "IN",
  "IS",
  "LIKE",
  "BETWEEN",
  "EXISTS",
  "AS",
  "ASC",
  "DESC",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "WITH",
  "RECURSIVE",
  "RETURNING",
  "DEFAULT",
  "UNIQUE",
  "CHECK",
  "CONSTRAINT",
  "TRUNCATE",
  "EXPLAIN",
  "ANALYZE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRANSACTION",
  "INTERSECT",
  "EXCEPT",
  "WINDOW",
  "OVER",
  "FETCH",
  "CONFLICT",
  "DUPLICATE",
  "REPLACE",
  "SHOW",
  "DESCRIBE",
  "USE",
]);

/** 独占一行并让后续内容另起缩进行的子句关键字。 */
const BLOCK_CLAUSE_WORDS = new Set([
  "FROM",
  "WHERE",
  "HAVING",
  "VALUES",
  "SET",
  "RETURNING",
  "WINDOW",
]);

/** 子句关键字后跟两个词时的组合（如 GROUP BY / ORDER BY）。 */
const TWO_WORD_CLAUSES = new Map([
  ["GROUP", "BY"],
  ["ORDER", "BY"],
]);

/**
 * 将原始 SQL 切分为词法单元：字符串字面量、注释与引号标识符整体保留，
 * 供格式化器只对真正的关键字与标点做排版，避免正则误改字面量内容。
 */
export function tokenizeSqlForFormat(sql: string): SqlFormatToken[] {
  const tokens: SqlFormatToken[] = [];
  const n = sql.length;
  let i = 0;

  const push = (kind: SqlFormatTokenKind, start: number, end: number) => {
    tokens.push({ kind, text: sql.slice(start, end) });
  };

  while (i < n) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      i += 1;
      while (i < n && /\s/.test(sql[i])) i += 1;
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      let j = i + 2;
      while (j < n && sql[j] !== "\n" && sql[j] !== "\r") j += 1;
      push("lineComment", i, j);
      i = j;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth += 1;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      push("blockComment", i, Math.min(j, n));
      i = Math.min(j, n);
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      push("string", i, Math.min(j, n));
      i = Math.min(j, n);
      continue;
    }

    if (ch === "$") {
      const tagMatch = /^(?:\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx === -1 ? n : closeIdx + tag.length;
        push("string", i, end);
        i = end;
        continue;
      }
      // PostgreSQL 位置参数 `$1` / 命名占位 `$name`：整体保留为单一 token
      if (/[0-9]/.test(sql[i + 1] ?? "")) {
        let j = i + 1;
        while (j < n && /[0-9]/.test(sql[j])) j += 1;
        push("param", i, j);
        i = j;
        continue;
      }
      if (WORD_START_RE.test(sql[i + 1] ?? "")) {
        let j = i + 1;
        while (j < n && WORD_PART_RE.test(sql[j])) j += 1;
        push("param", i, j);
        i = j;
        continue;
      }
    }

    // MySQL 用户变量 `@x` / 系统变量 `@@version`：整体保留，避免被拆成 `@ x`
    if (ch === "@") {
      let j = i + 1;
      if (sql[j] === "@") j += 1;
      if (WORD_START_RE.test(sql[j] ?? "") || /[0-9]/.test(sql[j] ?? "")) {
        j += 1;
        while (j < n && WORD_PART_RE.test(sql[j])) j += 1;
        push("param", i, j);
        i = j;
        continue;
      }
      // 退化为单字符 `@` 操作符（如 PG 绝对取值 / 范围运算）
    }

    // 命名参数 `:name` / Oracle 位置绑定 `:1`（排除 `::` 类型转换与 `:=` 赋值）：整体保留
    if (
      ch === ":" &&
      sql[i + 1] !== ":" &&
      sql[i + 1] !== "=" &&
      (WORD_START_RE.test(sql[i + 1] ?? "") || /[0-9]/.test(sql[i + 1] ?? ""))
    ) {
      let j = i + 2;
      while (j < n && WORD_PART_RE.test(sql[j])) j += 1;
      push("param", i, j);
      i = j;
      continue;
    }

    if (ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      push("quotedIdent", i, Math.min(j, n));
      i = Math.min(j, n);
      continue;
    }

    if (ch === "[") {
      // SQL Server 方括号标识符支持 `]]` 双写转义（如 [a]]b] 表示 a]b）
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "]") {
          if (sql[j + 1] === "]") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      push("quotedIdent", i, Math.min(j, n));
      i = Math.min(j, n);
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      let j = i;
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        // 十六进制字面量 0xFF 原样保留
        j = i + 2;
        while (j < n && /[0-9A-Fa-f_]/.test(sql[j])) j += 1;
      } else if (ch === "0" && (sql[i + 1] === "b" || sql[i + 1] === "B")) {
        // MySQL 位字面量 0b101 原样保留（不可拆成 `0 b101`）
        j = i + 2;
        while (j < n && /[01_]/.test(sql[j])) j += 1;
      } else {
        while (j < n && /[0-9_]/.test(sql[j])) j += 1;
        if (sql[j] === "." && (/[0-9]/.test(sql[j + 1] ?? "") || j > i)) {
          j += 1;
          while (j < n && /[0-9_]/.test(sql[j])) j += 1;
        }
        // 科学计数法 1e-3 / 1E+10：指数符号整体属于数字 token
        if (sql[j] === "e" || sql[j] === "E") {
          let k = j + 1;
          if (sql[k] === "+" || sql[k] === "-") k += 1;
          if (/[0-9]/.test(sql[k] ?? "")) {
            j = k + 1;
            while (j < n && /[0-9_]/.test(sql[j])) j += 1;
          }
        }
      }
      push("number", i, j);
      i = j;
      continue;
    }

    if (WORD_START_RE.test(ch)) {
      let j = i + 1;
      while (j < n && WORD_PART_RE.test(sql[j])) j += 1;
      push("word", i, j);
      i = j;
      continue;
    }

    const three = sql.slice(i, i + 3);
    if (THREE_CHAR_OPERATORS.has(three)) {
      push("operator", i, i + 3);
      i += 3;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (TWO_CHAR_OPERATORS.has(two)) {
      push("operator", i, i + 2);
      i += 2;
      continue;
    }
    if ("(),;.".includes(ch)) {
      push("punct", i, i + 1);
      i += 1;
      continue;
    }
    push("operator", i, i + 1);
    i += 1;
  }

  return tokens;
}

function peekWord(tokens: SqlFormatToken[], index: number): string {
  const next = tokens[index + 1];
  return next?.kind === "word" ? next.text.toUpperCase() : "";
}

/** 判断当前词是否开启一个在顶层需要换行的子句；返回消耗的 token 数量（0 表示不是）。 */
function matchClause(tokens: SqlFormatToken[], index: number): { words: string[]; length: number } | null {
  const tok = tokens[index];
  if (tok?.kind !== "word") return null;
  const upper = tok.text.toUpperCase();

  if (TWO_WORD_CLAUSES.has(upper) && peekWord(tokens, index) === TWO_WORD_CLAUSES.get(upper)) {
    return { words: [upper, TWO_WORD_CLAUSES.get(upper) as string], length: 2 };
  }
  if (upper === "UNION") {
    if (peekWord(tokens, index) === "ALL") return { words: ["UNION", "ALL"], length: 2 };
    return { words: ["UNION"], length: 1 };
  }
  if (upper === "LEFT" || upper === "RIGHT" || upper === "FULL") {
    if (peekWord(tokens, index) === "OUTER") {
      const after = tokens[index + 2];
      if (after && after.kind === "word" && after.text.toUpperCase() === "JOIN") {
        return { words: [upper, "OUTER", "JOIN"], length: 3 };
      }
    }
    if (peekWord(tokens, index) === "JOIN") return { words: [upper, "JOIN"], length: 2 };
    return null;
  }
  if (upper === "INNER" || upper === "CROSS" || upper === "OUTER") {
    if (peekWord(tokens, index) === "JOIN") return { words: [upper, "JOIN"], length: 2 };
    return null;
  }
  if (upper === "JOIN") return { words: ["JOIN"], length: 1 };
  if (upper === "SELECT" || upper === "INTERSECT" || upper === "EXCEPT" || upper === "LIMIT" || upper === "OFFSET") {
    return { words: [upper], length: 1 };
  }
  if (BLOCK_CLAUSE_WORDS.has(upper)) return { words: [upper], length: 1 };
  return null;
}



const NO_SPACE_OPERATORS = new Set(["::", ".", "->", "->>", "#>", "#>>"]);

/**
 * 基于词法单元的 SQL 格式化：
 * - 仅改写未加引号的关键字大小写与排版，字符串字面量、注释与 `"..."`/`` `...` ``/`[...]` 原样保留；
 * - 顶层子句换行缩进、顶层逗号分行，括号内逗号保持单行；
 * - 对已格式化文本再次执行结果稳定（幂等）。
 */
export function formatSqlWithLexer(
  raw: string,
  keywordCase: SqlKeywordCase = "upper",
  indentSpaces = 2,
): string {
  const tokens = tokenizeSqlForFormat(raw);
  if (tokens.length === 0) return "";

  const pad = " ".repeat(Math.max(0, indentSpaces));
  const applyCase = (kw: string) =>
    keywordCase === "upper"
      ? kw.toUpperCase()
      : keywordCase === "lower"
        ? kw.toLowerCase()
        : kw;

  const lines: string[] = [];
  let current = "";
  let parenDepth = 0;
  let prev: SqlFormatToken | null = null;
  let prevWasKeyword = false;

  const pushLine = () => {
    const trimmed = current.replace(/\s+$/, "");
    if (trimmed.trim().length > 0) lines.push(trimmed);
    current = "";
  };

  const startLine = (indent = "") => {
    pushLine();
    current = indent;
  };

  const needsSpace = (text: string, kind: SqlFormatTokenKind): boolean => {
    if (current.length === 0 || current.trim().length === 0) return false;
    if (text === "," || text === ";" || text === ")" || text === ".") return false;
    if (prev === null) return false;
    const prevText = prev.text;
    if (prev.kind === "punct" && (prevText === "(" || prevText === ".")) return false;
    if (prev.kind === "operator" && NO_SPACE_OPERATORS.has(prevText)) return false;
    if (kind === "operator" && NO_SPACE_OPERATORS.has(text)) return false;
    if (kind === "punct" && text === "(") {
      if (prev.kind === "word" && !prevWasKeyword) return false;
      if (prev.kind === "punct" && prevText === "(") return false;
      if (prev.kind === "operator" && !NO_SPACE_OPERATORS.has(prevText)) return true;
      return prev.kind !== "operator";
    }
    if (prev.kind === "operator" || kind === "operator") {
      if (prev.kind === "operator" && NO_SPACE_OPERATORS.has(prevText)) return false;
      if (kind === "operator" && NO_SPACE_OPERATORS.has(text)) return false;
      return true;
    }
    return true;
  };

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.kind === "lineComment") {
      if (current.trim().length > 0) current += " ";
      current += tok.text;
      pushLine();
      prev = null;
      prevWasKeyword = false;
      i += 1;
      continue;
    }

    if (tok.kind === "blockComment") {
      if (current.trim().length > 0) current += " ";
      current += tok.text;
      prev = { kind: "blockComment", text: tok.text };
      prevWasKeyword = false;
      i += 1;
      continue;
    }

    if (tok.kind === "punct" && tok.text === "(") {
      if (needsSpace("(", "punct")) current += " ";
      current += "(";
      parenDepth += 1;
      prev = tok;
      prevWasKeyword = false;
      i += 1;
      continue;
    }
    if (tok.kind === "punct" && tok.text === ")") {
      current = current.replace(/\s+$/, "");
      current += ")";
      parenDepth = Math.max(0, parenDepth - 1);
      prev = tok;
      prevWasKeyword = false;
      i += 1;
      continue;
    }

    if (parenDepth === 0) {
      if (tok.kind === "punct" && tok.text === ";") {
        current = current.replace(/\s+$/, "");
        current += ";";
        pushLine();
        prev = null;
        prevWasKeyword = false;
        i += 1;
        continue;
      }
      if (tok.kind === "punct" && tok.text === ",") {
        current = current.replace(/\s+$/, "");
        current += ",";
        startLine(pad);
        prev = null;
        prevWasKeyword = false;
        i += 1;
        continue;
      }

      const clause = matchClause(tokens, i);
      if (clause) {
        const upperFirst = clause.words[0].toUpperCase();
        startLine("");
        const rendered = clause.words
          .map((w, offset) => {
            if (keywordCase === "preserve") return tokens[i + offset]?.text ?? w;
            return applyCase(w);
          })
          .join(" ");
        current = rendered;
        const isLineOnlyClause =
          upperFirst === "LIMIT" ||
          upperFirst === "OFFSET" ||
          upperFirst === "UNION" ||
          upperFirst === "INTERSECT" ||
          upperFirst === "EXCEPT" ||
          clause.words.includes("JOIN");
        if (isLineOnlyClause) {
          // 后续内容紧跟在同一行（如 LIMIT 100 / JOIN t2 ON ...）
        } else {
          startLine(pad);
        }
        prev = { kind: "word", text: rendered };
        prevWasKeyword = true;
        i += clause.length;
        continue;
      }
    }

    let text = tok.text;
    let isKeyword = false;
    if (tok.kind === "word") {
      const upper = tok.text.toUpperCase();
      if (SQL_FORMAT_KEYWORDS.has(upper)) {
        isKeyword = true;
        if (keywordCase !== "preserve") text = applyCase(tok.text);
      }
    }

    if (needsSpace(text, tok.kind)) current += " ";
    current += text;
    prev = { kind: tok.kind, text };
    prevWasKeyword = isKeyword;
    i += 1;
  }

  pushLine();
  return lines.join("\n").trim();
}
