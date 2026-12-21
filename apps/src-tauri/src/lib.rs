//! OxiHelm Tauri 2 桌面端薄壳。
//!
//! 本模块只负责窗口启动、事件推流与 IPC 命令转发，所有业务逻辑、加密保险库与风控规则
//! 均下沉在 `oxihelm-core` 中，确保桌面端、CLI 与 MCP 共享完全一致的内核。

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    AiChatInput, AiChatReply, AiConfigView, AppOverview, AuditLogEntry, CapturedHttpDetail,
    CapturedHttpSummary, ConnectionSummary, DbQueryInput, DbQueryResult, DbSchemaTree,
    DbTestResult, DockerContainerActionInput, DockerContainerLogsInput, DockerContainerLogsResult,
    DockerContainerSummary, DockerImageSummary, DockerOverview, DockerRemoveImageInput,
    GenerateTestCasesInput, GenerateTestCasesResult, HashDigestResult, HostMetricsSnapshot,
    HttpRequestInput, HttpResponseResult, JwtDecodeResult, KillProcessInput, KillProcessResult,
    LoadTestInput, LoadTestResult, LocalRuntimeInfo, ManagedServiceConfig, ManagedServiceStatus,
    McpClientConfigInfo, MitmCaInfo, MitmListFilter, MitmProxyStatus, MitmStartInput,
    ParsedOtpAuthUri, PasswordGenOptions, PortProcessInfo, RedisCommandInput, RedisCommandResult,
    RedisKeyDetail, RedisKeyEntry, RedisScanInput, RegisterServiceConnectionInput, RiskAssessInput,
    RiskAssessment, RunTestSuiteInput, RuntimeDeleteServiceInput, RuntimeServiceActionInput,
    RuntimeServiceLogsResult, SaveAiConfigInput, SaveConnectionInput, SaveHttpRequestInput,
    SaveManagedServiceInput, SaveTotpInput, SavedHttpRequest, ServiceTemplateItem, SftpDeleteInput,
    SftpListResult, SftpWriteTextInput, SshExecInput, SshExecResult, SshTerminalOpened,
    SshTestResult, TcpProbeResult, TestSuiteRunResult, TotpAccountView, TotpCodeSnapshot,
    VaultChangePasswordInput, VaultExportResult, VaultImportInput, VaultImportResult, VaultStatus,
};
use tauri::{AppHandle, Emitter, State};

/// 共享应用状态包装。
pub struct AppState {
    pub core: OxiHelmCore,
}

