use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::{FieldBytes, SecretKey};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use url::Url;

#[derive(Debug, Error)]
pub enum DpopError {
    #[error("invalid jwk: {0}")]
    InvalidJwk(String),
    #[error("invalid url for dpop proof: {0}")]
    InvalidUrl(#[from] url::ParseError),
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicJwk {
    pub crv: String,
    pub kty: String,
    pub x: String,
    pub y: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateJwk {
    pub kty: String,
    pub crv: String,
    pub x: String,
    pub y: String,
    pub d: String,
}

#[derive(Clone)]
pub struct DeviceKey {
    signing: SigningKey,
}

impl DeviceKey {
    pub fn generate() -> Self {
        Self {
            signing: SigningKey::random(&mut OsRng),
        }
    }

    pub fn public_jwk(&self) -> PublicJwk {
        let point = self.signing.verifying_key().to_encoded_point(false);
        PublicJwk {
            crv: "P-256".into(),
            kty: "EC".into(),
            x: URL_SAFE_NO_PAD.encode(point.x().expect("uncompressed P-256 point has x")),
            y: URL_SAFE_NO_PAD.encode(point.y().expect("uncompressed P-256 point has y")),
        }
    }

    pub fn to_jwk(&self) -> PrivateJwk {
        let p = self.public_jwk();
        PrivateJwk {
            kty: p.kty,
            crv: p.crv,
            x: p.x,
            y: p.y,
            d: URL_SAFE_NO_PAD.encode(self.signing.to_bytes()),
        }
    }

    pub fn from_jwk(jwk: &PrivateJwk) -> Result<Self, DpopError> {
        if jwk.kty != "EC" || jwk.crv != "P-256" {
            return Err(DpopError::InvalidJwk("expected EC P-256 key".into()));
        }
        let d: [u8; 32] = URL_SAFE_NO_PAD
            .decode(&jwk.d)
            .map_err(|e| DpopError::InvalidJwk(e.to_string()))?
            .try_into()
            .map_err(|_| DpopError::InvalidJwk("expected 32-byte private scalar".into()))?;
        let secret = SecretKey::from_bytes(&FieldBytes::from(d))
            .map_err(|e| DpopError::InvalidJwk(e.to_string()))?;
        let derived = Self {
            signing: SigningKey::from(secret),
        };
        let public = derived.public_jwk();
        if public.x != jwk.x || public.y != jwk.y {
            return Err(DpopError::InvalidJwk(
                "public coordinates do not match private scalar".into(),
            ));
        }
        Ok(derived)
    }

    pub fn device_id(&self) -> String {
        let canonical = serde_json::to_string(&self.public_jwk()).expect("PublicJwk serializes");
        URL_SAFE_NO_PAD.encode(Sha256::digest(canonical.as_bytes()))
    }

    pub fn dpop_proof(
        &self,
        method: &str,
        url: &str,
        access_token: Option<&str>,
        nonce: Option<&str>,
    ) -> Result<String, DpopError> {
        let mut target = Url::parse(url)?;
        match target.scheme() {
            "wss" => {
                let _ = target.set_scheme("https");
            }
            "ws" => {
                let _ = target.set_scheme("http");
            }
            _ => {}
        }
        target.set_query(None);
        target.set_fragment(None);

        let mut jti = [0u8; 16];
        OsRng.fill_bytes(&mut jti);
        let iat = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let header =
            serde_json::json!({ "typ": "dpop+jwt", "alg": "ES256", "jwk": self.public_jwk() });
        let mut claims = serde_json::json!({
            "jti": URL_SAFE_NO_PAD.encode(jti),
            "htm": method,
            "htu": target.as_str(),
            "iat": iat,
        });
        if let Some(t) = access_token {
            claims["ath"] = URL_SAFE_NO_PAD.encode(Sha256::digest(t.as_bytes())).into();
        }
        if let Some(n) = nonce {
            claims["nonce"] = n.into();
        }
        let input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header)?),
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?),
        );
        let sig: Signature = self.signing.sign(input.as_bytes());
        Ok(format!(
            "{input}.{}",
            URL_SAFE_NO_PAD.encode(sig.to_bytes())
        ))
    }
}

#[cfg(test)]
mod tests {
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::VerifyingKey;

    use super::*;

    #[test]
    fn round_trips_jwk_and_produces_consistent_thumbprint() {
        let key = DeviceKey::generate();
        let restored = DeviceKey::from_jwk(&key.to_jwk()).expect("import jwk");
        assert_eq!(key.device_id(), restored.device_id());
        assert_eq!(key.device_id().len(), 43);
    }

    #[test]
    fn signs_verifiable_es256_dpop_proof_with_ws_normalization_ath_and_nonce() {
        let key = DeviceKey::generate();
        let jwt = key
            .dpop_proof(
                "GET",
                "wss://relay.example.com/eap/v1/device?ticket=secret#frag",
                Some("access-token-123"),
                Some("server-nonce-456"),
            )
            .expect("dpop proof");
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);

        let header: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
        assert_eq!(header["typ"], "dpop+jwt");
        assert_eq!(header["alg"], "ES256");
        assert_eq!(header["jwk"]["crv"], "P-256");
        assert_eq!(header["jwk"]["kty"], "EC");

        let claims: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["htm"], "GET");
        assert_eq!(claims["htu"], "https://relay.example.com/eap/v1/device");
        assert_eq!(claims["nonce"], "server-nonce-456");
        assert_eq!(
            claims["ath"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"access-token-123"))
        );

        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        assert_eq!(sig_bytes.len(), 64);
        let verifying: &VerifyingKey = key.signing.verifying_key();
        verifying
            .verify(
                format!("{}.{}", parts[0], parts[1]).as_bytes(),
                &Signature::from_slice(&sig_bytes).unwrap(),
            )
            .expect("valid ES256 signature");
    }
}
