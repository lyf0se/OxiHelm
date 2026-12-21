//! 网页可用性监控与告警通知引擎（持久化于本地 `web-monitors.json`，支持飞书与自定义 Webhook）。
//!
//! 遵循零静默遥测原则：监控探测仅在用户主动点击「刷新」或「立即检测」时发起。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::Utc;
use oxihelm_types::{
    MonitorChannelKind, MonitorCheckRecord, MonitorNotifyChannel, OxiError, OxiResult,
    SaveMonitorChannelInput, SaveWebMonitorInput, WebMonitorSnapshot, WebMonitorTask,
};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

const MAX_HISTORY_RECORDS: usize = 20;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MonitorStore {
    tasks: Vec<WebMonitorTask>,
    channels: Vec<MonitorNotifyChannel>,
}

/// 网页监控管理器。
pub struct WebMonitorManager {
    file_path: PathBuf,
    store: Mutex<MonitorStore>,
}

impl WebMonitorManager {
    /// 初始化管理器并加载本地持久化配置。
    pub fn new(data_dir: PathBuf) -> Self {
        let file_path = data_dir.join("web-monitors.json");
        let store = load_store(&file_path);
        Self {
            file_path,
            store: Mutex::new(store),
        }
    }

    /// 返回当前任务汇总与通知通道快照。
    pub fn snapshot(&self) -> OxiResult<WebMonitorSnapshot> {
        let guard = self
            .store
            .lock()
            .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;
        Ok(build_snapshot(&guard))
    }

    /// 新增或更新监控任务。
    pub fn save_task(&self, input: SaveWebMonitorInput) -> OxiResult<WebMonitorSnapshot> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(OxiError::Validation("监控名称不能为空".to_string()));
        }
        let url = validate_http_url(&input.url)?;
        let interval_secs = input.interval_secs.clamp(10, 86_400);
        let timeout_secs = input.timeout_secs.clamp(2, 60);
        let fail_threshold = input.fail_threshold.clamp(1, 20);
        let keyword = input
            .keyword
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let mut guard = self
            .store
            .lock()
            .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;

        if let Some(id) = input.id.filter(|s| !s.trim().is_empty()) {
            if let Some(existing) = guard.tasks.iter_mut().find(|t| t.id == id) {
                existing.name = name.to_string();
                existing.url = url;
                existing.interval_secs = interval_secs;
                existing.timeout_secs = timeout_secs;
                existing.fail_threshold = fail_threshold;
                existing.keyword = keyword;
                existing.channel_ids = input.channel_ids;
                existing.enabled = input.enabled;
            } else {
                return Err(OxiError::NotFound("未找到要编辑的监控任务".to_string()));
            }
        } else {
            guard.tasks.push(WebMonitorTask {
                id: Uuid::new_v4().to_string(),
                name: name.to_string(),
                url,
                interval_secs,
                timeout_secs,
                fail_threshold,
                keyword,
                channel_ids: input.channel_ids,
                enabled: input.enabled,
                status: "unknown".to_string(),
                consecutive_failures: 0,
                last_status_code: None,
                last_latency_ms: None,
                last_checked_at: None,
                last_message: None,
                uptime_percent: 100.0,
                history: Vec::new(),
            });
        }

        save_store(&self.file_path, &guard)?;
        Ok(build_snapshot(&guard))
    }

    /// 删除指定监控任务。
    pub fn delete_task(&self, id: &str) -> OxiResult<WebMonitorSnapshot> {
        let mut guard = self
            .store
            .lock()
            .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;
        guard.tasks.retain(|t| t.id != id);
        save_store(&self.file_path, &guard)?;
        Ok(build_snapshot(&guard))
    }

    /// 新增或更新通知通道（飞书 / 自定义 Webhook）。
    pub fn save_channel(&self, input: SaveMonitorChannelInput) -> OxiResult<WebMonitorSnapshot> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(OxiError::Validation("通知通道名称不能为空".to_string()));
        }
        let webhook_url = validate_http_url(&input.webhook_url)?;

        let mut guard = self
            .store
            .lock()
            .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;

        if let Some(id) = input.id.filter(|s| !s.trim().is_empty()) {
            if let Some(ch) = guard.channels.iter_mut().find(|c| c.id == id) {
                ch.name = name.to_string();
                ch.kind = input.kind;
                ch.webhook_url = webhook_url;
                ch.enabled = input.enabled;
            } else {
                return Err(OxiError::NotFound("未找到要编辑的通知通道".to_string()));
            }
        } else {
            guard.channels.push(MonitorNotifyChannel {
                id: Uuid::new_v4().to_string(),
                name: name.to_string(),
                kind: input.kind,
                webhook_url,
                enabled: input.enabled,
            });
        }

        save_store(&self.file_path, &guard)?;
        Ok(build_snapshot(&guard))
    }

    /// 删除通知通道。
    pub fn delete_channel(&self, id: &str) -> OxiResult<WebMonitorSnapshot> {
        let mut guard = self
            .store
            .lock()
            .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;
        guard.channels.retain(|c| c.id != id);
        for task in &mut guard.tasks {
            task.channel_ids.retain(|cid| cid != id);
        }
        save_store(&self.file_path, &guard)?;
        Ok(build_snapshot(&guard))
    }

    /// 向指定通知通道发送一条测试告警消息。
    pub async fn test_channel(&self, id: &str) -> OxiResult<String> {
        let channel = {
            let guard = self
                .store
                .lock()
                .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;
            guard
                .channels
                .iter()
                .find(|c| c.id == id)
                .cloned()
                .ok_or_else(|| OxiError::NotFound("未找到指定通知通道".to_string()))?
        };
        send_notification(
            &channel,
            "OxiHelm 测试任务",
            "https://example.com",
            "test",
            "这是一条来自 OxiHelm 网页监控的连通性测试消息",
        )
        .await?;
        Ok(format!("测试消息已发送至「{}」", channel.name))
    }

    /// 立即执行单个或全部启用任务的可用性检查，并在达到告警阈值/恢复时推送通知。
    pub async fn check_now(&self, task_id: Option<&str>) -> OxiResult<WebMonitorSnapshot> {
        let targets: Vec<WebMonitorTask> = {
            let guard = self
                .store
                .lock()
                .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;
            guard
                .tasks
                .iter()
                .filter(|t| match task_id {
                    Some(id) => t.id == id,
                    None => t.enabled,
                })
                .cloned()
                .collect()
        };

        let mut results = Vec::new();
        for task in targets {
            let rec = probe_single_url(&task).await;
            results.push((task.id, rec));
        }

        let mut alerts_to_send: Vec<(MonitorNotifyChannel, String, String, String, String)> =
            Vec::new();

        let snapshot = {
            let mut guard = self
                .store
                .lock()
                .map_err(|_| OxiError::Storage("网页监控状态锁异常".to_string()))?;

            for (tid, rec) in results {
                let Some(idx) = guard.tasks.iter().position(|t| t.id == tid) else {
                    continue;
                };
                let (notify_status, task_name, task_url, channel_ids) = {
                    let task = &mut guard.tasks[idx];
                    let notify = apply_check_record(task, rec.clone());
                    (
                        notify,
                        task.name.clone(),
                        task.url.clone(),
                        task.channel_ids.clone(),
                    )
                };

                if let Some(alert_state) = notify_status {
                    for ch in guard
                        .channels
                        .iter()
                        .filter(|c| c.enabled && channel_ids.contains(&c.id))
                    {
                        alerts_to_send.push((
                            ch.clone(),
                            task_name.clone(),
                            task_url.clone(),
                            alert_state.to_string(),
                            rec.message.clone(),
                        ));
                    }
                }
            }

            save_store(&self.file_path, &guard)?;
            build_snapshot(&guard)
        };

        for (ch, name, url, status, msg) in alerts_to_send {
            let _ = send_notification(&ch, &name, &url, &status, &msg).await;
        }

        Ok(snapshot)
    }
}

