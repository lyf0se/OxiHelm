//! 驱动 TLS 策略单一真相：把 `DbSslMode` + 自定义 PEM 归一到统一的 [`SslPlan`]。
//!
//! 运行时 TLS 构建器仍分散在各驱动模块（`native-tls` / `rustls` / 驱动专属 API 无法强行合并），
//! 但「明文 /  Opportunistic / 强制 TLS」「是否校验服务端证书链」「是否挂载自定义 CA」
//! 「客户端证书/私钥必须成对」四类裁决全部收敛到本模块，避免各驱动各自解释 `DbSslMode` 产生分歧。

use oxihelm_types::{ConnectionSummary, DbSslMode, OxiResult};

use crate::tls_pem;

/// 归一化后的 TLS 决策（全部驱动共用，便于单测穷举全部模式 × 自定义 CA 组合）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SslPlan {
    /// 明文直连（忽略自定义 PEM）。
    Plaintext,
    /// 优先 TLS，服务端不支持或握手失败时按驱动降级策略处理。
    Opportunistic { use_custom_ca: bool },
    /// 强制 TLS；`verify_chain` 为 false 时允许自签。
    Required {
        verify_chain: bool,
        use_custom_ca: bool,
    },
}

impl SslPlan {
    /// 该计划是否启用 TLS（`Plaintext` 为 false）。
    pub(crate) fn is_tls(self) -> bool {
        !matches!(self, SslPlan::Plaintext)
    }

    /// 是否严格校验服务端证书链与主机名（false 表示允许自签证书）。
    pub(crate) fn verifies_server(self) -> bool {
        match self {
            SslPlan::Plaintext => false,
            SslPlan::Opportunistic { use_custom_ca } => use_custom_ca,
            SslPlan::Required { verify_chain, .. } => verify_chain,
        }
    }

    /// 是否应把连接级自定义 CA 挂载为根证书。
    pub(crate) fn uses_custom_ca(self) -> bool {
        match self {
            SslPlan::Plaintext => false,
            SslPlan::Opportunistic { use_custom_ca } | SslPlan::Required { use_custom_ca, .. } => {
                use_custom_ca
            }
        }
    }
}

/// 依据 `DbSslMode` 与是否配置自定义 CA 计算 TLS 策略。
pub(crate) fn effective_ssl_plan(mode: Option<DbSslMode>, has_custom_ca: bool) -> SslPlan {
    match mode.unwrap_or(DbSslMode::Preferred) {
        DbSslMode::Disabled => SslPlan::Plaintext,
        DbSslMode::Preferred => SslPlan::Opportunistic {
            use_custom_ca: has_custom_ca,
        },
        DbSslMode::Required => SslPlan::Required {
            verify_chain: has_custom_ca,
            use_custom_ca: has_custom_ca,
        },
        DbSslMode::VerifyCa => SslPlan::Required {
            verify_chain: true,
            use_custom_ca: has_custom_ca,
        },
    }
}

/// 连接级 TLS 材料：自定义 CA + 已通过成对校验的客户端证书/私钥。
pub(crate) struct TlsMaterial<'a> {
    pub(crate) ca: Option<&'a str>,
    pub(crate) identity: Option<(&'a str, &'a str)>,
}

impl<'a> TlsMaterial<'a> {
    /// 统一经 `tls_pem` 读取并校验（只填半对客户端证书/私钥立即报错）。
    pub(crate) fn load(conn: &'a ConnectionSummary) -> OxiResult<Self> {
        Ok(Self {
            ca: tls_pem::ca_pem(conn),
            identity: tls_pem::client_identity_pems(conn)?,
        })
    }

    /// 按 SSL 模式加载材料：`Disabled` 时忽略全部 PEM（不校验半对身份），与 Mongo / Oracle 语义一致。
    pub(crate) fn load_for_mode(conn: &'a ConnectionSummary, mode: DbSslMode) -> OxiResult<Self> {
        if mode == DbSslMode::Disabled {
            Ok(Self {
                ca: None,
                identity: None,
            })
        } else {
            Self::load(conn)
        }
    }

    /// 是否配置了任意自定义 PEM（CA 或客户端身份）。
    pub(crate) fn has_custom_pem(&self) -> bool {
        self.ca.is_some() || self.identity.is_some()
    }

    /// 按连接 SSL 模式与自定义 CA 情况计算统一策略。
    pub(crate) fn plan(&self, mode: Option<DbSslMode>) -> SslPlan {
        effective_ssl_plan(mode, self.ca.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use oxihelm_types::{ConnectionKind, EnvironmentTag};

    fn conn() -> ConnectionSummary {
        ConnectionSummary {
            id: "tls-policy".into(),
            name: "tls-policy".into(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 3306,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn plan_helpers_expose_verify_and_ca_semantics() {
        let cases = [
            (DbSslMode::Disabled, true, false, false, false),
            (DbSslMode::Preferred, false, true, false, false),
            (DbSslMode::Preferred, true, true, true, true),
            (DbSslMode::Required, false, true, false, false),
            (DbSslMode::Required, true, true, true, true),
            (DbSslMode::VerifyCa, false, true, true, false),
            (DbSslMode::VerifyCa, true, true, true, true),
        ];
        for (mode, has_ca, expect_tls, expect_verify, expect_use_ca) in cases {
            let plan = effective_ssl_plan(Some(mode), has_ca);
            assert_eq!(plan.is_tls(), expect_tls, "{mode:?} ca={has_ca}");
            assert_eq!(
                plan.verifies_server(),
                expect_verify,
                "{mode:?} ca={has_ca}"
            );
            assert_eq!(plan.uses_custom_ca(), expect_use_ca, "{mode:?} ca={has_ca}");
        }
    }

    #[test]
    fn material_loads_pem_and_validates_pairing() {
        let mut c = conn();
        c.ssl_ca_pem = Some("  CA  ".into());
        let material = TlsMaterial::load(&c).unwrap();
        assert_eq!(material.ca, Some("CA"));
        assert!(material.identity.is_none());
        assert!(material.has_custom_pem());
        assert!(material.plan(Some(DbSslMode::Preferred)).verifies_server());

        // 只填证书缺私钥：统一在材料加载阶段拒绝
        c.ssl_cert_pem = Some("CERT".into());
        let err = TlsMaterial::load(&c).err().expect("半对客户端身份必须报错");
        assert!(format!("{err}").contains("sslKeyPem"), "{err}");
        c.ssl_key_pem = Some(" KEY ".into());
        let material = TlsMaterial::load(&c).unwrap();
        assert_eq!(material.identity, Some(("CERT", "KEY")));
        // 仅 mTLS 无自定义 CA：沿用原有 CA 判定语义（不因 mTLS 放宽或收紧服务端校验）
        assert!(!TlsMaterial::load(&conn()).unwrap().has_custom_pem());

        // Disabled 模式忽略全部自定义 PEM（半对客户端身份也不报错），与 Mongo / Oracle 语义一致
        let mut half = conn();
        half.ssl_cert_pem = Some("CERT".into());
        let disabled = TlsMaterial::load_for_mode(&half, DbSslMode::Disabled).unwrap();
        assert!(!disabled.has_custom_pem());
        assert!(disabled.plan(Some(DbSslMode::Disabled)) == SslPlan::Plaintext);
        // 启用 TLS 的模式仍严格校验成对身份
        assert!(TlsMaterial::load_for_mode(&half, DbSslMode::Required).is_err());
    }
}
