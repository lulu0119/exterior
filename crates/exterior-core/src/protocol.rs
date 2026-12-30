use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;
use url::Url;

pub const PROTECTED_RESOURCE_PATH: &str = "/.well-known/oauth-protected-resource";
pub const DEVICES_PATH: &str = "/eap/v1/devices";
pub const CONNECTIONS_PATH: &str = "/eap/v1/connections";
pub const DEVICE_SOCKET_PATH: &str = "/eap/v1/device";
pub const MCP_ENDPOINTS_PATH: &str = "/eap/v1/mcp-endpoints";
pub const CLIENT_SCOPE: &str = "eap:client";
pub const DEVICE_SCOPE: &str = "eap:device";

pub const FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const MCP_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const HEARTBEAT_SECS: u64 = 30;
pub const MAX_UNSENT_BYTES: usize = 1_048_576;
pub const REFRESH_WINDOW_SECS: u64 = 60;
pub const MAX_FAILURE_LENGTH: usize = 500;
pub const MAX_AGENTS_PER_DEVICE: usize = 32;

pub const CLOSE_BINARY_DATA: u16 = 1003;
pub const CLOSE_POLICY_VIOLATION: u16 = 1008;
pub const CLOSE_FRAME_TOO_LARGE: u16 = 1009;
pub const CLOSE_DEVICE_REPLACED: u16 = 4200;
pub const CLOSE_DEVICE_REVOKED: u16 = 4201;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid protocol message: {0}")]
    Invalid(String),
    #[error("invalid url: {0}")]
    InvalidUrl(#[from] url::ParseError),
}

