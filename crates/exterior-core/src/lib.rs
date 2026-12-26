pub mod auth;
pub mod check;
pub mod config;
pub mod daemon;
pub mod dpop;
pub mod launch;
pub mod protocol;
pub mod registry;
pub mod shell_path;
pub mod storage;
pub mod supervisor;

use std::sync::Once;

pub const DEFAULT_RELAY_URL: &str = "https://relay.apps.superpowerlulu.win";
pub const DEFAULT_CLIENT_ID: &str = "https://lulu0119.github.io/exterior/device-client.json";
pub const ACP_REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

static CRYPTO_PROVIDER_INIT: Once = Once::new();

pub fn ensure_crypto_provider() {
    CRYPTO_PROVIDER_INIT.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}
