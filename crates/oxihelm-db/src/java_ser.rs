//! 纯 Rust 零依赖 Java 对象序列化流（`ObjectOutputStream` / `AC ED 00 05`）解码器与十六进制格式化工具。
//!
//! 用于在 Redis 键详情中自动解析 Spring Boot `JdkSerializationRedisSerializer` 写入的二进制载荷，
//! 支持基础包装类、`String`、`BigDecimal`、`Date`、`java.time.*`（`LocalDate`/`LocalTime`/`LocalDateTime`/`Instant`）、
//! `ArrayList`/`LinkedList`/`HashSet`/`HashMap`/`LinkedHashMap`、数组、枚举与任意自定义 Java POJO。

use std::fmt::Write as _;

use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

const STREAM_MAGIC_0: u8 = 0xAC;
const STREAM_MAGIC_1: u8 = 0xED;
const STREAM_VERSION: u16 = 0x0005;

const TC_NULL: u8 = 0x70;
const TC_REFERENCE: u8 = 0x71;
const TC_CLASSDESC: u8 = 0x72;
const TC_OBJECT: u8 = 0x73;
const TC_STRING: u8 = 0x74;
const TC_ARRAY: u8 = 0x75;
const TC_CLASS: u8 = 0x76;
const TC_BLOCKDATA: u8 = 0x77;
const TC_ENDBLOCKDATA: u8 = 0x78;
const TC_RESET: u8 = 0x79;
const TC_BLOCKDATALONG: u8 = 0x7A;
const TC_EXCEPTION: u8 = 0x7B;
const TC_LONGSTRING: u8 = 0x7C;
const TC_PROXYCLASSDESC: u8 = 0x7D;
const TC_ENUM: u8 = 0x7E;

const BASE_WIRE_HANDLE: u32 = 0x007E_0000;

const SC_WRITE_METHOD: u8 = 0x01;
const SC_BLOCK_DATA: u8 = 0x08;
const SC_SERIALIZABLE: u8 = 0x02;
const SC_EXTERNALIZABLE: u8 = 0x04;

const MAX_DEPTH: usize = 32;
const MAX_COLLECTION_ITEMS: usize = 500;
const MAX_HANDLES: usize = 8192;

/// 判断原始字节是否以 Java 对象序列化流魔数（`AC ED 00 05`）开头。
pub fn is_java_serialized(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && bytes[0] == STREAM_MAGIC_0
        && bytes[1] == STREAM_MAGIC_1
        && u16::from_be_bytes([bytes[2], bytes[3]]) == STREAM_VERSION
}