fn check(cond: bool, msg: &str) -> Result<(), ProtocolError> {
    cond.then_some(())
        .ok_or_else(|| ProtocolError::Invalid(msg.into()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KnownDevicePlatform {
    Macos,
    Windows,
    Linux,
}

pub fn current_platform() -> Option<KnownDevicePlatform> {
    if cfg!(target_os = "macos") {
        Some(KnownDevicePlatform::Macos)
    } else if cfg!(target_os = "windows") {
        Some(KnownDevicePlatform::Windows)
    } else if cfg!(target_os = "linux") {
        Some(KnownDevicePlatform::Linux)
    } else {
        None
    }
}

pub fn agent_socket_path(connection_id: &str) -> String {
    format!("{DEVICE_SOCKET_PATH}/connections/{connection_id}")
}

pub fn relay_websocket_url(relay_url: &str, path: &str) -> Result<String, ProtocolError> {
    let mut joined = Url::parse(relay_url)?.join(path)?;
    let ws = match joined.scheme() {
        "https" => "wss",
        "http" => "ws",
        s => {
            return Err(ProtocolError::Invalid(format!(
                "unsupported relay scheme: {s}"
            )))
        }
    };
    joined
        .set_scheme(ws)
        .map_err(|_| ProtocolError::Invalid("failed to convert relay url to websocket".into()))?;
    Ok(joined.to_string())
}

pub fn is_valid_agent_name(v: &str) -> bool {
    (1..=128).contains(&v.chars().count()) && !v.chars().any(|c| matches!(c, '\r' | '\n' | '\t'))
}

pub fn is_valid_agent_type(v: &str) -> bool {
    let mut chars = v.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && v.len() <= 64
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

pub fn is_valid_connection_id(v: &str) -> bool {
    (22..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_env_name(v: &str) -> bool {
    let mut bytes = v.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub trait ValidateProtocol: Sized {
    fn validate(&self) -> Result<(), ProtocolError>;
    fn from_json_value(value: Value) -> Result<Self, ProtocolError>
    where
        Self: for<'de> Deserialize<'de>,
    {
        let parsed: Self =
            serde_json::from_value(value).map_err(|e| ProtocolError::Invalid(e.to_string()))?;
        parsed.validate()?;
        Ok(parsed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSlot {
    pub name: String,
    pub agent_type: String,
}

impl ValidateProtocol for AgentSlot {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(is_valid_agent_name(&self.name), "invalid agent name")?;
        check(is_valid_agent_type(&self.agent_type), "invalid agentType")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloMessage {
    #[serde(rename = "type")]
    pub message_type: String,
    pub hostname: String,
    pub working_directory: String,
    pub agents: Vec<AgentSlot>,
    pub platform: KnownDevicePlatform,
}

impl HelloMessage {
    pub fn new(
        hostname: String,
        working_directory: String,
        agents: Vec<AgentSlot>,
        platform: KnownDevicePlatform,
    ) -> Result<Self, ProtocolError> {
        let msg = Self {
            message_type: "hello".into(),
            hostname,
            working_directory,
            agents,
            platform,
        };
        msg.validate()?;
        Ok(msg)
    }
}

impl ValidateProtocol for HelloMessage {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(self.message_type == "hello", "type must be hello")?;
        check(
            (1..=256).contains(&self.hostname.chars().count()),
            "invalid hostname",
        )?;
        check(
            (1..=4096).contains(&self.working_directory.chars().count()),
            "invalid workingDirectory",
        )?;
        check(
            self.agents.len() <= MAX_AGENTS_PER_DEVICE,
            "too many agents",
        )?;
        self.agents.iter().try_for_each(ValidateProtocol::validate)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFailedMessage {
    #[serde(rename = "type")]
    pub message_type: String,
    pub connection_id: String,
    pub message: String,
}

impl OpenFailedMessage {
    pub fn new(connection_id: String, message: &str) -> Self {
        let clipped: String = message.trim().chars().take(MAX_FAILURE_LENGTH).collect();
        let message = if clipped.is_empty() {
            "The agent did not start.".into()
        } else {
            clipped
        };
        Self {
            message_type: "open_failed".into(),
            connection_id,
            message,
        }
    }
}

impl ValidateProtocol for OpenFailedMessage {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(
            self.message_type == "open_failed",
            "type must be open_failed",
        )?;
        check(
            is_valid_connection_id(&self.connection_id),
            "invalid connectionId",
        )?;
        check(
            (1..=MAX_FAILURE_LENGTH).contains(&self.message.chars().count()),
            "invalid message",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DeviceToRelay {
    Hello(HelloMessage),
    OpenFailed(OpenFailedMessage),
}

impl DeviceToRelay {
    pub fn parse_value(value: Value) -> Result<Self, ProtocolError> {
        match value.get("type").and_then(Value::as_str) {
            Some("hello") => Ok(Self::Hello(HelloMessage::from_json_value(value)?)),
            Some("open_failed") => Ok(Self::OpenFailed(OpenFailedMessage::from_json_value(value)?)),
            Some(other) => Err(ProtocolError::Invalid(format!(
                "unknown device message type: {other}"
            ))),
            None => Err(ProtocolError::Invalid("missing type".into())),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMessage {
    #[serde(rename = "type")]
    pub message_type: String,
    pub connection_id: String,
    pub agent_name: String,
}

impl ValidateProtocol for OpenMessage {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(self.message_type == "open", "type must be open")?;
        check(
            is_valid_connection_id(&self.connection_id),
            "invalid connectionId",
        )?;
        check(is_valid_agent_name(&self.agent_name), "invalid agentName")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RelayToDevice {
    Open(OpenMessage),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedRelayMessage {
    Valid(RelayToDevice),
    UnknownType,
    Invalid,
}

pub fn parse_relay_message_value(value: Value) -> ParsedRelayMessage {
    match value.get("type").and_then(Value::as_str) {
        Some("open") => OpenMessage::from_json_value(value)
            .map(|o| ParsedRelayMessage::Valid(RelayToDevice::Open(o)))
            .unwrap_or(ParsedRelayMessage::Invalid),
        Some(_) => ParsedRelayMessage::UnknownType,
        None => ParsedRelayMessage::Invalid,
    }
}

impl RelayToDevice {
    pub fn parse_value(value: Value) -> Result<Self, ProtocolError> {
        match parse_relay_message_value(value) {
            ParsedRelayMessage::Valid(msg) => Ok(msg),
            ParsedRelayMessage::UnknownType => {
                Err(ProtocolError::Invalid("unknown relay message type".into()))
            }
            ParsedRelayMessage::Invalid => {
                Err(ProtocolError::Invalid("invalid relay message".into()))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    String(String),
    Number(serde_json::Number),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpMessageFrame {
    pub session: String,
    pub message: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_request_id: Option<RequestId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpClosedFrame {
    pub session: String,
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum McpFrame {
    Message(McpMessageFrame),
    Closed(McpClosedFrame),
}

impl ValidateProtocol for McpFrame {
    fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            McpFrame::Message(f) => check(!f.session.is_empty(), "empty session"),
            McpFrame::Closed(f) => {
                check(!f.session.is_empty(), "empty session")?;
                check(f.closed, "closed must be true")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub hostname: String,
    pub working_directory: String,
    pub agents: Vec<AgentSlot>,
    pub platform: String,
}

impl ValidateProtocol for Device {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(
            !self.id.is_empty() && !self.platform.is_empty(),
            "empty device field",
        )?;
        check(
            (1..=256).contains(&self.hostname.chars().count()),
            "invalid hostname",
        )?;
        check(
            (1..=4096).contains(&self.working_directory.chars().count()),
            "invalid workingDirectory",
        )?;
        self.agents.iter().try_for_each(ValidateProtocol::validate)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceListResponse {
    pub devices: Vec<Device>,
}

impl ValidateProtocol for DeviceListResponse {
    fn validate(&self) -> Result<(), ProtocolError> {
        self.devices.iter().try_for_each(ValidateProtocol::validate)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConnectionRequest {
    pub device_id: String,
    pub agent_name: String,
}

impl ValidateProtocol for OpenConnectionRequest {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(!self.device_id.is_empty(), "empty deviceId")?;
        check(is_valid_agent_name(&self.agent_name), "invalid agentName")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenConnectionResponse {
    pub url: Url,
}

impl ValidateProtocol for OpenConnectionResponse {
    fn validate(&self) -> Result<(), ProtocolError> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMcpEndpointResponse {
    pub url: Url,
    pub mcp_url: Url,
    pub token: String,
}

impl ValidateProtocol for OpenMcpEndpointResponse {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(!self.token.is_empty(), "empty token")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    Unauthorized,
    InsufficientScope,
    TargetNotFound,
    AgentStartFailed,
    DeviceTimeout,
    ServerError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
}

impl ValidateProtocol for ErrorBody {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(!self.message.is_empty(), "empty message")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtectedResourceMetadata {
    pub resource: Url,
    pub authorization_servers: Vec<Url>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scopes_supported: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dpop_signing_alg_values_supported: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_methods_supported: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_name: Option<String>,
}

impl ValidateProtocol for ProtectedResourceMetadata {
    fn validate(&self) -> Result<(), ProtocolError> {
        check(
            !self.authorization_servers.is_empty(),
            "authorization_servers cannot be empty",
        )?;
        for list in [
            &self.scopes_supported,
            &self.dpop_signing_alg_values_supported,
            &self.bearer_methods_supported,
        ]
        .into_iter()
        .flatten()
        {
            check(!list.iter().any(String::is_empty), "empty metadata entry")?;
        }
        check(
            self.resource_name.as_deref() != Some(""),
            "empty resource_name",
        )
    }
}

pub fn websocket_text_to_agent_line(text: &str) -> Option<String> {
    let frame = text.strip_suffix('\n').unwrap_or(text);
    (!frame.contains('\n')).then(|| format!("{frame}\n"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameOverflow;

fn decode_line(raw: &[u8]) -> Result<Option<String>, FrameOverflow> {
    let slice = raw.strip_suffix(b"\r").unwrap_or(raw);
    if slice.len() > FRAME_BYTES {
        return Err(FrameOverflow);
    }
    if slice.is_empty() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(slice).into_owned();
    (text.len() <= FRAME_BYTES)
        .then_some(Some(text))
        .ok_or(FrameOverflow)
}

pub fn consume_agent_bytes(
    pending: &mut Vec<u8>,
    chunk: &[u8],
) -> Result<Vec<String>, FrameOverflow> {
    pending.extend_from_slice(chunk);
    let (mut frames, mut start) = (Vec::new(), 0);
    while let Some(offset) = pending[start..].iter().position(|&b| b == b'\n') {
        match decode_line(&pending[start..start + offset]) {
            Ok(Some(text)) => frames.push(text),
            Ok(None) => {}
            Err(err) => {
                pending.clear();
                return Err(err);
            }
        }
        start += offset + 1;
    }
    if start > 0 {
        pending.drain(..start);
    }
    if pending.strip_suffix(b"\r").unwrap_or(pending).len() > FRAME_BYTES {
        pending.clear();
        return Err(FrameOverflow);
    }
    Ok(frames)
}

pub fn flush_agent_bytes(pending: &mut Vec<u8>) -> Result<Option<String>, FrameOverflow> {
    let result = decode_line(pending);
    pending.clear();
    result
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde::Deserialize;
    use serde_json::Value;

    use super::*;

    #[derive(Deserialize)]
    struct FixtureFile {
        cases: Vec<FixtureCase>,
    }

    #[derive(Deserialize)]
    struct FixtureCase {
        name: String,
        schema: String,
        valid: bool,
        value: Value,
    }

    fn validate_fixture(schema: &str, value: Value) -> bool {
        match schema {
            "AgentSlot" => AgentSlot::from_json_value(value).is_ok(),
            "HelloMessage" => HelloMessage::from_json_value(value).is_ok(),
            "OpenFailedMessage" => OpenFailedMessage::from_json_value(value).is_ok(),
            "DeviceToRelay" => DeviceToRelay::parse_value(value).is_ok(),
            "OpenMessage" => OpenMessage::from_json_value(value).is_ok(),
            "RelayToDevice" => RelayToDevice::parse_value(value).is_ok(),
            "McpFrame" => McpFrame::from_json_value(value).is_ok(),
            "Device" => Device::from_json_value(value).is_ok(),
            "DeviceListResponse" => DeviceListResponse::from_json_value(value).is_ok(),
            "OpenConnectionRequest" => OpenConnectionRequest::from_json_value(value).is_ok(),
            "OpenConnectionResponse" => OpenConnectionResponse::from_json_value(value).is_ok(),
            "OpenMcpEndpointResponse" => OpenMcpEndpointResponse::from_json_value(value).is_ok(),
            "ErrorBody" => ErrorBody::from_json_value(value).is_ok(),
            "ProtectedResourceMetadata" => {
                ProtectedResourceMetadata::from_json_value(value).is_ok()
            }
            other => panic!("unhandled schema in fixtures: {other}"),
        }
    }

    #[test]
    fn conforms_to_eap_v1_fixtures() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/sdk/conformance/fixtures.json");
        let fixtures: FixtureFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(!fixtures.cases.is_empty());
        for case in fixtures.cases {
            assert_eq!(
                validate_fixture(&case.schema, case.value),
                case.valid,
                "fixture [{}] ({})",
                case.name,
                case.schema
            );
        }
    }

    #[test]
    fn parses_unknown_relay_message_type_as_unknown() {
        assert_eq!(
            parse_relay_message_value(serde_json::json!({ "type": "future_message", "data": 1 })),
            ParsedRelayMessage::UnknownType
        );
    }

    #[test]
    fn agent_frame_chunking_handles_crlf_utf8_and_overflow() {
        let mut pending = Vec::new();
        assert_eq!(
            consume_agent_bytes(&mut pending, b"{\"a\":1}\r\n{\"b\":\"\xc3").unwrap(),
            vec!["{\"a\":1}"]
        );
        assert_eq!(
            consume_agent_bytes(&mut pending, b"\xa9\"}\n\n").unwrap(),
            vec!["{\"b\":\"é\"}"]
        );
        assert!(pending.is_empty());
        assert_eq!(
            consume_agent_bytes(&mut pending, &vec![b'x'; FRAME_BYTES + 1]),
            Err(FrameOverflow)
        );
        assert!(pending.is_empty());
    }

    #[test]
    fn websocket_text_converts_to_single_agent_line() {
        assert_eq!(
            websocket_text_to_agent_line("{\"id\":1}"),
            Some("{\"id\":1}\n".into())
        );
        assert_eq!(
            websocket_text_to_agent_line("{\"id\":1}\n"),
            Some("{\"id\":1}\n".into())
        );
        assert_eq!(websocket_text_to_agent_line("{\"id\":1}\n{\"id\":2}"), None);
    }
}