#[tauri::command]
fn get_app_overview(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.core.overview().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_window_theme(window: tauri::Window, mode: String) -> Result<(), String> {
    // 根据前端主题明暗模式同步原生窗口标题栏配色
    let theme = match mode.trim().to_lowercase().as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    window.set_theme(theme).map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_initialize(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_initialize(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_unlock(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_unlock(&master_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_lock(state: State<'_, AppState>) -> Result<VaultStatus, String> {
    state.core.vault_lock().map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_export_bundle(
    state: State<'_, AppState>,
    backup_password: String,
) -> Result<VaultExportResult, String> {
    state
        .core
        .vault_export_bundle(&backup_password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_import_bundle(
    state: State<'_, AppState>,
    input: VaultImportInput,
) -> Result<VaultImportResult, String> {
    state
        .core
        .vault_import_bundle(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mcp_client_config(state: State<'_, AppState>) -> Result<McpClientConfigInfo, String> {
    state.core.mcp_client_config().map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_change_password(
    state: State<'_, AppState>,
    input: VaultChangePasswordInput,
) -> Result<VaultStatus, String> {
    state
        .core
        .vault_change_password(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn audit_list_logs(state: State<'_, AppState>, limit: usize) -> Result<Vec<AuditLogEntry>, String> {
    state.core.audit_list_logs(limit).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_connections(state: State<'_, AppState>) -> Result<Vec<ConnectionSummary>, String> {
    state.core.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_connection(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<ConnectionSummary, String> {
    state.core.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_connection(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    state
        .core
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn assess_command_risk(state: State<'_, AppState>, input: RiskAssessInput) -> RiskAssessment {
    state.core.assess_risk(input)
}

#[tauri::command]
async fn db_test_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbTestResult, String> {
    state
        .core
        .db_test_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_schema_tree(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<DbSchemaTree, String> {
    state
        .core
        .db_schema_tree(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn db_execute_query(
    state: State<'_, AppState>,
    input: DbQueryInput,
) -> Result<DbQueryResult, String> {
    state
        .core
        .db_execute_query(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_scan_keys(
    state: State<'_, AppState>,
    input: RedisScanInput,
) -> Result<Vec<RedisKeyEntry>, String> {
    state
        .core
        .redis_scan_keys(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_key_detail(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
) -> Result<RedisKeyDetail, String> {
    state
        .core
        .redis_key_detail(&connection_id, &key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn redis_execute_command(
    state: State<'_, AppState>,
    input: RedisCommandInput,
) -> Result<RedisCommandResult, String> {
    state
        .core
        .redis_execute_command(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn http_send_request(
    state: State<'_, AppState>,
    input: HttpRequestInput,
) -> Result<HttpResponseResult, String> {
    state
        .core
        .http_send_request(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn http_parse_curl(state: State<'_, AppState>, raw: String) -> Result<HttpRequestInput, String> {
    state.core.http_parse_curl(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
fn http_export_curl(state: State<'_, AppState>, input: HttpRequestInput) -> String {
    state.core.http_export_curl(&input)
}

#[tauri::command]
fn list_http_requests(state: State<'_, AppState>) -> Result<Vec<SavedHttpRequest>, String> {
    state.core.list_http_requests().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_http_request(
    state: State<'_, AppState>,
    input: SaveHttpRequestInput,
) -> Result<SavedHttpRequest, String> {
    state
        .core
        .save_http_request(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_http_request(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .delete_http_request(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_run_load_test(
    state: State<'_, AppState>,
    input: LoadTestInput,
) -> Result<LoadTestResult, String> {
    state
        .core
        .test_run_load_test(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn test_stop_load_test(state: State<'_, AppState>) -> Result<bool, String> {
    state.core.test_stop_load_test().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地 MITM HTTPS 抓包与一键回放 IPC 命令（Phase 2.4）
// ---------------------------------------------------------------------------

#[tauri::command]
fn mitm_status(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_status().map_err(|e| e.to_string())
}

#[tauri::command]
async fn mitm_start(
    state: State<'_, AppState>,
    input: MitmStartInput,
) -> Result<MitmProxyStatus, String> {
    state
        .core
        .mitm_start(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_stop(state: State<'_, AppState>) -> Result<MitmProxyStatus, String> {
    state.core.mitm_stop().map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_regenerate_ca(state: State<'_, AppState>) -> Result<MitmCaInfo, String> {
    state.core.mitm_regenerate_ca().map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_list_entries(
    state: State<'_, AppState>,
    filter: Option<MitmListFilter>,
) -> Vec<CapturedHttpSummary> {
    state.core.mitm_list_entries(filter)
}

#[tauri::command]
fn mitm_get_entry_detail(
    state: State<'_, AppState>,
    id: String,
) -> Result<CapturedHttpDetail, String> {
    state
        .core
        .mitm_get_entry_detail(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn mitm_clear_entries(state: State<'_, AppState>) -> usize {
    state.core.mitm_clear_entries()
}

// ---------------------------------------------------------------------------
// AI / 离线自动化测试用例生成与断言执行 IPC 命令（Phase 2.5）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn test_generate_cases(
    state: State<'_, AppState>,
    input: GenerateTestCasesInput,
) -> Result<GenerateTestCasesResult, String> {
    state
        .core
        .test_generate_cases(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_run_suite(
    state: State<'_, AppState>,
    input: RunTestSuiteInput,
) -> Result<TestSuiteRunResult, String> {
    state
        .core
        .test_run_suite(input)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地软件服务管理与本机环境巡检 IPC 命令（Phase 3.1）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn runtime_detect_environments(
    state: State<'_, AppState>,
) -> Result<Vec<LocalRuntimeInfo>, String> {
    Ok(state.core.runtime_detect_environments().await)
}

#[tauri::command]
fn runtime_service_templates(state: State<'_, AppState>) -> Vec<ServiceTemplateItem> {
    state.core.runtime_service_templates()
}

#[tauri::command]
async fn runtime_list_services(
    state: State<'_, AppState>,
) -> Result<Vec<ManagedServiceStatus>, String> {
    state
        .core
        .runtime_list_services()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_save_service(
    state: State<'_, AppState>,
    input: SaveManagedServiceInput,
) -> Result<ManagedServiceConfig, String> {
    state
        .core
        .runtime_save_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn runtime_service_action(
    state: State<'_, AppState>,
    input: RuntimeServiceActionInput,
) -> Result<String, String> {
    state
        .core
        .runtime_service_action(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_delete_service(
    state: State<'_, AppState>,
    input: RuntimeDeleteServiceInput,
) -> Result<String, String> {
    state
        .core
        .runtime_delete_service(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn runtime_service_logs(
    state: State<'_, AppState>,
    service_id: String,
    tail: usize,
) -> RuntimeServiceLogsResult {
    state.core.runtime_service_logs(&service_id, tail)
}

#[tauri::command]
fn runtime_register_connection(
    state: State<'_, AppState>,
    input: RegisterServiceConnectionInput,
) -> Result<ConnectionSummary, String> {
    state
        .core
        .runtime_register_connection(input)
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// SSH 终端、SFTP 文件管理与主机监控 IPC 命令（Phase 1.2）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn ssh_test_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<SshTestResult, String> {
    state
        .core
        .ssh_test_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ssh_open_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    cols: u32,
    rows: u32,
) -> Result<SshTerminalOpened, String> {
    // 提前创建共享会话事件名称槽，避免闭环回调与返回 session_id 的竞态
    let sid_slot: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());

    let app_out = app.clone();
    let sid_out = sid_slot.clone();
    let on_output = Arc::new(move |chunk: Vec<u8>| {
        if let Some(sid) = sid_out.get() {
            let _ = app_out.emit(&format!("ssh-output://{sid}"), B64.encode(&chunk));
        }
    });

    let app_close = app.clone();
    let sid_close = sid_slot.clone();
    let on_closed = Arc::new(move |reason: String| {
        if let Some(sid) = sid_close.get() {
            let _ = app_close.emit(&format!("ssh-closed://{sid}"), reason);
        }
    });

    let opened = state
        .core
        .ssh_open_terminal(&connection_id, cols, rows, on_output, on_closed)
        .await
        .map_err(|e| e.to_string())?;
    let _ = sid_slot.set(opened.session_id.clone());
    Ok(opened)
}

#[tauri::command]
async fn ssh_write_terminal(
    state: State<'_, AppState>,
    session_id: String,
    data_b64: String,
) -> Result<(), String> {
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| format!("终端输入 Base64 解码失败: {e}"))?;
    state
        .core
        .ssh_write_terminal(&session_id, bytes)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ssh_resize_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    state
        .core
        .ssh_resize_terminal(&session_id, cols, rows)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ssh_close_terminal(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    state
        .core
        .ssh_close_terminal(&session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ssh_exec_command(
    state: State<'_, AppState>,
    input: SshExecInput,
) -> Result<SshExecResult, String> {
    state
        .core
        .ssh_exec_command(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ssh_host_metrics(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<HostMetricsSnapshot, String> {
    state
        .core
        .ssh_host_metrics(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_list_dir(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<SftpListResult, String> {
    state
        .core
        .sftp_list_dir(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_read_text_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<String, String> {
    state
        .core
        .sftp_read_text_file(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_write_text_file(
    state: State<'_, AppState>,
    input: SftpWriteTextInput,
) -> Result<(), String> {
    state
        .core
        .sftp_write_text_file(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_upload_file(
    state: State<'_, AppState>,
    connection_id: String,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_upload_file(&connection_id, &local_path, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_download_file(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
    local_path: String,
) -> Result<u64, String> {
    state
        .core
        .sftp_download_file(&connection_id, &remote_path, &local_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_mkdir(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .core
        .sftp_mkdir(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sftp_delete(state: State<'_, AppState>, input: SftpDeleteInput) -> Result<(), String> {
    state
        .core
        .sftp_delete(input)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// BYOK AI 助手配置与对话 IPC 命令（Phase 1.2）
// ---------------------------------------------------------------------------

#[tauri::command]
fn ai_get_config(state: State<'_, AppState>) -> Result<AiConfigView, String> {
    state.core.ai_get_config().map_err(|e| e.to_string())
}

#[tauri::command]
fn ai_save_config(
    state: State<'_, AppState>,
    input: SaveAiConfigInput,
) -> Result<AiConfigView, String> {
    state.core.ai_save_config(input).map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_test_config(state: State<'_, AppState>) -> Result<String, String> {
    state.core.ai_test_config().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_chat(state: State<'_, AppState>, input: AiChatInput) -> Result<AiChatReply, String> {
    state.core.ai_chat(input).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地离线工具箱 IPC 命令（Phase 2.1）
// ---------------------------------------------------------------------------

#[tauri::command]
fn toolbox_list_ports(
    state: State<'_, AppState>,
    filter_port: Option<u16>,
    query: Option<String>,
) -> Result<Vec<PortProcessInfo>, String> {
    state
        .core
        .toolbox_list_ports(filter_port, query.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_kill_process(
    state: State<'_, AppState>,
    input: KillProcessInput,
) -> Result<KillProcessResult, String> {
    state
        .core
        .toolbox_kill_process(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_list_totp_codes(state: State<'_, AppState>) -> Result<Vec<TotpCodeSnapshot>, String> {
    state
        .core
        .toolbox_list_totp_codes()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_save_totp(
    state: State<'_, AppState>,
    input: SaveTotpInput,
) -> Result<TotpAccountView, String> {
    state
        .core
        .toolbox_save_totp(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_delete_totp(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .core
        .toolbox_delete_totp(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_parse_otpauth_uri(
    state: State<'_, AppState>,
    uri: String,
) -> Result<ParsedOtpAuthUri, String> {
    state
        .core
        .toolbox_parse_otpauth_uri(&uri)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_decode_jwt(
    state: State<'_, AppState>,
    token: String,
) -> Result<JwtDecodeResult, String> {
    state
        .core
        .toolbox_decode_jwt(&token)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_compute_hashes(state: State<'_, AppState>, text: String) -> HashDigestResult {
    state.core.toolbox_compute_hashes(&text)
}

#[tauri::command]
fn toolbox_generate_passwords(
    state: State<'_, AppState>,
    opts: PasswordGenOptions,
) -> Result<Vec<String>, String> {
    state
        .core
        .toolbox_generate_passwords(opts)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toolbox_generate_uuids(state: State<'_, AppState>, count: usize) -> Vec<String> {
    state.core.toolbox_generate_uuids(count)
}

#[tauri::command]
async fn toolbox_probe_tcp(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    timeout_ms: u64,
) -> Result<TcpProbeResult, String> {
    state
        .core
        .toolbox_probe_tcp(&host, port, timeout_ms)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 本地 Docker 容器与镜像运维 IPC 命令（Phase 2.2）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn docker_overview(state: State<'_, AppState>) -> Result<DockerOverview, String> {
    state
        .core
        .docker_overview()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_list_containers(
    state: State<'_, AppState>,
    include_all: bool,
    query: Option<String>,
) -> Result<Vec<DockerContainerSummary>, String> {
    state
        .core
        .docker_list_containers(include_all, query.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_container_logs(
    state: State<'_, AppState>,
    input: DockerContainerLogsInput,
) -> Result<DockerContainerLogsResult, String> {
    state
        .core
        .docker_container_logs(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_container_action(
    state: State<'_, AppState>,
    input: DockerContainerActionInput,
) -> Result<String, String> {
    state
        .core
        .docker_container_action(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_list_images(
    state: State<'_, AppState>,
    query: Option<String>,
) -> Result<Vec<DockerImageSummary>, String> {
    state
        .core
        .docker_list_images(query.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn docker_remove_image(
    state: State<'_, AppState>,
    input: DockerRemoveImageInput,
) -> Result<String, String> {
    state
        .core
        .docker_remove_image(input)
        .await
        .map_err(|e| e.to_string())
}

/// 启动 Tauri 2 桌面应用运行时。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let core = OxiHelmCore::open_default().expect("初始化 OxiHelm 本地内核失败");

    tauri::Builder::default()
        .manage(AppState { core })
        .invoke_handler(tauri::generate_handler![
            get_app_overview,
            set_window_theme,
            vault_initialize,
            vault_unlock,
            vault_lock,
            vault_export_bundle,
            vault_import_bundle,
            vault_change_password,
            audit_list_logs,
            mcp_client_config,
            list_connections,
            save_connection,
            delete_connection,
            assess_command_risk,
            db_test_connection,
            db_schema_tree,
            db_execute_query,
            redis_scan_keys,
            redis_key_detail,
            redis_execute_command,
            http_send_request,
            http_parse_curl,
            http_export_curl,
            list_http_requests,
            save_http_request,
            delete_http_request,
            test_run_load_test,
            test_stop_load_test,
            mitm_status,
            mitm_start,
            mitm_stop,
            mitm_regenerate_ca,
            mitm_list_entries,
            mitm_get_entry_detail,
            mitm_clear_entries,
            test_generate_cases,
            test_run_suite,
            ssh_test_connection,
            ssh_open_terminal,
            ssh_write_terminal,
            ssh_resize_terminal,
            ssh_close_terminal,
            ssh_exec_command,
            ssh_host_metrics,
            sftp_list_dir,
            sftp_read_text_file,
            sftp_write_text_file,
            sftp_upload_file,
            sftp_download_file,
            sftp_mkdir,
            sftp_delete,
            ai_get_config,
            ai_save_config,
            ai_test_config,
            ai_chat,
            toolbox_list_ports,
            toolbox_kill_process,
            toolbox_list_totp_codes,
            toolbox_save_totp,
            toolbox_delete_totp,
            toolbox_parse_otpauth_uri,
            toolbox_decode_jwt,
            toolbox_compute_hashes,
            toolbox_generate_passwords,
            toolbox_generate_uuids,
            toolbox_probe_tcp,
            docker_overview,
            docker_list_containers,
            docker_container_logs,
            docker_container_action,
            docker_list_images,
            docker_remove_image,
            runtime_detect_environments,
            runtime_service_templates,
            runtime_list_services,
            runtime_save_service,
            runtime_service_action,
            runtime_delete_service,
            runtime_service_logs,
            runtime_register_connection,
        ])
        .run(tauri::generate_context!())
        .expect("启动 OxiHelm 桌面客户端失败");
}