/// 将原始字节格式化为标准 16 字节/行的十六进制 + ASCII 转储文本。
pub fn format_hex_dump(bytes: &[u8], max_bytes: usize) -> String {
    let shown = bytes.len().min(max_bytes);
    let mut out = String::with_capacity(shown * 4 + 64);
    for (row_idx, chunk) in bytes[..shown].chunks(16).enumerate() {
        let offset = row_idx * 16;
        let _ = write!(out, "{offset:08x}  ");
        for i in 0..16 {
            if i == 8 {
                out.push(' ');
            }
            if let Some(b) = chunk.get(i) {
                let _ = write!(out, "{b:02x} ");
            } else {
                out.push_str("   ");
            }
        }
        out.push_str(" |");
        for &b in chunk {
            let ch = if (0x20..=0x7E).contains(&b) {
                b as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push('|');
        if offset + chunk.len() < shown {
            out.push('\n');
        }
    }
    if bytes.len() > shown {
        let _ = write!(
            out,
            "\n... (共 {} 字节，仅展示前 {} 字节)",
            bytes.len(),
            shown
        );
    }
    out
}

/// 判断字节序列是否为干净的 UTF-8 可读文本（不含 NUL 或非空白控制字符）。
pub fn is_clean_utf8_text(bytes: &[u8]) -> bool {
    let Ok(s) = std::str::from_utf8(bytes) else {
        return false;
    };
    !s.bytes()
        .any(|b| b == 0 || (b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r')))
}

/// 解码 Java 对象序列化字节流为可读 JSON；无法完整解析时返回可读错误说明。
pub fn decode_java_serialized(bytes: &[u8]) -> Result<JsonValue, String> {
    if !is_java_serialized(bytes) {
        return Err("不是有效的 Java 序列化流（缺少 AC ED 00 05 魔数）".to_string());
    }
    let mut parser = Parser {
        data: bytes,
        pos: 4,
        handles: Vec::new(),
    };
    let val = parser.read_content(0)?;
    Ok(val)
}

#[derive(Debug, Clone)]
struct FieldDesc {
    type_code: u8,
    name: String,
}

#[derive(Debug, Clone)]
struct ClassDesc {
    name: String,
    flags: u8,
    fields: Vec<FieldDesc>,
    super_desc: Option<Box<ClassDesc>>,
}

#[derive(Debug, Clone)]
enum HandleEntry {
    Class(ClassDesc),
    Value(JsonValue),
    Placeholder,
}

struct Parser<'a> {
    data: &'a [u8],
    pos: usize,
    handles: Vec<HandleEntry>,
}

impl<'a> Parser<'a> {
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn peek_u8(&self) -> Result<u8, String> {
        self.data
            .get(self.pos)
            .copied()
            .ok_or_else(|| "Java 序列化流提前结束".to_string())
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        let b = self.peek_u8()?;
        self.pos += 1;
        Ok(b)
    }

    fn read_exact(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.remaining() < n {
            return Err("Java 序列化流字节不足".to_string());
        }
        let slice = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }

    fn read_i8(&mut self) -> Result<i8, String> {
        Ok(self.read_u8()? as i8)
    }

    fn read_u16(&mut self) -> Result<u16, String> {
        let b = self.read_exact(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn read_i16(&mut self) -> Result<i16, String> {
        Ok(self.read_u16()? as i16)
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        let b = self.read_exact(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_i32(&mut self) -> Result<i32, String> {
        Ok(self.read_u32()? as i32)
    }

    fn read_i64(&mut self) -> Result<i64, String> {
        let b = self.read_exact(8)?;
        Ok(i64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.read_u32()?))
    }

    fn read_f64(&mut self) -> Result<f64, String> {
        let b = self.read_exact(8)?;
        Ok(f64::from_bits(u64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ])))
    }

    fn read_utf(&mut self) -> Result<String, String> {
        let len = self.read_u16()? as usize;
        let raw = self.read_exact(len)?;
        Ok(decode_modified_utf8(raw))
    }

    fn read_long_utf(&mut self) -> Result<String, String> {
        let len_i64 = self.read_i64()?;
        if !(0..=4 * 1024 * 1024).contains(&len_i64) {
            return Err("Java 长字符串长度超出安全上限".to_string());
        }
        let raw = self.read_exact(len_i64 as usize)?;
        Ok(decode_modified_utf8(raw))
    }

    fn alloc_handle(&mut self, entry: HandleEntry) -> Result<usize, String> {
        if self.handles.len() >= MAX_HANDLES {
            return Err("Java 序列化引用表超出上限".to_string());
        }
        let idx = self.handles.len();
        self.handles.push(entry);
        Ok(idx)
    }

    fn resolve_handle(&self, wire: u32) -> Result<&HandleEntry, String> {
        let idx = wire
            .checked_sub(BASE_WIRE_HANDLE)
            .ok_or_else(|| format!("非法 Java 引用句柄: 0x{wire:08x}"))? as usize;
        self.handles
            .get(idx)
            .ok_or_else(|| format!("Java 引用句柄越界: #{idx}"))
    }

    fn read_content(&mut self, depth: usize) -> Result<JsonValue, String> {
        if depth > MAX_DEPTH {
            return Err("Java 序列化嵌套层数超出安全上限".to_string());
        }
        let tc = self.read_u8()?;
        match tc {
            TC_NULL => Ok(JsonValue::Null),
            TC_REFERENCE => {
                let wire = self.read_u32()?;
                match self.resolve_handle(wire)? {
                    HandleEntry::Value(v) => Ok(v.clone()),
                    HandleEntry::Class(c) => Ok(JsonValue::String(format!("class {}", c.name))),
                    HandleEntry::Placeholder => Ok(JsonValue::String("<circular-ref>".to_string())),
                }
            }
            TC_STRING => {
                let s = self.read_utf()?;
                let v = JsonValue::String(s);
                self.alloc_handle(HandleEntry::Value(v.clone()))?;
                Ok(v)
            }
            TC_LONGSTRING => {
                let s = self.read_long_utf()?;
                let v = JsonValue::String(s);
                self.alloc_handle(HandleEntry::Value(v.clone()))?;
                Ok(v)
            }
            TC_OBJECT => self.read_object(depth + 1),
            TC_ARRAY => self.read_array(depth + 1),
            TC_ENUM => self.read_enum(depth + 1),
            TC_CLASS => {
                let desc = self.read_class_desc(depth + 1)?;
                let name = desc
                    .map(|c| c.name)
                    .unwrap_or_else(|| "UnknownClass".to_string());
                let v = JsonValue::String(format!("class {name}"));
                self.alloc_handle(HandleEntry::Value(v.clone()))?;
                Ok(v)
            }
            TC_BLOCKDATA => {
                let len = self.read_u8()? as usize;
                let bytes = self.read_exact(len)?;
                Ok(JsonValue::String(format!(
                    "<blockdata {}B: {}>",
                    bytes.len(),
                    encode_hex_inline(bytes, 32)
                )))
            }
            TC_BLOCKDATALONG => {
                let len = self.read_u32()? as usize;
                let bytes = self.read_exact(len)?;
                Ok(JsonValue::String(format!(
                    "<blockdata {}B: {}>",
                    bytes.len(),
                    encode_hex_inline(bytes, 32)
                )))
            }
            TC_RESET => {
                self.handles.clear();
                self.read_content(depth + 1)
            }
            TC_EXCEPTION => {
                self.handles.clear();
                let ex = self.read_content(depth + 1)?;
                self.handles.clear();
                Ok(serde_json::json!({ "@exception": ex }))
            }
            other => Err(format!("未识别的 Java 序列化标记: 0x{other:02x}")),
        }
    }

    fn read_class_desc(&mut self, depth: usize) -> Result<Option<ClassDesc>, String> {
        if depth > MAX_DEPTH {
            return Err("Java 类描述继承层数超出上限".to_string());
        }
        let tc = self.read_u8()?;
        match tc {
            TC_NULL => Ok(None),
            TC_REFERENCE => {
                let wire = self.read_u32()?;
                match self.resolve_handle(wire)? {
                    HandleEntry::Class(c) => Ok(Some(c.clone())),
                    _ => Err("Java 类描述引用目标类型不匹配".to_string()),
                }
            }
            TC_CLASSDESC => {
                let name = self.read_utf()?;
                let _serial_uid = self.read_i64()?;
                let handle_idx = self.alloc_handle(HandleEntry::Placeholder)?;
                let flags = self.read_u8()?;
                let field_count = self.read_u16()? as usize;
                let mut fields = Vec::with_capacity(field_count.min(256));
                for _ in 0..field_count {
                    let type_code = self.read_u8()?;
                    let field_name = self.read_utf()?;
                    if type_code == b'L' || type_code == b'[' {
                        let _class_name_str = self.read_string_or_ref(depth + 1)?;
                    }
                    fields.push(FieldDesc {
                        type_code,
                        name: field_name,
                    });
                }
                self.skip_block_annotations(depth + 1)?;
                let super_desc = self.read_class_desc(depth + 1)?.map(Box::new);
                let desc = ClassDesc {
                    name,
                    flags,
                    fields,
                    super_desc,
                };
                self.handles[handle_idx] = HandleEntry::Class(desc.clone());
                Ok(Some(desc))
            }
            TC_PROXYCLASSDESC => {
                let handle_idx = self.alloc_handle(HandleEntry::Placeholder)?;
                let iface_count = self.read_u32()? as usize;
                let mut ifaces = Vec::with_capacity(iface_count.min(32));
                for _ in 0..iface_count {
                    ifaces.push(self.read_utf()?);
                }
                self.skip_block_annotations(depth + 1)?;
                let super_desc = self.read_class_desc(depth + 1)?.map(Box::new);
                let desc = ClassDesc {
                    name: format!("Proxy<{}>", ifaces.join(",")),
                    flags: SC_SERIALIZABLE,
                    fields: Vec::new(),
                    super_desc,
                };
                self.handles[handle_idx] = HandleEntry::Class(desc.clone());
                Ok(Some(desc))
            }
            other => Err(format!("非法 Java 类描述标记: 0x{other:02x}")),
        }
    }

    fn read_string_or_ref(&mut self, depth: usize) -> Result<String, String> {
        let tc = self.read_u8()?;
        match tc {
            TC_STRING => {
                let s = self.read_utf()?;
                self.alloc_handle(HandleEntry::Value(JsonValue::String(s.clone())))?;
                Ok(s)
            }
            TC_LONGSTRING => {
                let s = self.read_long_utf()?;
                self.alloc_handle(HandleEntry::Value(JsonValue::String(s.clone())))?;
                Ok(s)
            }
            TC_REFERENCE => {
                let wire = self.read_u32()?;
                match self.resolve_handle(wire)? {
                    HandleEntry::Value(JsonValue::String(s)) => Ok(s.clone()),
                    _ => Ok(String::new()),
                }
            }
            TC_NULL => Ok(String::new()),
            other => {
                let _ = depth;
                Err(format!("期望字符串或引用标记，实际: 0x{other:02x}"))
            }
        }
    }

    fn skip_block_annotations(&mut self, depth: usize) -> Result<(), String> {
        loop {
            let next = self.peek_u8()?;
            if next == TC_ENDBLOCKDATA {
                self.pos += 1;
                return Ok(());
            }
            let _ = self.read_content(depth + 1)?;
        }
    }

    /// 连续收集当前对象自定义区中的所有 `TC_BLOCKDATA` / `TC_BLOCKDATALONG` 原始字节。
    fn read_contiguous_block_bytes(&mut self) -> Result<Vec<u8>, String> {
        let mut buf = Vec::new();
        loop {
            let next = self.peek_u8()?;
            match next {
                TC_BLOCKDATA => {
                    self.pos += 1;
                    let len = self.read_u8()? as usize;
                    buf.extend_from_slice(self.read_exact(len)?);
                }
                TC_BLOCKDATALONG => {
                    self.pos += 1;
                    let len = self.read_u32()? as usize;
                    if len > 4 * 1024 * 1024 {
                        return Err("Java 块数据大小超出安全上限".to_string());
                    }
                    buf.extend_from_slice(self.read_exact(len)?);
                }
                _ => break,
            }
        }
        Ok(buf)
    }

    fn read_enum(&mut self, depth: usize) -> Result<JsonValue, String> {
        let desc = self
            .read_class_desc(depth + 1)?
            .ok_or_else(|| "Java 枚举缺少类描述".to_string())?;
        let handle_idx = self.alloc_handle(HandleEntry::Placeholder)?;
        let constant_name = self.read_string_or_ref(depth + 1)?;
        let val = if depth <= 1 {
            serde_json::json!({
                "@type": desc.name,
                "value": constant_name,
            })
        } else {
            JsonValue::String(constant_name)
        };
        self.handles[handle_idx] = HandleEntry::Value(val.clone());
        Ok(val)
    }

    fn read_array(&mut self, depth: usize) -> Result<JsonValue, String> {
        let desc = self
            .read_class_desc(depth + 1)?
            .ok_or_else(|| "Java 数组缺少类描述".to_string())?;
        let handle_idx = self.alloc_handle(HandleEntry::Placeholder)?;
        let len_i32 = self.read_i32()?;
        if len_i32 < 0 {
            return Err("Java 数组长度为负".to_string());
        }
        let len = len_i32 as usize;
        let elem_code = desc.name.as_bytes().get(1).copied().unwrap_or(b'L');
        let val = match elem_code {
            b'B' => {
                let raw = self.read_exact(len)?;
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for &b in raw.iter().take(MAX_COLLECTION_ITEMS) {
                    arr.push(JsonValue::Number(JsonNumber::from(b as i8)));
                }
                JsonValue::Array(arr)
            }
            b'Z' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_u8()? != 0;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(JsonValue::Bool(v));
                    }
                }
                JsonValue::Array(arr)
            }
            b'C' => {
                let mut s = String::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let ch = self.read_u16()?;
                    if i < MAX_COLLECTION_ITEMS {
                        if let Some(c) = char::from_u32(ch as u32) {
                            s.push(c);
                        }
                    }
                }
                JsonValue::String(s)
            }
            b'S' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_i16()?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(JsonValue::Number(JsonNumber::from(v)));
                    }
                }
                JsonValue::Array(arr)
            }
            b'I' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_i32()?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(JsonValue::Number(JsonNumber::from(v)));
                    }
                }
                JsonValue::Array(arr)
            }
            b'J' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_i64()?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(JsonValue::Number(JsonNumber::from(v)));
                    }
                }
                JsonValue::Array(arr)
            }
            b'F' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_f32()?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(f64_to_json(v as f64));
                    }
                }
                JsonValue::Array(arr)
            }
            b'D' => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let v = self.read_f64()?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(f64_to_json(v));
                    }
                }
                JsonValue::Array(arr)
            }
            _ => {
                let mut arr = Vec::with_capacity(len.min(MAX_COLLECTION_ITEMS));
                for i in 0..len {
                    let item = self.read_content(depth + 1)?;
                    if i < MAX_COLLECTION_ITEMS {
                        arr.push(item);
                    }
                }
                JsonValue::Array(arr)
            }
        };
        self.handles[handle_idx] = HandleEntry::Value(val.clone());
        Ok(val)
    }

    fn read_object(&mut self, depth: usize) -> Result<JsonValue, String> {
        let desc = self
            .read_class_desc(depth + 1)?
            .ok_or_else(|| "Java 对象缺少类描述".to_string())?;
        let handle_idx = self.alloc_handle(HandleEntry::Placeholder)?;

        // 按从根父类到当前子类的顺序收集继承链
        let mut hierarchy = Vec::new();
        let mut cur = Some(&desc);
        while let Some(c) = cur {
            hierarchy.push(c.clone());
            cur = c.super_desc.as_deref();
        }
        hierarchy.reverse();

        let mut fields_map = JsonMap::new();
        let mut special_result: Option<JsonValue> = None;

        for cls in &hierarchy {
            if cls.flags & SC_EXTERNALIZABLE != 0 {
                if cls.flags & SC_BLOCK_DATA != 0 {
                    let block = self.read_contiguous_block_bytes()?;
                    if cls.name == "java.time.Ser" {
                        if let Some(ts) = decode_java_time_ser(&block) {
                            special_result = Some(JsonValue::String(ts));
                        }
                    }
                    self.skip_block_annotations(depth + 1)?;
                }
                continue;
            }

            // 读取当前类声明的全部字段
            let mut cls_fields = JsonMap::new();
            for field in &cls.fields {
                let v = self.read_field_value(field.type_code, depth + 1)?;
                cls_fields.insert(field.name.clone(), v);
            }

            if cls.flags & SC_WRITE_METHOD != 0 {
                match cls.name.as_str() {
                    "java.util.ArrayList" => {
                        let size = cls_fields
                            .get("size")
                            .and_then(JsonValue::as_i64)
                            .unwrap_or(0)
                            .max(0) as usize;
                        let _cap = self.read_contiguous_block_bytes()?;
                        let mut items = Vec::with_capacity(size.min(MAX_COLLECTION_ITEMS));
                        for i in 0..size {
                            let item = self.read_content(depth + 1)?;
                            if i < MAX_COLLECTION_ITEMS {
                                items.push(item);
                            }
                        }
                        self.skip_block_annotations(depth + 1)?;
                        special_result = Some(JsonValue::Array(items));
                    }
                    "java.util.LinkedList" => {
                        let block = self.read_contiguous_block_bytes()?;
                        let size = if block.len() >= 4 {
                            i32::from_be_bytes([block[0], block[1], block[2], block[3]]).max(0)
                                as usize
                        } else {
                            0
                        };
                        let mut items = Vec::with_capacity(size.min(MAX_COLLECTION_ITEMS));
                        for i in 0..size {
                            let item = self.read_content(depth + 1)?;
                            if i < MAX_COLLECTION_ITEMS {
                                items.push(item);
                            }
                        }
                        self.skip_block_annotations(depth + 1)?;
                        special_result = Some(JsonValue::Array(items));
                    }
                    "java.util.HashMap" | "java.util.LinkedHashMap" => {
                        let block = self.read_contiguous_block_bytes()?;
                        let size = if block.len() >= 8 {
                            i32::from_be_bytes([block[4], block[5], block[6], block[7]]).max(0)
                                as usize
                        } else {
                            0
                        };
                        let mut map = JsonMap::new();
                        for i in 0..size {
                            let k = self.read_content(depth + 1)?;
                            let v = self.read_content(depth + 1)?;
                            if i < MAX_COLLECTION_ITEMS {
                                map.insert(json_key_string(&k), v);
                            }
                        }
                        self.skip_block_annotations(depth + 1)?;
                        special_result = Some(JsonValue::Object(map));
                    }
                    "java.util.HashSet" | "java.util.LinkedHashSet" => {
                        let block = self.read_contiguous_block_bytes()?;
                        let size = if block.len() >= 12 {
                            i32::from_be_bytes([block[8], block[9], block[10], block[11]]).max(0)
                                as usize
                        } else {
                            0
                        };
                        let mut items = Vec::with_capacity(size.min(MAX_COLLECTION_ITEMS));
                        for i in 0..size {
                            let item = self.read_content(depth + 1)?;
                            if i < MAX_COLLECTION_ITEMS {
                                items.push(item);
                            }
                        }
                        self.skip_block_annotations(depth + 1)?;
                        special_result = Some(JsonValue::Array(items));
                    }
                    "java.util.Date" | "java.sql.Timestamp" | "java.sql.Date" => {
                        let block = self.read_contiguous_block_bytes()?;
                        if block.len() >= 8 {
                            let millis = i64::from_be_bytes([
                                block[0], block[1], block[2], block[3], block[4], block[5],
                                block[6], block[7],
                            ]);
                            if let Some(dt) = chrono::DateTime::from_timestamp_millis(millis) {
                                special_result = Some(JsonValue::String(dt.to_rfc3339()));
                            } else {
                                special_result = Some(JsonValue::Number(JsonNumber::from(millis)));
                            }
                        }
                        self.skip_block_annotations(depth + 1)?;
                    }
                    _ => {
                        self.skip_block_annotations(depth + 1)?;
                    }
                }
            }

            for (k, v) in cls_fields {
                fields_map.insert(k, v);
            }
        }

        let is_top_level = depth <= 1;
        let result = if let Some(special) = special_result {
            if is_top_level && matches!(desc.name.as_str(), "java.util.Date" | "java.time.Ser") {
                serde_json::json!({ "@type": desc.name, "value": special })
            } else {
                special
            }
        } else if let Some(formatted) = format_known_jdk_value(&desc.name, &fields_map) {
            if is_top_level {
                serde_json::json!({
                    "@type": desc.name,
                    "value": formatted,
                })
            } else {
                formatted
            }
        } else {
            let mut obj = JsonMap::with_capacity(fields_map.len() + 1);
            obj.insert("@type".to_string(), JsonValue::String(desc.name.clone()));
            for (k, v) in fields_map {
                obj.insert(k, v);
            }
            JsonValue::Object(obj)
        };

        self.handles[handle_idx] = HandleEntry::Value(result.clone());
        Ok(result)
    }

    fn read_field_value(&mut self, type_code: u8, depth: usize) -> Result<JsonValue, String> {
        match type_code {
            b'B' => Ok(JsonValue::Number(JsonNumber::from(self.read_i8()?))),
            b'C' => {
                let code = self.read_u16()?;
                let s = char::from_u32(code as u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| format!("\\u{code:04x}"));
                Ok(JsonValue::String(s))
            }
            b'D' => Ok(f64_to_json(self.read_f64()?)),
            b'F' => Ok(f64_to_json(self.read_f32()? as f64)),
            b'I' => Ok(JsonValue::Number(JsonNumber::from(self.read_i32()?))),
            b'J' => Ok(JsonValue::Number(JsonNumber::from(self.read_i64()?))),
            b'S' => Ok(JsonValue::Number(JsonNumber::from(self.read_i16()?))),
            b'Z' => Ok(JsonValue::Bool(self.read_u8()? != 0)),
            b'L' | b'[' => self.read_content(depth + 1),
            other => Err(format!("未知 Java 字段类型码: 0x{other:02x}")),
        }
    }
}

