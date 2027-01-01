import { oxiBridge } from "../../lib/bridge";
import type { DbTableStructure } from "../../types/oxihelm";

/**
 * ER 图数据加载：经内核 `db_database_docs` 并发读取当前库全部表与视图结构。
 * 不设表数量硬上限（取消历史 80 表截断），视图同样作为关系图节点参与排布。
 */
export async function fetchErDiagramStructures(
  connId: string,
  database: string,
  onProgress?: (done: number, total: number) => void,
): Promise<DbTableStructure[]> {
  const result = await oxiBridge.dbDatabaseDocs({
    connectionId: connId,
    database: database || null,
    includeObjects: false,
  });
  const structures = result.tables ?? [];
  onProgress?.(structures.length, structures.length);
  return structures;
}
