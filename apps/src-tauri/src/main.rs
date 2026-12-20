// 在 Windows 发布构建下隐藏多余控制台黑框
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    oxihelm_desktop_lib::run();
}
