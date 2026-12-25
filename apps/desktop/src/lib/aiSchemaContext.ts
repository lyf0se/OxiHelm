import type { DbSchemaTree, DbTableNode, DbTableStructure } from "../types/oxihelm";

/** 数据库表摘要候选条目（用于相关性打分与 `@表名` 补全）。 */
export interface SchemaTableCandidate {
  database: string;
  table: DbTableNode;
  fullName: string;
}

/** 提取提问中显式提及的 `@表名` 标识（支持 `db.table` 与下划线）。 */
export function extractAtTableMentions(prompt: string): string[] {
  const out: string[] = [];
  const re = /@([a-zA-Z0-9_.-]{1,128})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const token = m[1].trim().toLowerCase();
    if (token && !out.includes(token)) {
      out.push(token);
    }
  }
  return out;
}

/** 提取中英文关键词用于表名与注释相关性打分。 */
function extractQueryTokens(prompt: string): string[] {
  const tokens = new Set<string>();
  const lower = prompt.toLowerCase();
  for (const m of lower.matchAll(/[a-z][a-z0-9_]{1,}/g)) {
    tokens.add(m[0]);
    for (const seg of m[0].split("_")) {
      if (seg.length >= 2) tokens.add(seg);
    }
  }
  // 中文按连续 2 字及以上片段切分，兼容常见业务词命中注释
  for (const m of prompt.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const phrase = m[0];
    tokens.add(phrase);
    if (phrase.length >= 3) {
      for (let i = 0; i <= phrase.length - 2; i += 1) {
        tokens.add(phrase.slice(i, i + 2));
      }
    }
  }
  return Array.from(tokens);
}

/** 将 Schema 树展平为表清单（优先保留目标库，过滤明显系统库）。 */
export function flattenSchemaTables(
  tree: DbSchemaTree | null | undefined,
  preferredDb?: string | null,
): SchemaTableCandidate[] {
  if (!tree || !Array.isArray(tree.databases)) return [];
  const sysDbs = new Set([
    "information_schema",
    "performance_schema",
    "mysql",
    "sys",
    "template0",
    "template1",
  ]);
  const list: SchemaTableCandidate[] = [];
  for (const db of tree.databases) {
    const isPref = preferredDb && db.name === preferredDb;
    if (!isPref && sysDbs.has(db.name.toLowerCase())) continue;
    for (const table of db.tables) {
      list.push({
        database: db.name,
        table,
        fullName: db.name ? `${db.name}.${table.name}` : table.name,
      });
    }
  }
  return list;
}

/**
 * 基于提问关键词与 `@表名` 显式引用，按字符预算筛选最相关数据库表结构注入 AI 上下文。
 */
export function buildRelevantSchemaPrompt(params: {
  prompt: string;
  connectionName: string;
  dialect: string;
  preferredDb?: string | null;
  schemaTree: DbSchemaTree | null | undefined;
  structuresByKey?: Record<string, DbTableStructure>;
  maxTables?: number;
  maxChars?: number;
}): { contextText: string; matchedTables: string[] } {
  const {
    prompt,
    connectionName,
    dialect,
    preferredDb,
    schemaTree,
    structuresByKey = {},
    maxTables = 20,
    maxChars = 6000,
  } = params;

  const candidates = flattenSchemaTables(schemaTree, preferredDb);
  if (candidates.length === 0) {
    return { contextText: "", matchedTables: [] };
  }

  const atMentions = extractAtTableMentions(prompt);
  const tokens = extractQueryTokens(prompt);

  const scored = candidates.map((cand) => {
    const tblLower = cand.table.name.toLowerCase();
    const fullLower = cand.fullName.toLowerCase();
    const commentLower = (cand.table.comment ?? "").toLowerCase();
    let score = 0;

    if (preferredDb && cand.database === preferredDb) {
      score += 4;
    }

    for (const mention of atMentions) {
      if (tblLower === mention || fullLower === mention) {
        score += 120;
      } else if (tblLower.includes(mention) || fullLower.includes(mention)) {
        score += 65;
      }
    }

    for (const tok of tokens) {
      if (tblLower === tok) {
        score += 30;
      } else if (tblLower.includes(tok)) {
        score += 12;
      }
      if (commentLower && commentLower.includes(tok)) {
        score += 10;
      }
    }

    const structKey = `${cand.database}::${cand.table.name}`;
    const struct = structuresByKey[structKey];
    if (struct) {
      for (const col of struct.columns) {
        const colLower = col.name.toLowerCase();
        const colComment = (col.comment ?? "").toLowerCase();
        for (const tok of tokens) {
          if (colLower === tok || colLower.includes(tok)) score += 6;
          if (colComment && colComment.includes(tok)) score += 5;
        }
      }
    }

    return { cand, score, struct };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.cand.fullName.localeCompare(b.cand.fullName);
  });

  const header = [
    `[当前数据库上下文] 连接：${connectionName}（方言：${dialect.toUpperCase()}${
      preferredDb ? `，当前库：${preferredDb}` : ""
    }）`,
    "请严格依据以下真实表名与字段生成可执行的 SQL，不要臆造不存在的表或列：",
  ].join("\n");

  const lines: string[] = [header];
  const matchedTables: string[] = [];
  let charCount = header.length;

  for (const item of scored.slice(0, maxTables)) {
    const { cand, struct } = item;
    const commentPart = cand.table.comment ? ` — ${cand.table.comment}` : "";
    let line = `- ${cand.fullName} (${cand.table.tableType})${commentPart}`;
    if (struct && struct.columns.length > 0) {
      const colBriefs = struct.columns.slice(0, 32).map((c) => {
        const pk = c.isPrimaryKey ? " PK" : "";
        const nn = c.nullable ? "" : " NOT NULL";
        const cm = c.comment ? ` /*${c.comment.slice(0, 24)}*/` : "";
        return `${c.name}:${c.dataType}${pk}${nn}${cm}`;
      });
      const more = struct.columns.length > 32 ? `, ...(+${struct.columns.length - 32})` : "";
      line += `\n  字段: ${colBriefs.join(", ")}${more}`;
    }

    if (charCount + line.length + 1 > maxChars && matchedTables.length > 0) {
      break;
    }
    lines.push(line);
    matchedTables.push(cand.fullName);
    charCount += line.length + 1;
  }

  return {
    contextText: lines.join("\n"),
    matchedTables,
  };
}
