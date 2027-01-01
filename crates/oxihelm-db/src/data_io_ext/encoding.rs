//! 文本编码识别与按行流式解码（迭代 C P1-5）。
//!
//! - 整段解码 [`decode_text_bytes`]：UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE / GB18030（兼容 GBK）；
//! - 按行流式解码 [`EncodedLines`]：常数内存逐行读取，供 `.sql` 导入、CSV/NDJSON 预览与导入共用，
//!   避免整文件 `fs::read_to_string` 进内存，同时保留原文件字节计数用于进度条。

use std::fs::File;
use std::io::{BufRead, BufReader, Cursor, Read};
use std::path::Path;

use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
use oxihelm_types::{OxiError, OxiResult};

/// 编码探测时最多读取的文件头字节数（足以识别 BOM、UTF-16 空字节分布与 UTF-8 合法性）。
const DETECT_HEAD_BYTES: usize = 64 * 1024;

/// 支持的文本编码。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Gb18030,
}

impl TextEncoding {
    /// 面向 UI / 预览结果展示的编码名称（兼容既有 "UTF-8 (BOM)" 文案）。
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Utf8Bom => "UTF-8 (BOM)",
            Self::Utf16Le => "UTF-16LE",
            Self::Utf16Be => "UTF-16BE",
            Self::Gb18030 => "GB18030",
        }
    }
}

/// 识别文本编码：BOM 优先 → 无 BOM UTF-16 启发式 → UTF-8 合法性 → 非法 UTF-8 回退 GB18030。
pub(crate) fn detect_encoding(head: &[u8], truncated: bool) -> TextEncoding {
    if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return TextEncoding::Utf8Bom;
    }
    if head.starts_with(&[0xFF, 0xFE]) {
        return TextEncoding::Utf16Le;
    }
    if head.starts_with(&[0xFE, 0xFF]) {
        return TextEncoding::Utf16Be;
    }
    if let Some(enc) = detect_bomless_utf16(head) {
        return enc;
    }
    if is_valid_utf8_prefix(head, truncated) {
        TextEncoding::Utf8
    } else {
        TextEncoding::Gb18030
    }
}

/// 无 BOM UTF-16 启发式：ASCII 文本在 UTF-16 中每隔一个字节为 0。
fn detect_bomless_utf16(head: &[u8]) -> Option<TextEncoding> {
    let even_len = head.len() - (head.len() % 2);
    if even_len < 8 {
        return None;
    }
    let sample = &head[..even_len];
    let (mut even_nul, mut odd_nul) = (0usize, 0usize);
    for pair in sample.as_chunks::<2>().0 {
        if pair[0] == 0 {
            even_nul += 1;
        }
        if pair[1] == 0 {
            odd_nul += 1;
        }
    }
    let pairs = even_len / 2;
    let threshold = (pairs / 10).max(1);
    if odd_nul >= threshold && odd_nul > even_nul * 4 {
        if let Some(decoded) = decode_utf16_strict(sample, true) {
            if plausible_text(&decoded) {
                return Some(TextEncoding::Utf16Le);
            }
        }
    }
    if even_nul >= threshold && even_nul > odd_nul * 4 {
        if let Some(decoded) = decode_utf16_strict(sample, false) {
            if plausible_text(&decoded) {
                return Some(TextEncoding::Utf16Be);
            }
        }
    }
    None
}

fn decode_utf16_strict(bytes: &[u8], little_endian: bool) -> Option<String> {
    let even_len = bytes.len() - (bytes.len() % 2);
    let units: Vec<u16> = bytes[..even_len]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|p| {
            if little_endian {
                u16::from_le_bytes([p[0], p[1]])
            } else {
                u16::from_be_bytes([p[0], p[1]])
            }
        })
        .collect();
    let mut out = String::with_capacity(units.len());
    for ch in char::decode_utf16(units) {
        match ch {
            Ok(c) => out.push(c),
            Err(_) => return None,
        }
    }
    Some(out)
}

/// 判断解码后的文本是否像正常文本（控制字符占比低），避免把二进制误判为 UTF-16。
fn plausible_text(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let mut control = 0usize;
    let mut total = 0usize;
    for c in text.chars() {
        total += 1;
        if c.is_control() && !matches!(c, '\t' | '\r' | '\n') {
            control += 1;
        }
    }
    control * 20 < total.max(1)
}

