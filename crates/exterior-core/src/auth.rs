use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{watch, RwLock};
use url::Url;

use crate::dpop::{DeviceKey, DpopError};
use crate::ensure_crypto_provider;
use crate::protocol::{
    ProtectedResourceMetadata, ValidateProtocol, DEVICE_SCOPE, PROTECTED_RESOURCE_PATH,
    REFRESH_WINDOW_SECS,
};
use crate::storage::{ExteriorPaths, SignIn};

const DISCOVERY_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("invalid relay address: {0}")]
    InvalidRelayUrl(String),
    #[error("The relay did not answer at {0}.")]
    Unreachable(String),
    #[error("Sign in again.")]
    RefreshTokenRejected,
    #[error("Sign-in cancelled.")]
    Cancelled,
    #[error("The device was not approved.")]
    AccessDenied,
    #[error("The sign-in code expired.")]
    ExpiredToken,
    #[error("{0}")]
    OAuth(String),
    #[error("{0}")]
    LoginRequired(String),
    #[error("dpop error: {0}")]
    Dpop(#[from] DpopError),
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("storage error: {0}")]
    Storage(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthorizationServerMetadata {
    pub issuer: String,
    pub token_endpoint: String,
    pub device_authorization_endpoint: Option<String>,
    pub revocation_endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAuthorization {
    pub relay_url: String,
    pub client_id: String,
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_at: u64,
    pub interval_seconds: u64,
}

#[derive(Debug, Clone)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCodePrompt {
    pub relay_url: String,
    pub verification_uri: String,
    pub user_code: String,
    pub expires_at: u64,
}

#[derive(Deserialize)]
struct DeviceAuthResp {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResp {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct OAuthErr {
    error: String,
    error_description: Option<String>,
}

fn discovery_cache() -> &'static RwLock<HashMap<String, (AuthorizationServerMetadata, Instant)>> {
    static CACHE: OnceLock<RwLock<HashMap<String, (AuthorizationServerMetadata, Instant)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn http_client() -> Result<&'static Client, AuthError> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    ensure_crypto_provider();
    let built = Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("exterior-device/0.1.0")
        .build()?;
    Ok(CLIENT.get_or_init(|| built))
}

pub fn parse_relay_url(text: &str) -> Result<String, AuthError> {
    let trimmed = text.trim();
    let bad = || AuthError::InvalidRelayUrl(text.into());
    if trimmed.is_empty() || trimmed.starts_with("--") {
        return Err(bad());
    }
    let normalized = if trimmed.contains("://") {
        trimmed.to_string()
    } else if is_loopback_host(trimmed) {
        format!("http://{trimmed}")
    } else if strip_port(trimmed).is_some_and(|h| {
        let mut parts = h.split('.');
        let valid = |l: &str| {
            !l.is_empty()
                && l.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        parts.next().is_some_and(valid) && parts.next().is_some_and(valid) && parts.all(valid)
    }) {
        format!("https://{trimmed}")
    } else {
        return Err(bad());
    };
    let parsed = Url::parse(&normalized).map_err(|_| bad())?;
    let origin = parsed.origin().ascii_serialization();
    if !matches!(parsed.scheme(), "http" | "https") || origin == "null" {
        return Err(bad());
    }
    Ok(origin)
}

fn strip_port(text: &str) -> Option<&str> {
    match text.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => Some(h),
        Some(_) => None,
        None => Some(text),
    }
}

fn is_loopback_host(text: &str) -> bool {
    if let Some(rest) = text.strip_prefix("[::1]") {
        return rest.is_empty()
            || rest
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    }
    strip_port(text)
        .is_some_and(|h| h == "localhost" || h.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback()))
}

pub async fn discover_authorization_server(
    client: &Client,
    relay_url: &str,
) -> Result<AuthorizationServerMetadata, AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let now = Instant::now();
    if let Some((meta, _)) = discovery_cache()
        .read()
        .await
        .get(&origin)
        .filter(|(_, expires_at)| *expires_at > now)
    {
        return Ok(meta.clone());
    }
    let unreachable = || AuthError::Unreachable(origin.clone());
    let resp = client
        .get(format!("{origin}{PROTECTED_RESOURCE_PATH}"))
        .send()
        .await
        .map_err(|_| unreachable())?;
    if !resp.status().is_success() {
        return Err(unreachable());
    }
    let resource =
        ProtectedResourceMetadata::from_json_value(resp.json().await.map_err(|_| unreachable())?)
            .map_err(|_| unreachable())?;
    let issuer = resource
        .authorization_servers
        .first()
        .ok_or_else(unreachable)?;
    let (iss_origin, iss_path) = (
        issuer.origin().ascii_serialization(),
        issuer.path().trim_matches('/'),
    );
    let candidates = if iss_path.is_empty() {
        vec![
            format!("{iss_origin}/.well-known/oauth-authorization-server"),
            format!("{iss_origin}/.well-known/openid-configuration"),
        ]
    } else {
        vec![
            format!("{iss_origin}/.well-known/oauth-authorization-server/{iss_path}"),
            format!("{iss_origin}/.well-known/openid-configuration/{iss_path}"),
            format!("{iss_origin}/{iss_path}/.well-known/openid-configuration"),
        ]
    };
    for url in candidates {
        let Ok(resp) = client.get(&url).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(meta) = resp.json::<AuthorizationServerMetadata>().await else {
            continue;
        };
        if meta.issuer.trim_end_matches('/') == issuer.as_str().trim_end_matches('/') {
            let now = Instant::now();
            let mut cache = discovery_cache().write().await;
            cache.retain(|_, (_, expires_at)| *expires_at > now);
            cache.insert(origin, (meta.clone(), now + DISCOVERY_TTL));
            return Ok(meta);
        }
    }
    Err(unreachable())
}

