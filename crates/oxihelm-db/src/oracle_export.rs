//! Oracle 流式导出：单次查询 + `fetch_more` 游标分批读取（无跨页重复/漏行、无 O(n²) 偏移分页）。
//!
//! Oracle 单条 SELECT 游标自带语句级读一致性（SCN 快照），配合 `fetch_more` 增量取数：
//! - 不重复执行原 SQL、不使用 ROWNUM 高层偏移分页；
//! - 每批最多 `ORACLE_EXPORT_FETCH_SIZE` 行，内存有界；
//! - 达到 `max_rows` 后可依据 `has_more` 判定截断，无需把剩余结果读入内存。

use std::future::Future;
use std::pin::Pin;

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult};

use crate::query_export::{ExportCell, ExportSink, ExportSummary, BATCH_SIZE};

/// `fetch_more` 每次向 Oracle 请求的行数上限。
const ORACLE_EXPORT_FETCH_SIZE: usize = 1000;
/// oracle-rs 0.1.7 初始查询固定预取行数（`execute_query_with_params` 硬编码 100）。
pub(crate) const ORACLE_INITIAL_PREFETCH_ROWS: usize = 100;

/// 判定 oracle-rs 0.1.7 初始查询是否可能还有更多行。
///
/// 该版本 `parse_query_response_with_columns` 把 `has_more_rows` 硬编码为 `false`，
/// 仅返回 `cursor_id`；因此当首批满 100 行且存在游标句柄时必须继续 `fetch_more`，
/// 否则超过首批的数据会被静默丢弃。
pub(crate) fn initial_batch_has_more(
    has_more_flag: bool,
    rows_returned: usize,
    cursor_id: u16,
) -> bool {
    has_more_flag || (rows_returned >= ORACLE_INITIAL_PREFETCH_ROWS && cursor_id != 0)
}

/// 判定 `fetch_more` 批次之后是否可能还有更多行：
/// 返回行数达到请求数（满批）或驱动报告 has_more 时继续，返回空批/不足一批视为游标结束。
pub(crate) fn fetched_batch_has_more(
    has_more_flag: bool,
    rows_returned: usize,
    requested: usize,
) -> bool {
    rows_returned > 0 && (has_more_flag || rows_returned >= requested)
}

/// 游标耗尽类 Oracle 错误（ORA-01002 fetch out of sequence / ORA-01403 no data found）。
fn oracle_cursor_exhausted(err: &oracle_rs::Error) -> bool {
    matches!(
        err,
        oracle_rs::Error::OracleError { code, .. } if matches!(*code, 1002 | 1403)
    )
}

/// 游标批次抽象（便于离线单测流式截断/顺序语义）。
pub(crate) struct OracleCursorBatch {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<ExportCell>>,
    pub has_more: bool,
}

pub(crate) type OracleBatchFuture<'a> =
    Pin<Box<dyn Future<Output = OxiResult<OracleCursorBatch>> + Send + 'a>>;

/// Oracle 行数据源（真实实现使用 oracle-rs 游标，测试使用内存假游标）。
pub(crate) trait OracleCursorSource {
    fn next_batch(&mut self, fetch_size: u32) -> OracleBatchFuture<'_>;
}

struct OracleRsCursor<'a> {
    conn: &'a oracle_rs::Connection,
    column_info: Vec<oracle_rs::ColumnInfo>,
    columns: Vec<String>,
    cursor_id: u16,
    has_more: bool,
    pending_rows: Vec<oracle_rs::Row>,
    initial_consumed: bool,
}

impl OracleRsCursor<'_> {
    fn convert_rows(&self, rows: &[oracle_rs::Row]) -> Vec<Vec<ExportCell>> {
        rows.iter()
            .map(|row| {
                (0..self.columns.len())
                    .map(|i| {
                        row.get(i)
                            .map(crate::oracle_driver::oracle_value_to_export_cell)
                            .unwrap_or(ExportCell::Json(serde_json::Value::Null))
                    })
                    .collect()
            })
            .collect()
    }
}

