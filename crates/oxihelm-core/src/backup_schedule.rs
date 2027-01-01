//! 定时备份调度模型（迭代 C P1-6）：`interval | hourly | daily | weekly` + 时刻/星期/时区校验与
//! 纯函数下次执行时间计算。
//!
//! 时区说明：支持 IANA 时区名（如 `Asia/Shanghai` / `Europe/Berlin` / `America/New_York`，经
//! 依赖树已有的纯 Rust `jiff` 捆绑 IANA 时区数据库解析并按夏令时规则换算），同时兼容 `UTC` 与
//! 固定偏移（`UTC+08:00`、`-05:30`、`UTC+0800` 等）。IANA 模式下夏令时前跳缺失的本地时刻向后
//! 顺延 1 小时，回拨重复的本地时刻取较早一次；结果始终严格晚于 `after_utc`。

use chrono::{DateTime, Datelike, Duration, NaiveDateTime, Timelike, Utc};
use oxihelm_types::{DbBackupJob, DbBackupScheduleKind, OxiError, OxiResult, SaveDbBackupJobInput};

/// 固定间隔模式允许的小时范围（与旧版 `interval_hours.clamp(1, 24 * 30)` 保持一致）。
pub(crate) fn backup_interval_bounds() -> (u64, u64) {
    (1, 24 * 30)
}

/// 校验后的调度规格。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScheduleSpec {
    pub(crate) kind: DbBackupScheduleKind,
    pub(crate) interval_hours: u64,
    pub(crate) hour: u32,
    pub(crate) minute: u32,
    /// 0=周日 .. 6=周六（仅 weekly 使用）。
    pub(crate) weekday: Option<u32>,
    /// 相对 UTC 的固定偏移分钟数（东为正，`UTC+08:00` = 480）；IANA 模式下为 0。
    pub(crate) offset_minutes: i32,
    /// 已校验的 IANA 时区名（如 `Asia/Shanghai`）；为 `None` 时按固定偏移计算。
    pub(crate) iana_tz: Option<String>,
}

/// 解析固定时区偏移；`None`/空串视为 UTC，拒绝 IANA 名称与越界偏移。
pub(crate) fn parse_timezone_offset(raw: Option<&str>) -> OxiResult<i32> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(0);
    };
    let upper = text.to_ascii_uppercase();
    if matches!(upper.as_str(), "UTC" | "GMT" | "Z") {
        return Ok(0);
    }
    let rest = upper
        .strip_prefix("UTC")
        .or_else(|| upper.strip_prefix("GMT"))
        .unwrap_or(&upper);
    let (sign, digits) = match rest.as_bytes().first() {
        Some(b'+') => (1i32, &rest[1..]),
        Some(b'-') => (-1i32, &rest[1..]),
        _ => {
            return Err(OxiError::Validation(format!(
                "时区 `{text}` 不受支持：仅支持 UTC 或固定偏移（如 UTC+08:00 / UTC-05:30）；暂不支持 IANA 时区名"
            )));
        }
    };
    let digits = digits.replace(':', "");
    if !digits.chars().all(|c| c.is_ascii_digit()) || digits.is_empty() || digits.len() > 4 {
        return Err(OxiError::Validation(format!(
            "时区偏移 `{text}` 格式非法：应为 UTC±HH:MM 或 UTC±HHMM"
        )));
    }
    let (hours, minutes) = if digits.len() <= 2 {
        (digits.parse::<i32>().unwrap_or(0), 0)
    } else {
        let split = digits.len() - 2;
        (
            digits[..split].parse::<i32>().unwrap_or(99),
            digits[split..].parse::<i32>().unwrap_or(99),
        )
    };
    if !(0..=59).contains(&minutes) || hours > 14 || (hours == 14 && minutes > 0) {
        return Err(OxiError::Validation(format!(
            "时区偏移 `{text}` 超出合法范围（-12:00 ~ +14:00）"
        )));
    }
    let total = sign * (hours * 60 + minutes);
    if total < -12 * 60 {
        return Err(OxiError::Validation(format!(
            "时区偏移 `{text}` 超出合法范围（-12:00 ~ +14:00）"
        )));
    }
    Ok(total)
}

/// 解析时区：先按固定偏移解析，失败再按 IANA 时区名解析（拒收未知/注入式名称）。
pub(crate) fn parse_timezone(raw: Option<&str>) -> OxiResult<(i32, Option<String>)> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((0, None));
    };
    if let Ok(offset) = parse_timezone_offset(Some(text)) {
        return Ok((offset, None));
    }
    if text.len() <= 64 && jiff::tz::TimeZone::get(text).is_ok() {
        return Ok((0, Some(text.to_string())));
    }
    Err(OxiError::Validation(format!(
        "时区 `{text}` 不受支持：仅支持 IANA 时区名（如 Asia/Shanghai / Europe/Berlin）或 UTC 固定偏移（如 UTC+08:00 / UTC-05:30）"
    )))
}