pub async fn begin_device_authorization(
    client: &Client,
    relay_url: &str,
    client_id: &str,
) -> Result<DeviceAuthorization, AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let endpoint = discover_authorization_server(client, &origin)
        .await?
        .device_authorization_endpoint
        .ok_or_else(|| AuthError::OAuth("The relay does not support device sign-in.".into()))?;
    let scope = format!("{DEVICE_SCOPE} offline_access");
    let resp = client
        .post(&endpoint)
        .form(&[
            ("client_id", client_id),
            ("scope", &scope),
            ("resource", &origin),
        ])
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(AuthError::OAuth(
            oauth_err_msg(resp, "The relay did not start device sign-in.").await,
        ));
    }
    let body: DeviceAuthResp = resp
        .json()
        .await
        .map_err(|_| AuthError::OAuth("The relay did not start device sign-in.".into()))?;
    Ok(DeviceAuthorization {
        relay_url: origin,
        client_id: client_id.into(),
        device_code: body.device_code,
        user_code: body.user_code,
        verification_uri: body.verification_uri,
        verification_uri_complete: body.verification_uri_complete,
        expires_at: now_ms().saturating_add(body.expires_in.saturating_mul(1000)),
        interval_seconds: body.interval.unwrap_or(5).max(1),
    })
}

async fn post_dpop_token(
    client: &Client,
    endpoint: &str,
    key: &DeviceKey,
    nonce: &mut Option<String>,
    form: &[(&str, &str)],
    parse_err: &str,
) -> Result<Result<TokenResp, Option<OAuthErr>>, AuthError> {
    let proof = key.dpop_proof("POST", endpoint, None, nonce.as_deref())?;
    let resp = client
        .post(endpoint)
        .header("DPoP", proof)
        .form(form)
        .send()
        .await?;
    if let Some(n) = resp
        .headers()
        .get("dpop-nonce")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        *nonce = Some(n.into());
    }
    if resp.status().is_success() {
        Ok(Ok(resp
            .json()
            .await
            .map_err(|_| AuthError::OAuth(parse_err.into()))?))
    } else {
        Ok(Err(resp.json().await.ok()))
    }
}

