//! 应用全局健康概览与模块能力清单模型。

use crate::connection::VaultStatus;
use serde::{Deserialize, Serialize};

/// 应用全局健康快照，展示在底部状态栏与设置页。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOverview {
    /// 应用名称。
    pub app_name: String,
    /// 当前版本号。
    pub version: String,
    /// 安全保险库状态。
    pub vault: VaultStatus,
    /// 已实现与规划中的引擎能力清单。
    pub modules: Vec<ModuleCapability>,
}

/// 模块状态摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCapability {
    /// 模块标识。
    pub id: String,
    /// 模块名称。
    pub name: String,
    /// 所属功能分组（如 安全底座 / 开发工作台 / 运维中枢 / 测试实验室 / 生态集成）。
    pub category: String,
    /// 是否已在当前版本可用。
    pub ready: bool,
    /// 简短能力描述。
    pub description: String,
}
