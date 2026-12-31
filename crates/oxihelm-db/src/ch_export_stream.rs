//! ClickHouse `JSONCompactEachRowWithNames` 增量行流解析器（独立模块，避免 query_export 膨胀）。

use oxihelm_types::{OxiError, OxiResult};
use serde_json::Value as JsonValue;

/// ClickHouse 流式行事件。
#[derive(Debug, PartialEq)]
pub enum ChStreamEvent {
    Columns(Vec<String>),
    Row(Vec<JsonValue>),
}

/// ClickHouse `JSONCompactEachRowWithNames` 增量行解析器（支持任意字节分块与 UTF-8 跨块）。
#[derive(Default)]
pub struct ClickHouseLineStream {
    buf: Vec<u8>,
    saw_header: bool,
}

impl ClickHouseLineStream {
    pub fn new() -> Self {
        Self {
            buf: Vec::new(),
            saw_header: false,
        }
    }

    fn parse_line(&mut self, line: &str) -> OxiResult<ChStreamEvent> {
        if !self.saw_header {
            let cols: Vec<String> = serde_json::from_str(line)
                .map_err(|e| OxiError::Execution(format!("解析 ClickHouse 列名行失败: {e}")))?;
            self.saw_header = true;
            return Ok(ChStreamEvent::Columns(cols));
        }
        let cells: Vec<JsonValue> = serde_json::from_str(line)
            .map_err(|e| OxiError::Execution(format!("解析 ClickHouse 数据行失败: {e}")))?;
        Ok(ChStreamEvent::Row(cells))
    }

    pub fn feed(&mut self, chunk: &[u8]) -> OxiResult<Vec<ChStreamEvent>> {
        self.buf.extend_from_slice(chunk);
        self.drain_lines()
    }

    /// 流结束时解析最后一个无换行符的尾行（仅此时才允许解析不完整缓冲）。
    pub fn finish(&mut self) -> OxiResult<Vec<ChStreamEvent>> {
        let mut events = self.drain_lines()?;
        if !self.buf.is_empty() {
            let line = String::from_utf8_lossy(&self.buf).trim().to_string();
            self.buf.clear();
            if !line.is_empty() {
                events.push(self.parse_line(&line)?);
            }
        }
        Ok(events)
    }

    /// 仅在遇到完整换行符后才解析整行：分块边界处的 `]` 不再触发提前解析
    /// （嵌套数组/元组或含 `]` 的字符串可能尚未完整到达）。
    fn drain_lines(&mut self) -> OxiResult<Vec<ChStreamEvent>> {
        let mut events = Vec::new();
        while let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
            let line_bytes: Vec<u8> = self.buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            events.push(self.parse_line(trimmed)?);
        }
        Ok(events)
    }
}
