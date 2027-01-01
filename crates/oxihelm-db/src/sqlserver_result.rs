//! SQL Server 结果集与受影响行数归集（独立模块，避免撑大 `sqlserver.rs`）。
//!
//! - `MssqlResultCollector` 以每次 `QueryItem::Metadata` 为新结果集边界重置列名/行缓冲，
//!   避免多语句返回多个结果集时把后续结果集的行混进首结果集表头；
//! - `MssqlResultTracker` 消费同一次 TDS token 流（Metadata / Row / RowsAffected），仅对极小 exact 面
//!   （分号分隔的简单 INSERT/UPDATE/DELETE，不含 OUTPUT，可选末尾唯一纯 SELECT）按序累计：
//!   - `Write`：无结果集的简单写入，Done 行数计为受影响行数；
//!   - `RowQuery`：仅允许单条或末尾唯一纯 SELECT，Done 行数不计入；
//!   - 含 OUTPUT、DDL、权限、控制流、EXEC/过程、SET、WAITFOR、无分号多语句、MERGE、CTE 等一律
//!     `dynamic = true`，直接放弃精确 affected_rows（返回 0），结果集完整保留；
//!   - 静态队列与事件形态失配、Done 事件多余或队列未耗尽（finish）时统一 fail-closed：置 dynamic、
//!     清空队列并把已累计 affected_rows 归零。

use std::collections::VecDeque;

use serde_json::Value as JsonValue;
use tiberius::{ColumnData, Row};

use crate::sqlserver::tds_column_to_json;

pub(crate) use crate::sqlserver_batch::{analyze_batch, StmtKind};

/// 单次查询最大预览行数。
pub(crate) const MAX_PREVIEW_ROWS: usize = 2000;

/// SQL Server 结果集归集器：每次出现新元数据即开启新结果集（最终保留最后一个结果集）。
#[derive(Debug, Default)]
pub(crate) struct MssqlResultCollector {
    columns: Vec<String>,
    rows: Vec<Vec<JsonValue>>,
    truncated: bool,
}

impl MssqlResultCollector {
    /// 以新结果集的列名重置边界，清空上一结果集的行与截断标记。
    pub(crate) fn start_result_set(&mut self, columns: Vec<String>) {
        self.columns = columns;
        self.rows.clear();
        self.truncated = false;
    }

    /// 追加一行数据；超过预览上限时仅置截断标记，不再收集后续行。
    pub(crate) fn push_row(&mut self, row: Vec<JsonValue>) {
        if self.rows.len() < MAX_PREVIEW_ROWS {
            self.rows.push(row);
        } else {
            self.truncated = true;
        }
    }

    /// 产出最终结果集 `(columns, rows, truncated)`。
    pub(crate) fn finish(self) -> (Vec<String>, Vec<Vec<JsonValue>>, bool) {
        (self.columns, self.rows, self.truncated)
    }
}

/// 将空白列名补位为 `col_N`（保持与既有 SQL Server 驱动输出一致）。
pub(crate) fn normalize_mssql_columns(raw: &[String]) -> Vec<String> {
    raw.iter()
        .enumerate()
        .map(|(i, n)| {
            if n.is_empty() {
                format!("col_{}", i + 1)
            } else {
                n.clone()
            }
        })
        .collect()
}

/// 同一次 TDS token 流的结果集 + 受影响行数归集器。
#[derive(Debug)]
pub(crate) struct MssqlResultTracker {
    collector: MssqlResultCollector,
    affected_rows: u64,
    kinds: VecDeque<StmtKind>,
    saw_result_since_done: bool,
    /// 批次含动态执行路径（IF/ELSE/WHILE/TRY/CATCH/EXEC/裸过程/无分号混排等）：
    /// 直接放弃精确 affected_rows，只保留结果集，绝不阻塞或伪造行数。
    dynamic: bool,
}