/// 识别并提炼常见 JDK 包装类与数值类型（如 `Integer`、`Long`、`BigDecimal`、`BigInteger`）。
fn format_known_jdk_value(
    class_name: &str,
    fields: &JsonMap<String, JsonValue>,
) -> Option<JsonValue> {
    match class_name {
        "java.lang.Integer"
        | "java.lang.Long"
        | "java.lang.Short"
        | "java.lang.Byte"
        | "java.lang.Double"
        | "java.lang.Float"
        | "java.lang.Boolean"
        | "java.lang.Character" => fields.get("value").cloned(),
        "java.math.BigInteger" => format_big_integer(fields).map(JsonValue::String),
        "java.math.BigDecimal" => {
            let scale = fields.get("scale").and_then(JsonValue::as_i64).unwrap_or(0);
            let unscaled_str = match fields.get("intVal") {
                Some(JsonValue::String(s)) => Some(s.clone()),
                Some(JsonValue::Object(map)) => format_big_integer(map),
                _ => None,
            }?;
            Some(JsonValue::String(apply_decimal_scale(&unscaled_str, scale)))
        }
        "java.util.Arrays$ArrayList" => fields.get("a").cloned(),
        "java.util.Collections$UnmodifiableRandomAccessList"
        | "java.util.Collections$UnmodifiableList"
        | "java.util.Collections$SynchronizedRandomAccessList"
        | "java.util.Collections$SynchronizedList" => fields.get("list").cloned(),
        "java.util.Collections$SingletonList" => fields
            .get("element")
            .cloned()
            .map(|v| JsonValue::Array(vec![v])),
        _ => None,
    }
}