/// 解析 `HH:MM` 时刻（缺省值由调用方给定）。
pub(crate) fn parse_time_of_day(raw: Option<&str>, default: &str) -> OxiResult<(u32, u32)> {
    let text = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default);
    let mut parts = text.split(':');
    let (Some(h_str), Some(m_str), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(OxiError::Validation(format!(
            "time_of_day 格式必须为 HH:MM（00:00–23:59），当前为 `{text}`"
        )));
    };
    if h_str.is_empty() || h_str.len() > 2 || m_str.len() != 2 {
        return Err(OxiError::Validation(format!(
            "time_of_day 格式必须为 HH:MM（00:00–23:59），当前为 `{text}`"
        )));
    }
    let hour = h_str
        .parse::<u32>()
        .map_err(|_| OxiError::Validation(format!("time_of_day 小时非法：`{text}`")))?;
    let minute = m_str
        .parse::<u32>()
        .map_err(|_| OxiError::Validation(format!("time_of_day 分钟非法：`{text}`")))?;
    if hour > 23 || minute > 59 {
        return Err(OxiError::Validation(format!(
            "time_of_day 超出范围（00:00–23:59）：`{text}`"
        )));
    }
    Ok((hour, minute))
}

/// 解析并校验保存输入中的调度字段。
pub(crate) fn parse_schedule(input: &SaveDbBackupJobInput) -> OxiResult<ScheduleSpec> {
    let (min_hours, max_hours) = backup_interval_bounds();
    let interval_hours = input.interval_hours.clamp(min_hours, max_hours);
    let (hour, minute) = parse_time_of_day(input.time_of_day.as_deref(), "00:00")?;
    let (offset_minutes, iana_tz) = parse_timezone(input.timezone.as_deref())?;
    let weekday = match input.schedule_kind {
        DbBackupScheduleKind::Weekly => {
            let day = input.weekday.ok_or_else(|| {
                OxiError::Validation("每周调度必须指定 weekday（0=周日 .. 6=周六）".into())
            })?;
            if day > 6 {
                return Err(OxiError::Validation(format!(
                    "weekday 必须在 0..=6（0=周日 .. 6=周六），当前为 {day}"
                )));
            }
            Some(u32::from(day))
        }
        _ => {
            // 非每周调度时若仍传入越界 weekday 也拒绝，避免脏输入落库
            if let Some(day) = input.weekday {
                if day > 6 {
                    return Err(OxiError::Validation(format!(
                        "weekday 必须在 0..=6（0=周日 .. 6=周六），当前为 {day}"
                    )));
                }
            }
            input.weekday.map(u32::from)
        }
    };
    Ok(ScheduleSpec {
        kind: input.schedule_kind,
        interval_hours,
        hour: if input.schedule_kind == DbBackupScheduleKind::Hourly {
            0
        } else {
            hour
        },
        minute,
        weekday,
        offset_minutes,
        iana_tz,
    })
}

/// 从已保存任务解析调度规格（旧任务缺省字段自动等价于固定间隔模式）。
pub(crate) fn schedule_from_job(job: &DbBackupJob) -> OxiResult<ScheduleSpec> {
    let input = SaveDbBackupJobInput {
        id: Some(job.id.clone()),
        name: job.name.clone(),
        connection_id: job.connection_id.clone(),
        database: job.database.clone(),
        interval_hours: job.interval_hours,
        output_dir: job.output_dir.clone(),
        retention_count: job.retention_count,
        enabled: job.enabled,
        schedule_kind: job.schedule_kind,
        time_of_day: job.time_of_day.clone(),
        weekday: job.weekday,
        timezone: job.timezone.clone(),
    };
    parse_schedule(&input)
}