/// 判断头部字节是否为合法 UTF-8；允许被截断样本末尾存在不完整的多字节序列。
fn is_valid_utf8_prefix(head: &[u8], truncated: bool) -> bool {
    match std::str::from_utf8(head) {
        Ok(_) => true,
        Err(e) => truncated && e.error_len().is_none() && e.valid_up_to() > 0,
    }
}

/// 整段字节解码：返回 `(文本, 编码名称)`，自动剥离 BOM。
pub(crate) fn decode_text_bytes(bytes: &[u8]) -> (String, &'static str) {
    let enc = detect_encoding(bytes, false);
    (decode_with(enc, bytes), enc.label())
}

/// 按已识别编码解码整段字节。
pub(crate) fn decode_with(enc: TextEncoding, bytes: &[u8]) -> String {
    match enc {
        TextEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        TextEncoding::Utf8Bom => {
            let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            String::from_utf8_lossy(body).into_owned()
        }
        TextEncoding::Utf16Le => decode_utf16_body(bytes, true),
        TextEncoding::Utf16Be => decode_utf16_body(bytes, false),
        TextEncoding::Gb18030 => {
            let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            GB18030.decode_without_bom_handling(body).0.into_owned()
        }
    }
}

fn decode_utf16_body(bytes: &[u8], little_endian: bool) -> String {
    let body = if little_endian {
        bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes)
    } else {
        bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes)
    };
    let (cow, _) = if little_endian {
        UTF_16LE.decode_without_bom_handling(body)
    } else {
        UTF_16BE.decode_without_bom_handling(body)
    };
    cow.into_owned()
}

/// 解码文件头样本（可能被截断）供格式与分隔符探测使用，末尾不完整字符安全忽略。
pub(crate) fn decode_head_sample(head: &[u8]) -> String {
    let enc = detect_encoding(head, true);
    let mut text = match enc {
        TextEncoding::Utf16Le => decode_utf16_strict(head, true).unwrap_or_default(),
        TextEncoding::Utf16Be => decode_utf16_strict(head, false).unwrap_or_default(),
        other => decode_with(other, head),
    };
    if text.starts_with('\u{feff}') {
        text.remove(0);
    }
    text.trim_end_matches('\u{FFFD}').to_string()
}

/// 按行流式解码器：保留行尾 `\n`（与 `BufRead::read_until` 语义一致），自动剥离首行 BOM。
pub(crate) struct EncodedLines {
    reader: Box<dyn BufRead + Send>,
    encoding: TextEncoding,
    consumed: u64,
    first_line: bool,
    eof: bool,
}

impl EncodedLines {
    /// 打开磁盘文本文件并探测编码。
    pub(crate) fn open_path(path: &Path) -> OxiResult<(Self, TextEncoding)> {
        let file = File::open(path).map_err(|e| {
            OxiError::Execution(format!("打开文本文件失败（{}）: {e}", path.display()))
        })?;
        Self::from_reader(file)
    }