/// 将单次检测结果写入任务状态机；返回 `Some("down")` 或 `Some("recovered")` 表示需推送通知。
pub fn apply_check_record(
    task: &mut WebMonitorTask,
    rec: MonitorCheckRecord,
) -> Option<&'static str> {
    let was_down = task.status == "down";
    let prev_failures = task.consecutive_failures;

    task.last_status_code = rec.status_code;
    task.last_latency_ms = Some(rec.latency_ms);
    task.last_checked_at = Some(rec.checked_at.clone());
    task.last_message = Some(rec.message.clone());

    task.history.push(rec.clone());
    if task.history.len() > MAX_HISTORY_RECORDS {
        let extra = task.history.len() - MAX_HISTORY_RECORDS;
        task.history.drain(0..extra);
    }

    let ok_count = task.history.iter().filter(|r| r.ok).count();
    task.uptime_percent = if task.history.is_empty() {
        100.0
    } else {
        ((ok_count as f32 / task.history.len() as f32) * 1000.0).round() / 10.0
    };

    if rec.ok {
        task.consecutive_failures = 0;
        task.status = "up".to_string();
        if was_down {
            return Some("recovered");
        }
        None
    } else {
        task.consecutive_failures = prev_failures.saturating_add(1);
        task.status = "down".to_string();
        if task.consecutive_failures == task.fail_threshold {
            return Some("down");
        }
        None
    }
}