/// 将 `java.math.BigInteger` 的 `signum` + `magnitude`（无符号大端字节数组）转为十进制字符串。
fn format_big_integer(fields: &JsonMap<String, JsonValue>) -> Option<String> {
    let signum = fields.get("signum")?.as_i64()?;
    if signum == 0 {
        return Some("0".to_string());
    }
    let mag_arr = fields.get("magnitude")?.as_array()?;
    let bytes: Vec<u8> = mag_arr
        .iter()
        .filter_map(|v| v.as_i64().map(|n| n as u8))
        .collect();
    if bytes.is_empty() {
        return Some("0".to_string());
    }
    // 任意长度无符号大端整数转十进制（反复乘 256 加当前字节）
    let mut digits: Vec<u8> = vec![0];
    for &b in &bytes {
        let mut carry = b as u32;
        for d in &mut digits {
            let v = (*d as u32) * 256 + carry;
            *d = (v % 10) as u8;
            carry = v / 10;
        }
        while carry > 0 {
            digits.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    let mut s = String::with_capacity(digits.len() + 1);
    if signum < 0 {
        s.push('-');
    }
    for &d in digits.iter().rev() {
        s.push((b'0' + d) as char);
    }
    Some(s)
}

/// 按 `BigDecimal.scale` 为无符号/有符号整数字符串插入小数点。
fn apply_decimal_scale(unscaled: &str, scale: i64) -> String {
    if scale == 0 {
        return unscaled.to_string();
    }
    let (neg, digits) = match unscaled.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, unscaled),
    };
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if scale > 0 {
        let sc = scale as usize;
        if digits.len() <= sc {
            out.push_str("0.");
            for _ in 0..(sc - digits.len()) {
                out.push('0');
            }
            out.push_str(digits);
        } else {
            let split = digits.len() - sc;
            out.push_str(&digits[..split]);
            out.push('.');
            out.push_str(&digits[split..]);
        }
    } else {
        out.push_str(digits);
        for _ in 0..((-scale).min(64) as usize) {
            out.push('0');
        }
    }
    out
}

