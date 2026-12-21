//! OxiHelm 本地离线工具箱核心引擎（零 UI 依赖）。
//!
//! 包含：
//! - `ports`：本机监听端口扫描与进程安全终止（Windows 无黑框 `CREATE_NO_WINDOW`）；
//! - `totp`：RFC 4648 Base32、RFC 6238 TOTP 动态口令与 `otpauth://` URI 解析；
//! - `devtools`：JWT 离线解码、SHA-1/256/512 摘要、密码/UUID 生成与 TCP 连通探测；
//! - `wechat`：本机微信多开路径检测、文件选择与安全启停（Windows）；
//! - `network`：手动触发的出口 IP 纯净度估算、多地延迟诊断与网页 TTFB 测速。

pub mod devtools;
pub mod network;
pub mod ports;
pub mod totp;
pub mod wechat;

pub use devtools::{compute_hashes, decode_jwt, generate_passwords, generate_uuids, probe_tcp};
pub use network::{
    analyze_url_timing, detect_egress_info, diagnose_network, http_speed_test, normalize_host,
    risk_label_for_score,
};
pub use ports::{is_protected_pid, kill_process, list_listening_ports};
pub use totp::{
    compute_totp_ephemeral, decode_base32, generate_totp_at, generate_totp_now, parse_otpauth_uri,
};
pub use wechat::{
    close_all_wechat, detect_wechat_status, is_valid_wechat_exe_path, launch_wechat_instances,
    pick_wechat_exe_dialog,
};
