import { oxiBridge } from "../../lib/bridge";
import type { DbDocsLoadFailure } from "../../types/dbDocs";
import type { DbTableStructure } from "../../types/oxihelm";

/** ER 图加载结果：成功加载的表/视图结构 + 读取失败对象明细（显式上报，不静默丢弃）。 */
export interface ErDiagramLoadResult {
  structures: DbTableStructure[];
  failures: DbDocsLoadFailure[];
}

/**
 * ER 图数据加载：经内核 `db_database_docs` 并发读取当前库全部表与视图结构。
 * 不设表数量硬上限（取消历史 80 表截断），视图同样作为关系图节点参与排布；
 * 结构读取失败的对象通过 `failures` 显式返回，由调用方告警展示。
 */
export async function fetchErDiagramStructures(
  connId: string,
  database: string,
  onProgress?: (done: number, total: number) => void,
): Promise<ErDiagramLoadResult> {
  const result = await oxiBridge.dbDatabaseDocs({
    connectionId: connId,
    database: database || null,
    includeObjects: false,
  });
  const structures = result.tables ?? [];
  onProgress?.(structures.length, structures.length);
  return { structures, failures: result.failed ?? [] };
}