/// 解析 OpenJDK `java.time.Ser` 紧凑二进制块（支持 `Instant`、`LocalDate`、`LocalTime`、`LocalDateTime`）。
fn decode_java_time_ser(block: &[u8]) -> Option<String> {
    let (&tag, rest) = block.split_first()?;
    match tag {
        // Instant: i64 seconds + i32 nanos
        2 if rest.len() >= 12 => {
            let secs = i64::from_be_bytes(rest[0..8].try_into().ok()?);
            let nanos = i32::from_be_bytes(rest[8..12].try_into().ok()?).max(0) as u32;
            chrono::DateTime::from_timestamp(secs, nanos).map(|dt| dt.to_rfc3339())
        }
        // LocalDate: i32 year + u8 month + u8 day
        3 => {
            let (date_str, _) = read_java_local_date(rest)?;
            Some(date_str)
        }
        // LocalTime
        4 => {
            let (time_str, _) = read_java_local_time(rest)?;
            Some(time_str)
        }
        // LocalDateTime: LocalDate + LocalTime
        5 => {
            let (date_str, after_date) = read_java_local_date(rest)?;
            let (time_str, _) = read_java_local_time(after_date)?;
            Some(format!("{date_str}T{time_str}"))
        }
        _ => None,
    }
}

fn read_java_local_date(bytes: &[u8]) -> Option<(String, &[u8])> {
    if bytes.len() < 6 {
        return None;
    }
    let year = i32::from_be_bytes(bytes[0..4].try_into().ok()?);
    let month = bytes[4];
    let day = bytes[5];
    Some((format!("{year:04}-{month:02}-{day:02}"), &bytes[6..]))
}