    /// 使用任意可读对象构造（先读头部样本探测编码，再链式还原全部字节）。
    pub(crate) fn from_reader<R: Read + Send + 'static>(
        mut reader: R,
    ) -> OxiResult<(Self, TextEncoding)> {
        let mut head = vec![0u8; DETECT_HEAD_BYTES];
        let mut filled = 0usize;
        while filled < head.len() {
            let n = reader
                .read(&mut head[filled..])
                .map_err(|e| OxiError::Execution(format!("读取文本文件头失败: {e}")))?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        head.truncate(filled);
        let truncated = filled == DETECT_HEAD_BYTES;
        let encoding = detect_encoding(&head, truncated);
        let chained: Box<dyn BufRead + Send> = Box::new(BufReader::with_capacity(
            64 * 1024,
            Cursor::new(head).chain(reader),
        ));
        Ok((
            Self {
                reader: chained,
                encoding,
                consumed: 0,
                first_line: true,
                eof: false,
            },
            encoding,
        ))
    }

    /// 从内存字节构造（用于单测与小文件）。
    #[cfg(test)]
    pub(crate) fn from_bytes(bytes: Vec<u8>) -> (Self, TextEncoding) {
        let encoding = detect_encoding(&bytes, false);
        let chained: Box<dyn BufRead + Send> = Box::new(BufReader::new(Cursor::new(bytes)));
        (
            Self {
                reader: chained,
                encoding,
                consumed: 0,
                first_line: true,
                eof: false,
            },
            encoding,
        )
    }

    /// 已读取的原始字节数（用于导入进度统计）。
    pub(crate) fn bytes_read(&self) -> u64 {
        self.consumed
    }

    /// 读取下一行（含行尾换行符）；文件结束返回 `None`。
    pub(crate) fn next_line(&mut self) -> OxiResult<Option<String>> {
        if self.eof {
            return Ok(None);
        }
        let line = match self.encoding {
            TextEncoding::Utf16Le => self.read_utf16_line(true)?,
            TextEncoding::Utf16Be => self.read_utf16_line(false)?,
            TextEncoding::Utf8 | TextEncoding::Utf8Bom => {
                self.read_byte_line(TextEncoding::Utf8)?
            }
            TextEncoding::Gb18030 => self.read_byte_line(TextEncoding::Gb18030)?,
        };
        Ok(line.map(|mut text| {
            if self.first_line {
                self.first_line = false;
                if let Some(rest) = text.strip_prefix('\u{feff}') {
                    text = rest.to_string();
                }
            }
            text
        }))
    }

    fn read_byte_line(&mut self, enc: TextEncoding) -> OxiResult<Option<String>> {
        let mut raw = Vec::new();
        let n = self
            .reader
            .read_until(b'\n', &mut raw)
            .map_err(|e| OxiError::Execution(format!("读取文本行失败: {e}")))?;
        if n == 0 {
            self.eof = true;
            return Ok(None);
        }
        self.consumed += n as u64;
        let text = match enc {
            TextEncoding::Gb18030 => GB18030.decode_without_bom_handling(&raw).0.into_owned(),
            _ => String::from_utf8_lossy(&raw).into_owned(),
        };
        Ok(Some(text))
    }

    fn read_utf16_line(&mut self, little_endian: bool) -> OxiResult<Option<String>> {
        let mut units: Vec<u16> = Vec::new();
        let mut line_bytes = 0u64;
        let mut terminated = false;
        loop {
            let mut pair = [0u8; 2];
            let mut got = 0usize;
            while got < 2 {
                let available = self
                    .reader
                    .fill_buf()
                    .map_err(|e| OxiError::Execution(format!("读取 UTF-16 文本失败: {e}")))?;
                if available.is_empty() {
                    break;
                }
                let take = (2 - got).min(available.len());
                pair[got..got + take].copy_from_slice(&available[..take]);
                self.reader.consume(take);
                got += take;
                line_bytes += take as u64;
            }
            if got == 0 {
                break;
            }
            if got == 1 {
                // 文件末尾孤立单字节：按替换字符收尾
                units.push(0xFFFD);
                break;
            }
            let unit = if little_endian {
                u16::from_le_bytes(pair)
            } else {
                u16::from_be_bytes(pair)
            };
            if unit == 0x000A {
                terminated = true;
                break;
            }
            units.push(unit);
        }
        if line_bytes == 0 {
            self.eof = true;
            return Ok(None);
        }
        self.consumed += line_bytes;
        let mut text = String::from_utf16_lossy(&units);
        if terminated {
            text.push('\n');
        }
        Ok(Some(text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_utf16(text: &str, little_endian: bool, bom: bool) -> Vec<u8> {
        let mut out = Vec::new();
        if bom {
            out.extend_from_slice(if little_endian {
                &[0xFF, 0xFE]
            } else {
                &[0xFE, 0xFF]
            });
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&if little_endian {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        out
    }

    #[test]
    fn decode_utf8_bom_and_plain_utf8() {
        let plain = "id,name\n1,中文\n".as_bytes();
        assert_eq!(
            decode_text_bytes(plain),
            ("id,name\n1,中文\n".to_string(), "UTF-8")
        );
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice(plain);
        assert_eq!(
            decode_text_bytes(&bom),
            ("id,name\n1,中文\n".to_string(), "UTF-8 (BOM)")
        );
    }

    #[test]
    fn decode_utf16_le_and_be_with_bom() {
        let text = "id,名称\n1,中文值\n";
        let le = encode_utf16(text, true, true);
        assert_eq!(decode_text_bytes(&le), (text.to_string(), "UTF-16LE"));
        let be = encode_utf16(text, false, true);
        assert_eq!(decode_text_bytes(&be), (text.to_string(), "UTF-16BE"));
    }

    #[test]
    fn decode_bomless_utf16_heuristic() {
        let text = "id,name,amount\n1,alpha,12.5\n2,beta,7.0\n";
        let le = encode_utf16(text, true, false);
        assert_eq!(decode_text_bytes(&le), (text.to_string(), "UTF-16LE"));
        let be = encode_utf16(text, false, false);
        assert_eq!(decode_text_bytes(&be), (text.to_string(), "UTF-16BE"));
    }

    #[test]
    fn decode_gbk_fallback_and_invalid_bytes() {
        // GBK：中(D6 D0) 文(CE C4) 值(D6 B5)
        let mut gbk = b"name,note\n".to_vec();
        gbk.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4, b',', 0xD6, 0xB5, b'\n']);
        assert_eq!(detect_encoding(&gbk, false), TextEncoding::Gb18030);
        assert_eq!(
            decode_text_bytes(&gbk),
            ("name,note\n中文,值\n".to_string(), "GB18030")
        );
        // UTF-8 非法字节同样回退 GB18030 且不 panic
        let invalid = vec![0xFF, 0xFF, 0xFF, 0x80];
        let (text, label) = decode_text_bytes(&invalid);
        assert_eq!(label, "GB18030");
        assert!(!text.is_empty());
    }

    #[test]
    fn encoded_lines_utf8_bom_strips_bom_and_tracks_bytes() {
        let mut data = vec![0xEF, 0xBB, 0xBF];
        data.extend_from_slice("SELECT 1;\nSELECT 2;".as_bytes());
        let total = data.len() as u64;
        let (mut lines, enc) = EncodedLines::from_bytes(data);
        assert_eq!(enc, TextEncoding::Utf8Bom);
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("SELECT 1;\n"));
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("SELECT 2;"));
        assert_eq!(lines.next_line().unwrap(), None);
        assert_eq!(lines.bytes_read(), total);
    }

    #[test]
    fn encoded_lines_gbk_and_utf16_streaming() {
        let mut gbk = b"id,note\n".to_vec();
        gbk.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4, b'\n', b'2', b',', b'x', b'\n']);
        let (mut lines, enc) = EncodedLines::from_bytes(gbk);
        assert_eq!(enc, TextEncoding::Gb18030);
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("id,note\n"));
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("中文\n"));
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("2,x\n"));
        assert_eq!(lines.next_line().unwrap(), None);

        let text = "SELECT '中';\r\nSELECT 2;\nSELECT 3;";
        for (little, expected) in [
            (true, TextEncoding::Utf16Le),
            (false, TextEncoding::Utf16Be),
        ] {
            let data = encode_utf16(text, little, true);
            let total = data.len() as u64;
            let (mut lines, enc) = EncodedLines::from_bytes(data);
            assert_eq!(enc, expected);
            assert_eq!(
                lines.next_line().unwrap().as_deref(),
                Some("SELECT '中';\r\n")
            );
            assert_eq!(lines.next_line().unwrap().as_deref(), Some("SELECT 2;\n"));
            assert_eq!(lines.next_line().unwrap().as_deref(), Some("SELECT 3;"));
            assert_eq!(lines.next_line().unwrap(), None);
            assert_eq!(lines.bytes_read(), total);
        }
    }

    #[test]
    fn decode_head_sample_handles_truncated_multibyte_tail() {
        // 截断在 GBK 双字节字符中间也能安全探测分隔符
        let sample = b"id,name\n1,\xD6";
        let decoded = decode_head_sample(sample);
        assert!(decoded.starts_with("id,name"));
        // UTF-16LE 样本按字符解码
        let utf16 = encode_utf16("a,b\n1,2\n", true, true);
        assert_eq!(decode_head_sample(&utf16), "a,b\n1,2\n");
    }
}