fn to_tokens(body: TokenResp, prev_refresh: Option<String>) -> Tokens {
    Tokens {
        access_token: body.access_token,
        refresh_token: body.refresh_token.or(prev_refresh),
        expires_at: now_ms().saturating_add(body.expires_in.unwrap_or(3600).saturating_mul(1000)),
    }
}

pub async fn poll_device_authorization(
    client: &Client,
    pending: &DeviceAuthorization,
    device_key: &DeviceKey,
    mut cancel: watch::Receiver<bool>,
) -> Result<Tokens, AuthError> {
    let server = discover_authorization_server(client, &pending.relay_url).await?;
    let mut interval = Duration::from_secs(pending.interval_seconds);
    let mut nonce = None;
    let mut skip_sleep = false;
    let form = [
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ("device_code", pending.device_code.as_str()),
        ("client_id", pending.client_id.as_str()),
        ("resource", pending.relay_url.as_str()),
    ];
    while now_ms() < pending.expires_at {
        if !skip_sleep {
            let cancelled = *cancel.borrow()
                || tokio::select! {
                    _ = tokio::time::sleep(interval) => *cancel.borrow(),
                    res = cancel.changed() => res.is_err() || *cancel.borrow(),
                };
            if cancelled {
                return Err(AuthError::Cancelled);
            }
        }
        skip_sleep = false;
        match post_dpop_token(
            client,
            &server.token_endpoint,
            device_key,
            &mut nonce,
            &form,
            "Invalid token response from relay.",
        )
        .await?
        {
            Ok(body) => {
                let tokens = to_tokens(body, None);
                if tokens.refresh_token.is_none() {
                    return Err(AuthError::OAuth(
                        "The relay did not return a refresh token.".into(),
                    ));
                }
                return Ok(tokens);
            }
            Err(err) => match err.as_ref().map(|b| b.error.as_str()) {
                Some("use_dpop_nonce") => skip_sleep = true,
                Some("authorization_pending") => {}
                Some("slow_down") => interval += Duration::from_secs(5),
                Some("access_denied") => return Err(AuthError::AccessDenied),
                Some("expired_token") => return Err(AuthError::ExpiredToken),
                _ => {
                    return Err(AuthError::OAuth(
                        err.and_then(|b| b.error_description)
                            .unwrap_or_else(|| "Sign-in failed.".into()),
                    ));
                }
            },
        }
    }
    Err(AuthError::ExpiredToken)
}

pub async fn refresh_access_token(
    client: &Client,
    relay_url: &str,
    client_id: &str,
    refresh_token: &str,
    device_key: &DeviceKey,
) -> Result<Tokens, AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let server = discover_authorization_server(client, &origin).await?;
    let mut nonce = None;
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client_id),
        ("resource", &origin),
    ];
    for attempt in 0..2 {
        match post_dpop_token(
            client,
            &server.token_endpoint,
            device_key,
            &mut nonce,
            &form,
            "Sign in again.",
        )
        .await?
        {
            Ok(body) => return Ok(to_tokens(body, Some(refresh_token.into()))),
            Err(err) => match err.as_ref().map(|b| b.error.as_str()) {
                Some("use_dpop_nonce") if attempt == 0 => continue,
                Some(
                    "invalid_grant" | "invalid_client" | "unauthorized_client" | "access_denied",
                ) => {
                    return Err(AuthError::RefreshTokenRejected);
                }
                _ => {
                    return Err(AuthError::OAuth(
                        err.and_then(|b| b.error_description)
                            .unwrap_or_else(|| "Sign in again.".into()),
                    ));
                }
            },
        }
    }
    Err(AuthError::OAuth("Sign in again.".into()))
}

