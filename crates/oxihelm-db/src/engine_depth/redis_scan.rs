//! Redis `SCAN` 游标分页状态机：单轮批次超过页上限时按游标暂存溢出键，后续同游标请求逐页归还，不丢键。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex as StdMutex, OnceLock};

/// 单次 SCAN 返回的最大键数量。
pub(crate) const MAX_SCAN_LIMIT: usize = 200;
/// 单页扫描最多推进的 SCAN 轮数，防止超大库上空转阻塞；稀疏 MATCH 时允许跨多轮凑满一页。
const MAX_SCAN_ROUNDS: usize = 64;
/// 溢出专用合成游标：当服务端终页游标为 0 但本页装不下整批键时，用该保留值代表「仅归还暂存键、服务端已结束」。
/// Redis SCAN 游标理论上可能取到任意 u64，命中该保留值的概率可忽略（2^-64）。
pub(crate) const SCAN_OVERFLOW_CURSOR: u64 = u64::MAX;

/// 单轮 SCAN 返回键数超过页上限时，把超出的键暂存到「(连接/模式/服务端游标) → 待返回队列」，
/// 下次以同一游标请求时优先归还，避免直接截断整批导致键被永久跳过。
static SCAN_OVERFLOW: OnceLock<StdMutex<HashMap<String, VecDeque<String>>>> = OnceLock::new();

fn scan_overflow_map() -> &'static StdMutex<HashMap<String, VecDeque<String>>> {
    SCAN_OVERFLOW.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn overflow_key(base_key: &str, cursor: u64) -> String {
    format!("{base_key}|{cursor}")
}

fn drain_overflow(
    base_key: &str,
    cursor: u64,
    collected: &mut Vec<String>,
    seen: &mut HashSet<String>,
    cap: usize,
) -> bool {
    let key = overflow_key(base_key, cursor);
    let Ok(mut map) = scan_overflow_map().lock() else {
        return false;
    };
    let Some(queue) = map.get_mut(&key) else {
        return false;
    };
    while let Some(item) = queue.pop_front() {
        if seen.insert(item.clone()) {
            collected.push(item);
        }
        if collected.len() >= cap {
            break;
        }
    }
    let still_pending = !queue.is_empty();
    if !still_pending {
        map.remove(&key);
    }
    still_pending
}

fn stash_overflow(base_key: &str, cursor: u64, rest: VecDeque<String>) {
    if rest.is_empty() {
        return;
    }
    if let Ok(mut map) = scan_overflow_map().lock() {
        map.entry(overflow_key(base_key, cursor))
            .or_default()
            .extend(rest);
    }
}

/// 一页 SCAN 扫描的状态机（与网络 I/O 解耦，便于单测无丢键翻页语义）：
///
/// - 构造时先归还上一次因单轮批次超页上限而暂存的剩余键（游标不变）；
/// - `needs_round()` 为真时调用方执行一次 SCAN 并把 `(下一游标, 键批次)` 交给 `ingest_round`；
/// - 单轮批次超过页上限时，超出部分按「下一游标」暂存，后续同游标请求逐页归还，**不丢键**；
/// - 本页键数严格不超过 `limit`（且不超过 `MAX_SCAN_LIMIT` 硬上限）；
/// - 空页 + 非零游标是合法结果（稀疏 MATCH），由前端「加载更多」继续推进。
pub(crate) struct ScanPageBuilder {
    base_key: String,
    cap: usize,
    collected: Vec<String>,
    seen: HashSet<String>,
    cursor: u64,
    rounds: usize,
    stalled: bool,
}

impl ScanPageBuilder {
    pub(crate) fn new(base_key: &str, start_cursor: u64, limit: usize) -> Self {
        let cap = limit.clamp(1, MAX_SCAN_LIMIT);
        if start_cursor == 0 {
            // 新一轮扫描：清理上次未走完的暂存队列，避免长期占用内存
            if let Ok(mut map) = scan_overflow_map().lock() {
                let prefix = format!("{base_key}|");
                map.retain(|key, _| !key.starts_with(&prefix));
            }
        }
        let overflow_only = start_cursor == SCAN_OVERFLOW_CURSOR;
        let mut builder = Self {
            base_key: base_key.to_owned(),
            cap,
            collected: Vec::new(),
            seen: HashSet::new(),
            // 合成游标只用于归还暂存键，不对应服务端游标
            cursor: if overflow_only { 0 } else { start_cursor },
            rounds: 0,
            stalled: false,
        };
        let still_pending = drain_overflow(
            &builder.base_key,
            start_cursor,
            &mut builder.collected,
            &mut builder.seen,
            builder.cap,
        );
        if overflow_only {
            // 服务端扫描上一轮已结束（原终页游标为 0）：仅归还暂存键，不再发起 SCAN；
            // 暂存未排空时继续返回合成游标，排空后返回 0 表示真正结束。
            if still_pending {
                builder.cursor = SCAN_OVERFLOW_CURSOR;
            }
            builder.stalled = true;
        } else if still_pending {
            // 暂存队列仍有剩余：本页已满，下一页继续使用同一游标归还
            builder.stalled = true;
        }
        builder
    }

    pub(crate) fn query_cursor(&self) -> u64 {
        self.cursor
    }

    pub(crate) fn needs_round(&self) -> bool {
        !self.stalled && self.collected.len() < self.cap && self.rounds < MAX_SCAN_ROUNDS
    }

    pub(crate) fn ingest_round(&mut self, next_cursor: u64, batch: Vec<String>) {
        self.rounds += 1;
        self.cursor = next_cursor;
        let mut overflow: VecDeque<String> = VecDeque::new();
        for key in batch {
            if !self.seen.insert(key.clone()) {
                continue;
            }
            if self.collected.len() < self.cap {
                self.collected.push(key);
            } else {
                overflow.push_back(key);
            }
        }
        if !overflow.is_empty() {
            // 超出本页上限的键关联到「本轮返回的游标」；若服务端终页游标为 0（扫描已结束），
            // 改用合成游标继续归还暂存键，不能返回 0 让前端误以为扫描结束而丢失剩余键。
            let stash_cursor = if self.cursor == 0 {
                SCAN_OVERFLOW_CURSOR
            } else {
                self.cursor
            };
            stash_overflow(&self.base_key, stash_cursor, overflow);
            self.cursor = stash_cursor;
            self.stalled = true;
        } else if self.cursor == 0 {
            self.stalled = true;
        }
    }

    pub(crate) fn finish(self) -> (Vec<String>, u64) {
        (self.collected, self.cursor)
    }
}