fn read_java_local_time(bytes: &[u8]) -> Option<(String, &[u8])> {
    if bytes.is_empty() {
        return None;
    }
    let mut pos = 0;
    let raw_hour = bytes[pos] as i8;
    pos += 1;
    let hour: u8;
    let mut minute: u8 = 0;
    let mut second: u8 = 0;
    let mut nano: u32 = 0;
    if raw_hour < 0 {
        hour = (!raw_hour) as u8;
    } else {
        hour = raw_hour as u8;
        if pos >= bytes.len() {
            return None;
        }
        let raw_min = bytes[pos] as i8;
        pos += 1;
        if raw_min < 0 {
            minute = (!raw_min) as u8;
        } else {
            minute = raw_min as u8;
            if pos >= bytes.len() {
                return None;
            }
            let raw_sec = bytes[pos] as i8;
            pos += 1;
            if raw_sec < 0 {
                second = (!raw_sec) as u8;
            } else {
                second = raw_sec as u8;
                if pos + 4 > bytes.len() {
                    return None;
                }
                nano = i32::from_be_bytes(bytes[pos..pos + 4].try_into().ok()?).max(0) as u32;
                pos += 4;
            }
        }
    }
    let formatted = if nano > 0 {
        format!("{hour:02}:{minute:02}:{second:02}.{nano:09}")
            .trim_end_matches('0')
            .to_string()
    } else {
        format!("{hour:02}:{minute:02}:{second:02}")
    };
    Some((formatted, &bytes[pos..]))
}

