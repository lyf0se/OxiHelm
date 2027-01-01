/** 数据库表触发器元数据（表设计器触发器页签）。 */
export interface DbTriggerMeta {
  name: string;
  timing: string;
  event: string;
  table: string;
  definition: string;
}