pub async fn revoke_refresh_token(
    client: &Client,
    relay_url: &str,
    client_id: &str,
    refresh_token: &str,
) -> Result<(), AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let Some(endpoint) = discover_authorization_server(client, &origin)
        .await?
        .revocation_endpoint
    else {
        return Ok(());
    };
    let resp = client
        .post(&endpoint)
        .form(&[
            ("token", refresh_token),
            ("token_type_hint", "refresh_token"),
            ("client_id", client_id),
        ])
        .send()
        .await?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(AuthError::OAuth(
            oauth_err_msg(resp, "The relay did not revoke the sign-in.").await,
        ))
    }
}

pub fn login_again_message(relay_url: &str) -> String {
    format!("Run exterior login --relay {relay_url} again.")
}

pub async fn sign_in_device(
    paths: &ExteriorPaths,
    relay_url: &str,
    client_id: &str,
    cancel: watch::Receiver<bool>,
    on_code: Arc<dyn Fn(DeviceCodePrompt) + Send + Sync>,
) -> Result<SignIn, AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let client = http_client()?;
    let device_key = paths
        .device_key_for(&origin)
        .map_err(|e| AuthError::Storage(e.to_string()))?;
    let pending = begin_device_authorization(client, &origin, client_id).await?;
    on_code(DeviceCodePrompt {
        relay_url: origin.clone(),
        verification_uri: pending
            .verification_uri_complete
            .clone()
            .unwrap_or_else(|| pending.verification_uri.clone()),
        user_code: pending.user_code.clone(),
        expires_at: pending.expires_at,
    });
    let tokens = poll_device_authorization(client, &pending, &device_key, cancel).await?;
    let refresh_token = tokens
        .refresh_token
        .ok_or_else(|| AuthError::OAuth("Exterior did not return a refresh token.".into()))?;
    let sign_in = SignIn {
        relay_url: origin,
        client_id: pending.client_id,
        access_token: tokens.access_token,
        refresh_token,
        expires_at: tokens.expires_at,
    };
    paths
        .write_sign_in(&sign_in)
        .map_err(|e| AuthError::Storage(e.to_string()))?;
    Ok(sign_in)
}

pub async fn usable_sign_in(
    paths: &ExteriorPaths,
    relay_url: &str,
    force_refresh: bool,
) -> Result<SignIn, AuthError> {
    let origin = parse_relay_url(relay_url)?;
    let Some(sign_in) = paths
        .read_sign_in(&origin)
        .map_err(|e| AuthError::Storage(e.to_string()))?
    else {
        return Err(AuthError::LoginRequired(format!(
            "This device is not signed in to {origin}. {}",
            login_again_message(&origin)
        )));
    };
    if !force_refresh && sign_in.expires_at > now_ms().saturating_add(REFRESH_WINDOW_SECS * 1000) {
        return Ok(sign_in);
    }
    let key = paths
        .read_device_key(&origin)
        .map_err(|e| AuthError::Storage(e.to_string()))?
        .ok_or_else(|| AuthError::LoginRequired(login_again_message(&origin)))?;
    let tokens = refresh_access_token(
        http_client()?,
        &sign_in.relay_url,
        &sign_in.client_id,
        &sign_in.refresh_token,
        &key,
    )
    .await
    .map_err(|e| match e {
        AuthError::RefreshTokenRejected => AuthError::LoginRequired(login_again_message(&origin)),
        other => other,
    })?;
    let refresh_token = tokens
        .refresh_token
        .ok_or_else(|| AuthError::LoginRequired(login_again_message(&origin)))?;
    let next = SignIn {
        access_token: tokens.access_token,
        refresh_token,
        expires_at: tokens.expires_at,
        ..sign_in
    };
    paths
        .write_sign_in(&next)
        .map_err(|e| AuthError::Storage(e.to_string()))?;
    Ok(next)
}

