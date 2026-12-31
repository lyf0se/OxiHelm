//! AI 三级风险风控契约模型。

use crate::connection::EnvironmentTag;
use serde::{Deserialize, Serialize};

/// AI 执行操作的三级风险等级。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    /// L0：只读安全查询，不改变目标状态。
    L0ReadOnly,
    /// L1：常规数据写入或状态变更，强制弹出二次确认框。
    L1WriteChange,
    /// L2：高危破坏性操作或生产环境写操作，红线拦截并要求输入确认口令。
    L2Destructive,
}

/// 待评估操作的领域分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionDomain {
    /// 数据库 SQL 语句。
    Sql,
    /// 远程或本地 Shell 命令。
    Shell,
    /// Redis 命令。
    Redis,
    /// HTTP 接口请求。
    Http,
}

/// 风控评估输入请求。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskAssessInput {
    /// 操作领域。
    pub domain: ActionDomain,
    /// 待执行的完整语句或命令。
    pub command: String,
    /// 目标连接所处的环境标签。
    pub env: EnvironmentTag,
    /// 目标名称（如库名或主机名），用于生成高危解锁确认词。
    pub target_name: String,
    /// 可选 SQL 方言提示（如 `mysql` / `postgres` / `sqlite` / `sqlserver` / `clickhouse` / `oracle`）。
    /// 服务端执行链路会自动按连接驱动填充；前端预评估可显式透传。
    #[serde(default)]
    pub dialect: Option<String>,
}

impl RiskAssessInput {
    /// 构造不带方言提示的风控评估输入。
    pub fn new(
        domain: ActionDomain,
        command: impl Into<String>,
        env: EnvironmentTag,
        target_name: impl Into<String>,
    ) -> Self {
        Self {
            domain,
            command: command.into(),
            env,
            target_name: target_name.into(),
            dialect: None,
        }
    }

    /// 附带 SQL 方言提示（驱动类型名，如 `postgres` / `mysql`）。
    pub fn with_dialect(mut self, dialect: impl Into<String>) -> Self {
        self.dialect = Some(dialect.into());
        self
    }
}

/// 风控评估结果：前端据此渲染绿色只读、黄色二次确认或红色高危拦截弹窗。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskAssessment {
    /// 最终风险级别。
    pub level: RiskLevel,
    /// 简短中文结论（如“只读查询”“数据变更操作”“高危破坏性操作”）。
    pub summary: String,
    /// 命中的具体风险规则与原因明细。
    pub reasons: Vec<String>,
    /// 是否强制需要用户二次点击确认。
    pub requires_confirmation: bool,
    /// L2 高危场景下要求用户手动输入的确认口令（如目标名或 `CONFIRM`）。
    pub required_confirm_phrase: Option<String>,
    /// 规范化或识别出的操作动作列表（如 `["UPDATE"]` 或 `["rm"]`）。
    pub detected_actions: Vec<String>,
}