async fn probe_single_url(task: &WebMonitorTask) -> MonitorCheckRecord {
    let checked_at = Utc::now().to_rfc3339();
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(task.timeout_secs.clamp(2, 60)))
        .user_agent("OxiHelm-WebMonitor/0.1")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return MonitorCheckRecord {
                checked_at,
                ok: false,
                status_code: None,
                latency_ms: 0,
                message: format!("初始化检测客户端失败：{e}"),
            }
        }
    };

    let start = Instant::now();
    match client.get(&task.url).send().await {
        Ok(resp) => {
            let status_code = resp.status().as_u16();
            let is_http_ok = (200..400).contains(&status_code);
            let mut ok = is_http_ok;
            let mut message = if is_http_ok {
                format!("HTTP {status_code} 正常")
            } else {
                format!("HTTP 异常状态码 {status_code}")
            };

            if is_http_ok {
                if let Some(kw) = task.keyword.as_deref().filter(|s| !s.is_empty()) {
                    match resp.text().await {
                        Ok(body) => {
                            if !body.contains(kw) {
                                ok = false;
                                message = format!("HTTP {status_code}，但未命中关键字「{kw}」");
                            } else {
                                message = format!("HTTP {status_code}，已匹配关键字「{kw}」");
                            }
                        }
                        Err(e) => {
                            ok = false;
                            message = format!("读取响应正文失败：{e}");
                        }
                    }
                }
            }

            let latency_ms = start.elapsed().as_millis() as u64;
            MonitorCheckRecord {
                checked_at,
                ok,
                status_code: Some(status_code),
                latency_ms,
                message,
            }
        }
        Err(e) => MonitorCheckRecord {
            checked_at,
            ok: false,
            status_code: None,
            latency_ms: start.elapsed().as_millis() as u64,
            message: format!("请求失败：{e}"),
        },
    }
}

async fn send_notification(
    channel: &MonitorNotifyChannel,
    monitor: &str,
    url: &str,
    status: &str,
    message: &str,
) -> OxiResult<()> {
    let time = Utc::now().to_rfc3339();
    let body = match channel.kind {
        MonitorChannelKind::Feishu => serde_json::json!({
            "msg_type": "text",
            "content": {
                "text": format!("[OxiHelm 网页监控] {monitor}\n状态：{status}\n地址：{url}\n详情：{message}\n时间：{time}")
            }
        }),
        MonitorChannelKind::Webhook => serde_json::json!({
            "monitor": monitor,
            "url": url,
            "status": status,
            "message": message,
            "time": time,
        }),
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化通知客户端失败：{e}")))?;

    let resp = client
        .post(&channel.webhook_url)
        .json(&body)
        .send()
        .await
        .map_err(|e| OxiError::Execution(format!("发送告警通知失败：{e}")))?;

    if !resp.status().is_success() {
        return Err(OxiError::Execution(format!(
            "通知接口返回异常状态码：{}",
            resp.status().as_u16()
        )));
    }
    Ok(())
}

fn validate_http_url(raw: &str) -> OxiResult<String> {
    let trimmed = raw.trim();
    let parsed =
        Url::parse(trimmed).map_err(|e| OxiError::Validation(format!("URL 格式无效：{e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(OxiError::Validation(
            "仅支持 http:// 或 https:// 地址".to_string(),
        ));
    }
    Ok(parsed.to_string())
}

fn build_snapshot(store: &MonitorStore) -> WebMonitorSnapshot {
    let up_count = store.tasks.iter().filter(|t| t.status == "up").count();
    let down_count = store.tasks.iter().filter(|t| t.status == "down").count();
    let total_count = store.tasks.len();
    WebMonitorSnapshot {
        up_count,
        down_count,
        total_count,
        tasks: store.tasks.clone(),
        channels: store.channels.clone(),
    }
}

fn load_store(path: &PathBuf) -> MonitorStore {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return MonitorStore::default();
    };
    serde_json::from_str::<MonitorStore>(&raw).unwrap_or_default()
}

fn save_store(path: &PathBuf, store: &MonitorStore) -> OxiResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| OxiError::Storage(format!("创建数据目录失败：{e}")))?;
    }
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| OxiError::Storage(format!("序列化监控配置失败：{e}")))?;
    std::fs::write(path, json).map_err(|e| OxiError::Storage(format!("写入监控配置失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_monitor_alert_state_machine_and_persistence() {
        let dir = std::env::temp_dir().join(format!("oxihelm_mon_{}", Uuid::new_v4()));
        let mgr = WebMonitorManager::new(dir.clone());
        let snap = mgr
            .save_task(SaveWebMonitorInput {
                id: None,
                name: "官网".to_string(),
                url: "https://example.com".to_string(),
                interval_secs: 60,
                timeout_secs: 10,
                fail_threshold: 2,
                keyword: None,
                channel_ids: Vec::new(),
                enabled: true,
            })
            .unwrap();
        assert_eq!(snap.total_count, 1);

        let mut task = snap.tasks[0].clone();
        let fail_rec = MonitorCheckRecord {
            checked_at: Utc::now().to_rfc3339(),
            ok: false,
            status_code: Some(502),
            latency_ms: 120,
            message: "502".to_string(),
        };
        assert_eq!(apply_check_record(&mut task, fail_rec.clone()), None);
        assert_eq!(apply_check_record(&mut task, fail_rec), Some("down"));
        let ok_rec = MonitorCheckRecord {
            checked_at: Utc::now().to_rfc3339(),
            ok: true,
            status_code: Some(200),
            latency_ms: 45,
            message: "OK".to_string(),
        };
        assert_eq!(apply_check_record(&mut task, ok_rec), Some("recovered"));
        assert_eq!(task.status, "up");
        assert_eq!(task.history.len(), 3);

        // 重新加载持久化文件确认存在
        let reloaded = WebMonitorManager::new(dir.clone()).snapshot().unwrap();
        assert_eq!(reloaded.total_count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