impl MssqlResultTracker {
    pub(crate) fn new(sql: &str) -> Self {
        let analysis = analyze_batch(sql);
        Self {
            collector: MssqlResultCollector::default(),
            affected_rows: 0,
            kinds: analysis.kinds.into(),
            saw_result_since_done: false,
            dynamic: analysis.dynamic,
        }
    }

    pub(crate) fn on_metadata(&mut self, columns: Vec<String>) {
        self.collector.start_result_set(columns);
        self.saw_result_since_done = true;
    }

    pub(crate) fn on_row(&mut self, row: Vec<JsonValue>) {
        self.collector.push_row(row);
        self.saw_result_since_done = true;
    }

    /// 处理 Done token 报告的行数：按语句类别只累计 Write / OutputDml，
    /// SELECT/SET/DECLARE 等语句的 Done 行数不计入受影响行数。
    ///
    /// 同时用「该 Done 之前是否收到过 Metadata/Row」校验观测类别与静态期望是否一致；
    /// 动态控制流（IF/CATCH/循环）导致错位时宁可不计数，也不伪造精确 affected_rows。
    pub(crate) fn on_rows_affected(&mut self, rows: u64) {
        let produced_result = self.saw_result_since_done;
        self.saw_result_since_done = false;
        if self.dynamic {
            // 动态批次：放弃精确 affected_rows（返回 0），结果集仍已完整归集
            return;
        }
        let Some(kind) = self.kinds.pop_front() else {
            // 事件数多于静态队列：失配即 fail-closed，清空队列与已累计受影响行数
            self.fail_closed();
            return;
        };
        let expects_result = matches!(kind, StmtKind::RowQuery);
        if expects_result != produced_result {
            // 队首期望与事件形态（有无结果集）失配：fail-closed，不再保留部分计数
            self.fail_closed();
            return;
        }
        if matches!(kind, StmtKind::Write) {
            self.affected_rows = self.affected_rows.saturating_add(rows);
        }
    }

    /// 失配 fail-closed：置 dynamic、清空静态队列并把已累计 affected_rows 归零，后续事件不再计数。
    fn fail_closed(&mut self) {
        self.dynamic = true;
        self.kinds.clear();
        self.affected_rows = 0;
    }

    /// 产出最终 `(columns, rows, truncated, affected_rows)`。
    pub(crate) fn finish(mut self) -> (Vec<String>, Vec<Vec<JsonValue>>, bool, u64) {
        // 静态队列未被全部 Done 事件消费（如两条写入只收到一个 Done）：fail-closed 清零
        if !self.dynamic && !self.kinds.is_empty() {
            self.fail_closed();
        }
        let (columns, rows, truncated) = self.collector.finish();
        (columns, rows, truncated, self.affected_rows)
    }
}

/// 流式导出遇到新结果集元数据时的处理决策。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MssqlExportMetadataAction {
    /// 尚未向 sink 发出列头：用新结果集列名替换（覆盖零行首结果集场景）。
    ReplaceColumns,
    /// 已向 sink 发出列头：拒绝多结果集导出，避免把后续结果集的行混进旧列头。
    RejectMultiResult,
}

/// 判断流式导出遇到新 `Metadata` 时是否必须拒绝（已输出列头后再出现结果集）。
pub(crate) fn mssql_export_on_metadata(columns_emitted: bool) -> MssqlExportMetadataAction {
    if columns_emitted {
        MssqlExportMetadataAction::RejectMultiResult
    } else {
        MssqlExportMetadataAction::ReplaceColumns
    }
}

/// 流式导出通道专用：`Binary` 列保留原始字节（展示层仍使用 `0x… (N B)` 占位），其余列沿用展示语义。
pub(crate) fn row_to_export_cells(row: Row) -> Vec<crate::query_export::ExportCell> {
    row.into_iter()
        .map(|col| match &col {
            ColumnData::Binary(Some(bytes)) => {
                crate::query_export::ExportCell::Bytes(bytes.to_vec())
            }
            _ => crate::query_export::ExportCell::Json(tds_column_to_json(&col)),
        })
        .collect()
}