/// 在给定本地时间基准下计算下一个本地候选时刻（严格晚于 `local_now`，不含时区换算）。
fn next_local_candidate(spec: &ScheduleSpec, local_now: NaiveDateTime) -> NaiveDateTime {
    match spec.kind {
        DbBackupScheduleKind::Interval => unreachable!("固定间隔已在上面返回"),
        DbBackupScheduleKind::Hourly => {
            // 下一次「第 minute 分、第 0 秒」：当前小时内未到点则取当前小时，否则顺延 1 小时
            let base = local_now
                .with_second(0)
                .and_then(|t| t.with_nanosecond(0))
                .unwrap_or(local_now);
            let delta_minutes = i64::from(spec.minute) - i64::from(base.minute());
            let mut candidate = base + Duration::minutes(delta_minutes);
            if candidate <= local_now {
                candidate += Duration::hours(1);
            }
            candidate
        }
        DbBackupScheduleKind::Daily => {
            let mut candidate = local_now
                .date()
                .and_hms_opt(spec.hour, spec.minute, 0)
                .unwrap_or_else(|| local_now.date().and_hms_opt(0, 0, 0).unwrap());
            if candidate <= local_now {
                candidate += Duration::days(1);
            }
            candidate
        }
        DbBackupScheduleKind::Weekly => {
            let target = spec.weekday.unwrap_or(0) % 7;
            let current = local_now.weekday().num_days_from_sunday();
            let days_ahead = (target + 7 - current) % 7;
            let target_date = local_now.date() + Duration::days(i64::from(days_ahead));
            let mut candidate = target_date
                .and_hms_opt(spec.hour, spec.minute, 0)
                .unwrap_or_else(|| target_date.and_hms_opt(0, 0, 0).unwrap());
            if candidate <= local_now {
                candidate += Duration::weeks(1);
            }
            candidate
        }
    }
}

fn naive_to_jiff_local(dt: NaiveDateTime) -> jiff::civil::DateTime {
    jiff::civil::date(dt.year() as i16, dt.month() as i8, dt.day() as i8).at(
        dt.hour() as i8,
        dt.minute() as i8,
        dt.second() as i8,
        0,
    )
}

fn jiff_local_to_naive(dt: jiff::civil::DateTime) -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(dt.year() as i32, dt.month() as u32, dt.day() as u32)
        .and_then(|d| d.and_hms_opt(dt.hour() as u32, dt.minute() as u32, dt.second() as u32))
        .unwrap_or_default()
}

fn step_local_candidate(spec: &ScheduleSpec, candidate: NaiveDateTime) -> NaiveDateTime {
    match spec.kind {
        DbBackupScheduleKind::Hourly => candidate + Duration::hours(1),
        DbBackupScheduleKind::Weekly => candidate + Duration::weeks(1),
        _ => candidate + Duration::days(1),
    }
}

/// 纯函数计算下次执行时间：严格晚于 `after_utc`。
pub(crate) fn compute_next_run_at(spec: &ScheduleSpec, after_utc: DateTime<Utc>) -> DateTime<Utc> {
    if spec.kind == DbBackupScheduleKind::Interval {
        return after_utc + Duration::hours(spec.interval_hours as i64);
    }
    if let Some(tz_name) = spec.iana_tz.as_deref() {
        if let Ok(tz) = jiff::tz::TimeZone::get(tz_name) {
            let after_ts = jiff::Timestamp::from_second(after_utc.timestamp())
                .unwrap_or_else(|_| jiff::Timestamp::from_second(0).expect("零时间戳恒有效"));
            let local_now = jiff_local_to_naive(after_ts.to_zoned_datetime(tz.clone()).datetime());
            let mut candidate_local = next_local_candidate(spec, local_now);
            // `to_zoned_datetime` 对缺失时刻前移（compatible）、对重复时刻取较早一次；
            // 若仍不严格晚于 after_utc，则按调度周期顺延（上限 8 次）。
            for _ in 0..8 {
                if let Ok(zdt) = tz.to_zoned_datetime(naive_to_jiff_local(candidate_local)) {
                    let secs = zdt.timestamp().as_second();
                    if let Some(dt) = DateTime::<Utc>::from_timestamp(secs, 0) {
                        if dt > after_utc {
                            return dt;
                        }
                    }
                }
                candidate_local = step_local_candidate(spec, candidate_local);
            }
            return after_utc + Duration::hours(1);
        }
    }
    let offset = Duration::minutes(i64::from(spec.offset_minutes));
    let local_now: NaiveDateTime = after_utc.naive_utc() + offset;
    let candidate_local = next_local_candidate(spec, local_now);
    // 固定偏移不含 DST：本地时间减去偏移即得 UTC 瞬间
    DateTime::<Utc>::from_naive_utc_and_offset(candidate_local - offset, Utc)
}

/// 任务下次执行时间；对无法解析的历史脏数据回退为固定间隔，保证调度器不中断。
pub(crate) fn next_run_for_job(job: &DbBackupJob, after_utc: DateTime<Utc>) -> DateTime<Utc> {
    match schedule_from_job(job) {
        Ok(spec) => compute_next_run_at(&spec, after_utc),
        Err(_) => {
            let (min_hours, max_hours) = backup_interval_bounds();
            after_utc + Duration::hours(job.interval_hours.clamp(min_hours, max_hours) as i64)
        }
    }
}

/// 判断更新已有任务时调度配置是否发生变化（变化时需按新规则重算 `next_run_at`）。
pub(crate) fn schedule_changed(existing: &DbBackupJob, spec: &ScheduleSpec) -> bool {
    let Ok(old) = schedule_from_job(existing) else {
        return true;
    };
    old != *spec
}