impl OracleCursorSource for OracleRsCursor<'_> {
    fn next_batch(&mut self, fetch_size: u32) -> OracleBatchFuture<'_> {
        if !self.initial_consumed {
            self.initial_consumed = true;
            let rows = self.convert_rows(&self.pending_rows);
            let has_more =
                initial_batch_has_more(self.has_more, self.pending_rows.len(), self.cursor_id);
            self.has_more = has_more;
            let columns = self.columns.clone();
            self.pending_rows.clear();
            return Box::pin(async move {
                Ok(OracleCursorBatch {
                    columns,
                    rows,
                    has_more,
                })
            });
        }
        if !self.has_more {
            let columns = self.columns.clone();
            return Box::pin(async move {
                Ok(OracleCursorBatch {
                    columns,
                    rows: Vec::new(),
                    has_more: false,
                })
            });
        }
        let conn = self.conn;
        let column_info = self.column_info.clone();
        let cursor_id = self.cursor_id;
        let requested = fetch_size as usize;
        Box::pin(async move {
            let page = match conn.fetch_more(cursor_id, &column_info, fetch_size).await {
                Ok(page) => page,
                Err(err) if oracle_cursor_exhausted(&err) => {
                    self.has_more = false;
                    return Ok(OracleCursorBatch {
                        columns: self.columns.clone(),
                        rows: Vec::new(),
                        has_more: false,
                    });
                }
                Err(err) => {
                    return Err(OxiError::Execution(format!(
                        "Oracle 导出流式读取失败: {err}"
                    )));
                }
            };
            if page.cursor_id != 0 {
                self.cursor_id = page.cursor_id;
            }
            let returned = page.rows.len();
            let rows = self.convert_rows(&page.rows);
            let has_more = fetched_batch_has_more(page.has_more_rows, returned, requested);
            self.has_more = has_more;
            Ok(OracleCursorBatch {
                columns: self.columns.clone(),
                rows,
                has_more,
            })
        })
    }
}

/// 驱动游标批次并按 `limit` 截断、按 512 行批量回调 sink。
pub(crate) async fn pump_oracle_cursor<S: ExportSink, C: OracleCursorSource>(
    cursor: &mut C,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let mut total = 0u64;
    let mut truncated = false;
    let mut columns_emitted = false;
    let mut batch: Vec<Vec<ExportCell>> = Vec::with_capacity(BATCH_SIZE);
    loop {
        let page = cursor.next_batch(ORACLE_EXPORT_FETCH_SIZE as u32).await?;
        if !page.columns.is_empty() && !columns_emitted {
            sink.on_columns(&page.columns)?;
            columns_emitted = true;
        }
        let page_len = page.rows.len();
        for row in page.rows {
            if total >= limit as u64 {
                truncated = true;
                break;
            }
            total += 1;
            batch.push(row);
            if batch.len() >= BATCH_SIZE {
                sink.on_rows(&batch)?;
                batch.clear();
            }
        }
        if truncated {
            break;
        }
        // 若当前批恰好读满上限且游标仍可能还有更多行：继续探测下一批
        // （下一批有行则首行触发超限截断；无行则确认未截断，避免边界误报）
        if total >= limit as u64 && !page.has_more {
            break;
        }
        if page_len == 0 {
            break;
        }
        if !page.has_more {
            break;
        }
    }
    if !columns_emitted {
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    if !batch.is_empty() {
        sink.on_rows(&batch)?;
    }
    Ok(ExportSummary {
        row_count: total,
        truncated,
    })
}

/// Oracle 导出入口：单次执行原 SQL 获取游标，随后 `fetch_more` 流式读取。
pub(crate) async fn stream_oracle_export<S: ExportSink>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    sql: &str,
    limit: usize,
    sink: &mut S,
) -> OxiResult<ExportSummary> {
    let conn = crate::oracle_driver::open_conn(conn_info, password).await?;
    let res = conn
        .query(sql, &[])
        .await
        .map_err(|e| OxiError::Execution(format!("Oracle 导出查询失败: {e}")))?;
    if res.columns.is_empty() {
        let _ = conn.close().await;
        return Err(OxiError::Validation(
            "导出 SQL 必须是返回结果集的只读查询".into(),
        ));
    }
    let columns: Vec<String> = res.columns.iter().map(|c| c.name.clone()).collect();
    let result = {
        let mut cursor = OracleRsCursor {
            conn: &conn,
            column_info: res.columns.clone(),
            columns,
            cursor_id: res.cursor_id,
            has_more: res.has_more_rows,
            pending_rows: res.rows,
            initial_consumed: false,
        };
        pump_oracle_cursor(&mut cursor, limit, sink).await
    };
    let _ = conn.close().await;
    result
}