async fn oauth_err_msg(resp: reqwest::Response, fallback: &str) -> String {
    resp.json::<OAuthErr>()
        .await
        .ok()
        .and_then(|b| b.error_description)
        .unwrap_or_else(|| fallback.into())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    #[test]
    fn parses_relay_urls() {
        assert_eq!(
            parse_relay_url("relay.example.com").unwrap(),
            "https://relay.example.com"
        );
        assert_eq!(
            parse_relay_url("127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            parse_relay_url("localhost:3000").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            parse_relay_url("https://relay.example.com/extra/path").unwrap(),
            "https://relay.example.com"
        );
        assert!(parse_relay_url("not-a-host").is_err());
        assert!(parse_relay_url("--flag").is_err());
    }

    #[tokio::test]
    async fn device_flow_and_refresh_handle_dpop_nonce_retry_and_revocation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let origin_srv = origin.clone();
        let token_hits = Arc::new(AtomicUsize::new(0));
        let token_hits_srv = token_hits.clone();
        let revoked = Arc::new(AtomicUsize::new(0));
        let revoked_srv = revoked.clone();

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (origin, token_hits, revoked) = (
                    origin_srv.clone(),
                    token_hits_srv.clone(),
                    revoked_srv.clone(),
                );
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .unwrap_or("")
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/");
                    let has_dpop = req
                        .lines()
                        .any(|l| l.to_ascii_lowercase().starts_with("dpop:"));
                    let (status, extra, body) = match path {
                        "/.well-known/oauth-protected-resource" => (
                            "200 OK",
                            "",
                            serde_json::json!({
                                "resource": origin,
                                "authorization_servers": [format!("{origin}/auth")]
                            })
                            .to_string(),
                        ),
                        "/.well-known/oauth-authorization-server/auth" => (
                            "200 OK",
                            "",
                            serde_json::json!({
                                "issuer": format!("{origin}/auth"),
                                "token_endpoint": format!("{origin}/token"),
                                "device_authorization_endpoint": format!("{origin}/device"),
                                "revocation_endpoint": format!("{origin}/revoke")
                            })
                            .to_string(),
                        ),
                        "/device" => (
                            "200 OK",
                            "",
                            serde_json::json!({
                                "device_code": "dev-code-1",
                                "user_code": "ABCD-1234",
                                "verification_uri": format!("{origin}/verify"),
                                "expires_in": 300,
                                "interval": 1
                            })
                            .to_string(),
                        ),
                        "/token" => {
                            assert!(has_dpop);
                            let hit = token_hits.fetch_add(1, Ordering::SeqCst);
                            if hit == 0 || hit == 2 {
                                (
                                    "400 Bad Request",
                                    "DPoP-Nonce: fresh-nonce-1\r\n",
                                    serde_json::json!({ "error": "use_dpop_nonce" }).to_string(),
                                )
                            } else {
                                (
                                    "200 OK",
                                    "",
                                    serde_json::json!({
                                        "access_token": format!("access-{hit}"),
                                        "refresh_token": format!("refresh-{hit}"),
                                        "expires_in": 3600
                                    })
                                    .to_string(),
                                )
                            }
                        }
                        "/revoke" => {
                            revoked.fetch_add(1, Ordering::SeqCst);
                            ("200 OK", "", String::new())
                        }
                        _ => ("404 Not Found", "", String::new()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = http_client().unwrap();
        let key = DeviceKey::generate();
        let mut pending = begin_device_authorization(client, &origin, "https://client.example")
            .await
            .unwrap();
        pending.interval_seconds = 0;
        let (_tx, rx) = watch::channel(false);
        let tokens = poll_device_authorization(client, &pending, &key, rx)
            .await
            .unwrap();
        assert_eq!(tokens.access_token, "access-1");
        assert_eq!(tokens.refresh_token.as_deref(), Some("refresh-1"));

        let refreshed =
            refresh_access_token(client, &origin, "https://client.example", "refresh-1", &key)
                .await
                .unwrap();
        assert_eq!(refreshed.access_token, "access-3");
        assert_eq!(refreshed.refresh_token.as_deref(), Some("refresh-3"));

        revoke_refresh_token(client, &origin, "https://client.example", "refresh-3")
            .await
            .unwrap();
        assert_eq!(revoked.load(Ordering::SeqCst), 1);
    }
}
