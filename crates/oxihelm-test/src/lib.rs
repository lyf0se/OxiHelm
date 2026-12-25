//! OxiHelm 测试实验室引擎（MITM 抓包、HTTP API 调试、cURL 双向引擎、高并发压测与自动化用例断言引擎）。

pub mod ca;
pub mod curl;
pub mod http_client;
pub mod load_test;
pub mod mitm;
pub mod sys_proxy;
pub mod test_cases;

pub use ca::LocalCaAuthority;
pub use curl::{export_curl, parse_curl};
pub use http_client::send_request;
pub use load_test::{run_load_test, validate_load_test_input};
pub use mitm::MitmProxyManager;
pub use test_cases::{generate_offline_test_cases, run_test_suite};

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{EnvironmentTag, HttpHeader, HttpRequestInput};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn test_curl_parse_and_export_roundtrip() {
        let raw = r#"curl -u admin:pass123 \
          --json '{"hello":"oxihelm"}' \
          -H 'X-Trace-Id: trace-001' \
          https://api.example.com/v1/echo"#;

        let parsed = parse_curl(raw).unwrap();
        assert_eq!(parsed.method, "POST");
        assert_eq!(parsed.url, "https://api.example.com/v1/echo");
        assert_eq!(parsed.body.as_deref(), Some("{\"hello\":\"oxihelm\"}"));
        assert!(parsed
            .headers
            .iter()
            .any(|h| h.key == "Authorization" && h.value.starts_with("Basic ")));
        assert!(parsed
            .headers
            .iter()
            .any(|h| h.key == "X-Trace-Id" && h.value == "trace-001"));

        let exported = export_curl(&parsed);
        assert!(exported.contains("curl -X POST"));
        assert!(exported.contains("https://api.example.com/v1/echo"));
        assert!(exported.contains("trace-001"));
    }

    #[tokio::test]
    async fn test_loopback_http_get_and_post() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let is_post = req_text.starts_with("POST ");
                let body = if is_post {
                    r#"{"method":"POST","ok":true}"#
                } else {
                    r#"{"method":"GET","ok":true}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let get_res = send_request(&HttpRequestInput {
            id: None,
            name: "GET 测试".to_string(),
            method: "GET".to_string(),
            url: format!("http://{addr}/ping"),
            headers: vec![],
            body: None,
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: false,
            confirm_phrase: None,
        })
        .await
        .unwrap();
        assert_eq!(get_res.status, 200);
        assert!(get_res.is_json);
        assert!(get_res.body.contains("GET"));

        let post_res = send_request(&HttpRequestInput {
            id: None,
            name: "POST 测试".to_string(),
            method: "POST".to_string(),
            url: format!("http://{addr}/echo"),
            headers: vec![HttpHeader {
                key: "Content-Type".to_string(),
                value: "application/json".to_string(),
                enabled: true,
            }],
            body: Some(r#"{"msg":"hi"}"#.to_string()),
            timeout_ms: Some(5000),
            follow_redirects: false,
            env: EnvironmentTag::Dev,
            confirmed: true,
            confirm_phrase: None,
        })
        .await
        .unwrap();
        assert_eq!(post_res.status, 200);
        assert!(post_res.body.contains("POST"));

        server.await.unwrap();
    }
}