/// 解码 Java Modified UTF-8（兼容标准 UTF-8 与 `0xC0 0x80` 编码的 NUL 字符）。
fn decode_modified_utf8(raw: &[u8]) -> String {
    if !raw.windows(2).any(|w| w == [0xC0, 0x80]) {
        return String::from_utf8_lossy(raw).into_owned();
    }
    let mut normalized = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if i + 1 < raw.len() && raw[i] == 0xC0 && raw[i + 1] == 0x80 {
            normalized.push(0);
            i += 2;
        } else {
            normalized.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&normalized).into_owned()
}

fn f64_to_json(v: f64) -> JsonValue {
    JsonNumber::from_f64(v)
        .map(JsonValue::Number)
        .unwrap_or_else(|| JsonValue::String(v.to_string()))
}

fn json_key_string(v: &JsonValue) -> String {
    match v {
        JsonValue::String(s) => s.clone(),
        JsonValue::Number(n) => n.to_string(),
        JsonValue::Bool(b) => b.to_string(),
        JsonValue::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn encode_hex_inline(bytes: &[u8], limit: usize) -> String {
    let mut out = String::new();
    for (idx, b) in bytes.iter().take(limit).enumerate() {
        if idx > 0 {
            out.push(' ');
        }
        let _ = write!(out, "{b:02x}");
    }
    if bytes.len() > limit {
        out.push_str(" ...");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造标准 Java `Integer` 序列化字节流（与 Spring Boot `JdkSerializationRedisSerializer` 一致）。
    fn build_java_integer_bytes(val: i32) -> Vec<u8> {
        let mut b = vec![0xAC, 0xED, 0x00, 0x05];
        // TC_OBJECT + TC_CLASSDESC java.lang.Integer
        b.push(TC_OBJECT);
        b.push(TC_CLASSDESC);
        let cls = b"java.lang.Integer";
        b.extend_from_slice(&(cls.len() as u16).to_be_bytes());
        b.extend_from_slice(cls);
        b.extend_from_slice(&0x12E2_A0A4_F781_8738_u64.to_be_bytes());
        b.push(SC_SERIALIZABLE);
        b.extend_from_slice(&1u16.to_be_bytes()); // 1 field: int value
        b.push(b'I');
        let f = b"value";
        b.extend_from_slice(&(f.len() as u16).to_be_bytes());
        b.extend_from_slice(f);
        b.push(TC_ENDBLOCKDATA);
        // Superclass: java.lang.Number (0 fields)
        b.push(TC_CLASSDESC);
        let sup = b"java.lang.Number";
        b.extend_from_slice(&(sup.len() as u16).to_be_bytes());
        b.extend_from_slice(sup);
        b.extend_from_slice(&0x86AC_951D_0B94_E08B_u64.to_be_bytes());
        b.push(SC_SERIALIZABLE);
        b.extend_from_slice(&0u16.to_be_bytes());
        b.push(TC_ENDBLOCKDATA);
        b.push(TC_NULL); // no superclass for Number
                         // Value payload
        b.extend_from_slice(&val.to_be_bytes());
        b
    }

    #[test]
    fn test_decode_java_integer_and_string() {
        let bytes = build_java_integer_bytes(1);
        assert!(is_java_serialized(&bytes));
        let decoded = decode_java_serialized(&bytes).unwrap();
        assert_eq!(
            decoded,
            serde_json::json!({
                "@type": "java.lang.Integer",
                "value": 1
            })
        );

        let mut str_bytes = vec![0xAC, 0xED, 0x00, 0x05, TC_STRING];
        let txt = "营业中".as_bytes();
        str_bytes.extend_from_slice(&(txt.len() as u16).to_be_bytes());
        str_bytes.extend_from_slice(txt);
        assert_eq!(
            decode_java_serialized(&str_bytes).unwrap(),
            JsonValue::String("营业中".to_string())
        );
    }

    #[test]
    fn test_decode_java_arraylist_of_strings_and_hex_dump() {
        let mut b = vec![0xAC, 0xED, 0x00, 0x05, TC_OBJECT, TC_CLASSDESC];
        let cls = b"java.util.ArrayList";
        b.extend_from_slice(&(cls.len() as u16).to_be_bytes());
        b.extend_from_slice(cls);
        b.extend_from_slice(&0x7881_D21D_99C7_619D_u64.to_be_bytes());
        b.push(SC_SERIALIZABLE | SC_WRITE_METHOD);
        b.extend_from_slice(&1u16.to_be_bytes());
        b.push(b'I');
        let f = b"size";
        b.extend_from_slice(&(f.len() as u16).to_be_bytes());
        b.extend_from_slice(f);
        b.push(TC_ENDBLOCKDATA);
        b.push(TC_NULL);
        // field size = 2
        b.extend_from_slice(&2i32.to_be_bytes());
        // blockdata capacity = 2
        b.push(TC_BLOCKDATA);
        b.push(4);
        b.extend_from_slice(&2i32.to_be_bytes());
        // element 0: "dish_16"
        b.push(TC_STRING);
        b.extend_from_slice(&7u16.to_be_bytes());
        b.extend_from_slice(b"dish_16");
        // element 1: TC_REFERENCE back to "dish_16" (handle 0 = ClassDesc, 1 = ArrayList, 2 = "dish_16")
        b.push(TC_REFERENCE);
        b.extend_from_slice(&(BASE_WIRE_HANDLE + 2).to_be_bytes());
        b.push(TC_ENDBLOCKDATA);

        let decoded = decode_java_serialized(&b).unwrap();
        assert_eq!(decoded, serde_json::json!(["dish_16", "dish_16"]));

        let hex = format_hex_dump(&b[..16], 4096);
        assert!(hex.starts_with("00000000  ac ed 00 05 73 72"));
        assert!(hex.contains("|....sr..java.uti|"));
    }

    #[test]
    fn test_decode_big_decimal_and_local_date_time() {
        let mut bi = JsonMap::new();
        bi.insert("signum".to_string(), serde_json::json!(1));
        bi.insert("magnitude".to_string(), serde_json::json!([0x0E, 0xD8])); // 3800
        let mut bd = JsonMap::new();
        bd.insert("intVal".to_string(), JsonValue::Object(bi));
        bd.insert("scale".to_string(), serde_json::json!(2));
        assert_eq!(
            format_known_jdk_value("java.math.BigDecimal", &bd),
            Some(JsonValue::String("38.00".to_string()))
        );

        // LocalDateTime 2026-12-25T00:08:36
        let mut ser_block = vec![5u8];
        ser_block.extend_from_slice(&2026i32.to_be_bytes());
        ser_block.push(12);
        ser_block.push(25);
        ser_block.push(0); // hour
        ser_block.push(8); // minute
        ser_block.push((!(36i8)) as u8); // negative second => nano = 0
        assert_eq!(
            decode_java_time_ser(&ser_block).as_deref(),
            Some("2026-12-25T00:08:36")
        );
    }

    #[test]
    fn test_malformed_java_bytes_never_panic() {
        assert!(!is_java_serialized(b"hello"));
        assert!(decode_java_serialized(b"\xAC\xED\x00\x05\x73").is_err());
        assert!(decode_java_serialized(b"\xAC\xED\x00\x05\xFF").is_err());
    }
}
