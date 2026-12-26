use std::collections::{BTreeMap, HashSet};
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand, ValueEnum};
use exterior_core::auth::{http_client, parse_relay_url, revoke_refresh_token, sign_in_device, AuthError};
use exterior_core::check::check_agent;
use exterior_core::config::{
    expand_and_resolve_path, read_gateway_config, remove_agents_from_list,
    usable_working_directory, working_directory_info, write_gateway_config, AgentSummary,
    GatewayConfig,
};
use exterior_core::daemon::{run_daemon, DaemonOptions, DaemonOutcome};
use exterior_core::protocol::is_valid_env_name;
use exterior_core::registry::{add_configured_agent, search_registry_types};
use exterior_core::storage::{
    choose_target, AccountTarget, DaemonState, DaemonStatus, ExteriorPaths, SignIn, DEFAULT_ACCOUNT,
};
use exterior_core::{DEFAULT_CLIENT_ID, DEFAULT_RELAY_URL};
use serde::Serialize;
use serde_json::json;
use tokio::sync::watch;

const EXIT_OK: u8 = 0;
const EXIT_ERROR: u8 = 1;
const EXIT_USAGE: u8 = 2;
const EXIT_SIGN_IN_REQUIRED: u8 = 3;
const EXIT_ALREADY_RUNNING: u8 = 4;
const EXIT_INTERRUPTED: u8 = 130;

struct CliErr(u8, Option<String>);
impl CliErr {
    fn error(msg: impl ToString) -> Self { Self(EXIT_ERROR, Some(msg.to_string())) }
    fn usage(msg: impl ToString) -> Self { Self(EXIT_USAGE, Some(msg.to_string())) }
}
type CmdResult = Result<(), CliErr>;

#[derive(Parser, Debug)]
#[command(name = "exterior", version, about = "Connect this device's ACP agents to an Exterior account")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Args, Debug)]
struct TargetFlags {
    #[arg(long)]
    relay: Option<String>,
    #[arg(long)]
    account: Option<String>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    Login { #[command(flatten)] target: TargetFlags, #[arg(long)] json: bool },
    Logout { #[command(flatten)] target: TargetFlags },
    Status { #[arg(long)] json: bool },
    Daemon { #[command(flatten)] target: TargetFlags, #[arg(long)] json: bool },
    Agent { #[command(subcommand)] command: AgentCmd },
    Registry { #[command(subcommand)] command: RegistryCmd },
    Config { #[command(subcommand)] command: ConfigCmd },
}

#[derive(Subcommand, Debug)]
enum AgentCmd {
    List { #[arg(long)] json: bool },
    Add {
        #[arg(long)] name: Option<String>,
        #[arg(long = "env", value_name = "KEY=VALUE")] env: Vec<String>,
        #[arg(value_name = "REGISTRY_ID")] registry_id: Option<String>,
        #[arg(last = true, value_name = "COMMAND")] command: Vec<String>,
    },
    Remove { #[arg(required = true)] names: Vec<String> },
    Check { name: String, #[arg(long)] json: bool },
}

#[derive(Subcommand, Debug)]
enum RegistryCmd { Search { query: Option<String>, #[arg(long)] json: bool } }

#[derive(Clone, Copy, Debug, ValueEnum)]
enum ConfigSetting { WorkingDirectory }

#[derive(Subcommand, Debug)]
enum ConfigCmd {
    Get { setting: ConfigSetting, #[arg(long)] json: bool },
    Set { setting: ConfigSetting, value: String },
    Unset { setting: ConfigSetting },
}

#[tokio::main]
async fn main() -> ExitCode {
    exterior_core::ensure_crypto_provider();
    ExitCode::from(run(Cli::parse(), &ExteriorPaths::default_home()).await)
}

async fn run(cli: Cli, paths: &ExteriorPaths) -> u8 {
    match dispatch(cli, paths).await {
        Ok(()) => EXIT_OK,
        Err(CliErr(code, msg)) => { if let Some(m) = msg { eprintln!("{m}"); } code }
    }
}

async fn dispatch(cli: Cli, paths: &ExteriorPaths) -> CmdResult {
    match cli.command {
        Commands::Login { target, json } => cmd_login(target, json, paths).await,
        Commands::Logout { target } => cmd_logout(target, paths).await,
        Commands::Status { json } => cmd_status(json, paths),
        Commands::Daemon { target, json } => cmd_daemon(target, json, paths).await,
        Commands::Agent { command } => match command {
            AgentCmd::List { json } => cmd_agent_list(json, paths),
            AgentCmd::Add { name, env, registry_id, command } => cmd_agent_add(name, env, registry_id, command, paths).await,
            AgentCmd::Remove { names } => cmd_agent_remove(names, paths),
            AgentCmd::Check { name, json } => cmd_agent_check(&name, json, paths).await,
        },
        Commands::Registry { command: RegistryCmd::Search { query, json } } => {
            let types = search_registry_types(paths, query.as_deref()).await.map_err(CliErr::error)?;
            if json { print_json(&json!({ "types": types })); }
            else if types.is_empty() {
                match query {
                    Some(t) => println!("No agent type matches \"{t}\"."),
                    None => println!("No agents in the ACP registry."),
                }
            } else {
                for e in types { println!("{}\t{}", e.id, e.name); }
            }
            Ok(())
        }
        Commands::Config { command } => match command {
            ConfigCmd::Get { json, .. } => {
                let info = working_directory_info(paths, &read_gateway_config(paths).config);
                if json { print_json(&info); } else { println!("{}", info.working_directory); }
                Ok(())
            }
            ConfigCmd::Set { value, .. } => {
                let resolved = expand_and_resolve_path(paths, &value).map_err(CliErr::error)?;
                let usable = usable_working_directory(&resolved).map_err(CliErr::error)?;
                mutate_config(paths, false, |cfg| { cfg.working_directory = Some(usable.clone()); Ok(()) })?;
                println!("Sessions work in {usable}.");
                Ok(())
            }
            ConfigCmd::Unset { .. } => {
                mutate_config(paths, false, |cfg| { cfg.working_directory = None; Ok(()) })?;
                println!("Sessions work in {}.", paths.default_working_dir().display());
                Ok(())
            }
        },
    }
}

fn print_json(value: &impl Serialize) {
    if let Ok(text) = serde_json::to_string_pretty(value) { println!("{text}"); }
}

fn mutate_config(paths: &ExteriorPaths, warn: bool, f: impl FnOnce(&mut GatewayConfig) -> CmdResult) -> CmdResult {
    let mut loaded = read_gateway_config(paths);
    if warn { for w in &loaded.warnings { eprintln!("Warning: {}", w.message); } }
    f(&mut loaded.config)?;
    write_gateway_config(paths, &loaded.config).map_err(CliErr::error)
}

fn ctrl_c_watch() -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(false);
    tokio::spawn(async move { if tokio::signal::ctrl_c().await.is_ok() { let _ = tx.send(true); } });
    rx
}

fn requested_relay(flag: Option<&str>) -> Result<Option<String>, CliErr> {
    if let Some(raw) = flag {
        return parse_relay_url(raw).map(Some).map_err(|_| CliErr::usage(format!("--relay is not a relay address: {raw}")));
    }
    if let Ok(env_val) = std::env::var("EXTERIOR_RELAY").map(|s| s.trim().to_string()) {
        if !env_val.is_empty() {
            return parse_relay_url(&env_val).map(Some).map_err(|_| CliErr::usage(format!("EXTERIOR_RELAY is not a relay address: {env_val}")));
        }
    }
    Ok(None)
}

fn resolve_target(paths: &ExteriorPaths, flags: &TargetFlags, cmd: &str) -> Result<(AccountTarget, Vec<SignIn>), CliErr> {
    let relay = requested_relay(flags.relay.as_deref())?;
    let signed_in = paths.read_sign_ins().map_err(CliErr::error)?;
    let target = choose_target(relay.as_deref(), flags.account.as_deref(), &signed_in, cmd).map_err(CliErr::error)?;
    Ok((target, signed_in))
}

async fn cmd_login(flags: TargetFlags, json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let relay = requested_relay(flags.relay.as_deref())?;
    let signed_in = paths.read_sign_ins().map_err(CliErr::error)?;
    let (target, used_default) = match choose_target(relay.as_deref(), flags.account.as_deref(), &signed_in, "login") {
        Ok(t) => (t, false),
        Err(_) if signed_in.is_empty() && relay.is_none() => {
            (AccountTarget::new(DEFAULT_RELAY_URL, flags.account.as_deref()).map_err(CliErr::usage)?, true)
        }
        Err(msg) => return Err(CliErr::error(msg)),
    };
    let intro = if used_default {
        format!("Signing in to {}, the default relay. Pass --relay <url> to choose another.", target.relay_url)
    } else if target.is_default_account() {
        format!("Signing in to {}.", target.relay_url)
    } else {
        format!("Signing in to {} (account {}).", target.relay_url, target.account)
    };
    if json_mode { eprintln!("{intro}"); } else { println!("{intro}"); }

    let on_code = Arc::new(move |p: exterior_core::auth::DeviceCodePrompt| {
        if json_mode {
            println!("{}", json!({
                "event": "code", "relayUrl": p.relay_url, "account": p.account,
                "verificationUri": p.verification_uri, "userCode": p.user_code, "expiresAt": p.expires_at,
            }));
        } else {
            println!("Open {} and approve the code {}.\nWaiting for approval...", p.verification_uri, p.user_code);
        }
    });

    match sign_in_device(paths, &target, DEFAULT_CLIENT_ID, ctrl_c_watch(), on_code).await {
        Ok(_) => {
            if json_mode {
                println!("{}", json!({ "event": "signed-in", "relayUrl": target.relay_url, "account": target.account }));
            } else {
                println!("Signed in to {}.", target.relay_url);
                if signed_in.iter().any(|s| s.target() != target) {
                    if target.is_default_account() { println!("Next: exterior daemon --relay {}", target.relay_url); }
                    else { println!("Next: exterior daemon --relay {} --account {}", target.relay_url, target.account); }
                } else {
                    println!("Next: exterior daemon");
                }
            }
            Ok(())
        }
        Err(AuthError::Cancelled) => Err(CliErr(EXIT_INTERRUPTED, None)),
        Err(err) => {
            let msg = err.to_string();
            if json_mode {
                println!("{}", json!({ "event": "failed", "relayUrl": target.relay_url, "account": target.account, "message": msg }));
            }
            eprintln!("{msg}");
            if used_default { eprintln!("Check your network and the relay address. Pass --relay <url> to choose another."); }
            Err(CliErr(EXIT_ERROR, None))
        }
    }
}

async fn cmd_logout(flags: TargetFlags, paths: &ExteriorPaths) -> CmdResult {
    let (target, signed_in) = resolve_target(paths, &flags, "logout")?;
    let sign_in = signed_in.into_iter().find(|s| s.target() == target)
        .ok_or_else(|| CliErr::error(format!("This device is not signed in to {}.", target.relay_url)))?;
    if let Ok(client) = http_client() {
        if let Err(err) = revoke_refresh_token(&client, &sign_in.relay_url, &sign_in.client_id, &sign_in.refresh_token).await {
            eprintln!("Could not revoke the sign-in on the relay: {err} Deleted it here; remove the device from the dashboard to revoke it.");
        }
    }
    paths.remove_sign_in(&target).map_err(CliErr::error)?;
    println!("Signed out of {}.", target.relay_url);
    Ok(())
}

fn cmd_status(json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let relays: Vec<_> = paths
        .read_sign_ins()
        .map_err(CliErr::error)?
        .into_iter()
        .map(|s| { let t = s.target(); let d = paths.read_daemon_state(&t).ok().flatten(); (t.relay_url, t.account, d) })
        .collect();
    if json_mode {
        let items: Vec<_> = relays.iter().map(|(u, a, d)| json!({ "relayUrl": u, "account": a, "daemon": d })).collect();
        print_json(&json!({ "relays": items }));
        return Ok(());
    }
    if relays.is_empty() {
        println!("This device is not signed in. Run exterior login --relay <url>.");
        return Ok(());
    }
    for (url, account, daemon) in relays {
        let acct = if account == DEFAULT_ACCOUNT { String::new() } else { format!(" ({account})") };
        match daemon {
            Some(d) => println!("Signed in to {url}{acct}. {}", describe_daemon(&d)),
            None => println!("Signed in to {url}{acct}"),
        }
    }
    Ok(())
}

fn describe_daemon(d: &DaemonState) -> String {
    let agents = if d.agents.is_empty() { "none".into() } else { d.agents.join(", ") };
    match d.status {
        DaemonStatus::Connected => {
            let mut line = format!("Daemon connected, offering {agents}.");
            if !d.unavailable_agents.is_empty() {
                let failed: Vec<_> = d.unavailable_agents.iter().map(|u| format!("{} ({})", u.name, u.reason)).collect();
                line.push_str(&format!(" Unavailable: {}.", failed.join("; ")));
            }
            line
        }
        DaemonStatus::Connecting => "Daemon connecting.".into(),
        DaemonStatus::Waiting => "Daemon waiting to reconnect.".into(),
        DaemonStatus::Stopped => format!("Daemon stopped: {}", d.message.as_deref().unwrap_or("no reason given.")),
    }
}

async fn cmd_daemon(flags: TargetFlags, json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let (target, _) = resolve_target(paths, &flags, "daemon")?;
    let on_state = Arc::new(move |s: DaemonState| {
        if json_mode { if let Ok(line) = serde_json::to_string(&s) { println!("{line}"); } }
    });
    let hostname = gethostname::gethostname().to_string_lossy().into_owned();
    match run_daemon(DaemonOptions::new(paths.clone(), target.clone(), hostname, ctrl_c_watch(), on_state, Arc::new(|l| eprintln!("[exterior] {l}")))).await {
        DaemonOutcome::Stopped => Ok(()),
        DaemonOutcome::AlreadyRunning => Err(CliErr(EXIT_ALREADY_RUNNING, Some(format!("A daemon for {} is already running.", target.relay_url)))),
        DaemonOutcome::LoginRequired(msg) => Err(CliErr(EXIT_SIGN_IN_REQUIRED, Some(msg))),
        DaemonOutcome::Failed(msg) => Err(CliErr::error(msg)),
    }
}

fn cmd_agent_list(json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let loaded = read_gateway_config(paths);
    if json_mode {
        let agents: Vec<AgentSummary> = loaded.config.agents.into_iter().map(AgentSummary::from).collect();
        let out = if loaded.warnings.is_empty() { json!({ "agents": agents }) } else { json!({ "agents": agents, "warnings": loaded.warnings }) };
        print_json(&out);
        return Ok(());
    }
    for w in &loaded.warnings { eprintln!("Warning: {}", w.message); }
    if loaded.config.agents.is_empty() { println!("No agents.\nNext: exterior agent add opencode"); }
    else { for a in &loaded.config.agents { println!("{}\t{}", a.name, a.agent_type); } }
    Ok(())
}

async fn cmd_agent_add(name: Option<String>, env_flags: Vec<String>, registry_id: Option<String>, command: Vec<String>, paths: &ExteriorPaths) -> CmdResult {
    if registry_id.is_some() && !command.is_empty() { return Err(CliErr::usage("Give an agent type or a command after --, not both.")); }
    if registry_id.is_none() && command.is_empty() { return Err(CliErr::usage("Give an agent type from `exterior registry search`, or a command after --.")); }
    if !command.is_empty() && name.is_none() { return Err(CliErr::usage("A command needs --name <name>.")); }
    let mut env = BTreeMap::new();
    for entry in &env_flags {
        let (k, v) = entry.split_once('=').filter(|(k, _)| is_valid_env_name(k))
            .ok_or_else(|| CliErr::usage(format!("--env takes KEY=VALUE, got \"{entry}\".")))?;
        env.insert(k.into(), v.into());
    }
    let mut loaded = read_gateway_config(paths);
    for w in &loaded.warnings { eprintln!("Warning: {}", w.message); }
    let (agents, added_name) = add_configured_agent(paths, &loaded.config.agents, registry_id, (!command.is_empty()).then_some(command), name, env)
        .await.map_err(CliErr::error)?;
    let added_type = agents.last().map(|a| a.agent_type.clone()).unwrap_or_default();
    loaded.config.agents = agents;
    write_gateway_config(paths, &loaded.config).map_err(CliErr::error)?;
    println!("Added agent \"{added_name}\" ({added_type}).");
    Ok(())
}

fn cmd_agent_remove(names: Vec<String>, paths: &ExteriorPaths) -> CmdResult {
    mutate_config(paths, true, |cfg| {
        cfg.agents = remove_agents_from_list(&cfg.agents, &names).map_err(CliErr::error)?;
        Ok(())
    })?;
    let mut printed = HashSet::new();
    for name in names { if printed.insert(name.clone()) { println!("Removed agent \"{name}\"."); } }
    Ok(())
}

async fn cmd_agent_check(name: &str, json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let result = check_agent(paths, name).await;
    if json_mode {
        print_json(&result);
        return if result.ok { Ok(()) } else { Err(CliErr(EXIT_ERROR, None)) };
    }
    if result.ok {
        let id = match (&result.agent_name, &result.agent_version) {
            (Some(n), Some(v)) => format!(" ({n} {v})"),
            (Some(n), None) => format!(" ({n})"),
            _ => String::new(),
        };
        println!("Agent \"{}\" responded to ACP initialize{id} in {}ms.", result.name, result.elapsed_ms);
        Ok(())
    } else {
        Err(CliErr::error(format!("Agent \"{}\" check failed: {}", result.name, result.error.as_deref().unwrap_or("unknown error"))))
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn parses_all_cli_subcommands_cleanly() {
        let parsed = Cli::try_parse_from([
            "exterior", "agent", "add", "--name", "claude", "--env", "FOO=bar", "--", "pnpm", "dlx",
            "@agentclientprotocol/claude-agent-acp", "--help",
        ]).unwrap();
        match parsed.command {
            Commands::Agent { command: AgentCmd::Add { name, env, registry_id, command } } => {
                assert_eq!(name.as_deref(), Some("claude"));
                assert_eq!(env, vec!["FOO=bar"]);
                assert_eq!(registry_id, None);
                assert_eq!(command, vec!["pnpm", "dlx", "@agentclientprotocol/claude-agent-acp", "--help"]);
            }
            other => panic!("unexpected command: {other:?}"),
        }
        let login = Cli::try_parse_from(["exterior", "login", "--relay", "relay.example.com", "--account", "work"]).unwrap();
        assert!(matches!(login.command, Commands::Login { target: TargetFlags { relay: Some(r), account: Some(a) }, .. } if r == "relay.example.com" && a == "work"));
        assert!(matches!(Cli::try_parse_from(["exterior", "agent", "check", "work", "--json"]).unwrap().command, Commands::Agent { command: AgentCmd::Check { json: true, .. } }));
        assert!(matches!(Cli::try_parse_from(["exterior", "config", "get", "working-directory", "--json"]).unwrap().command, Commands::Config { command: ConfigCmd::Get { json: true, .. } }));
    }

    #[tokio::test]
    async fn agent_add_remove_and_config_set_unset_work_even_with_malformed_config_entry() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::with_file_store_only(dir.path().to_path_buf());
        std::fs::create_dir_all(paths.config_dir()).unwrap();
        std::fs::write(paths.config_file(), r#"{ "agents": [ { "name": "broken", "agentType": "INVALID TYPE" }, { "name": "keep", "agentType": "custom", "command": "echo", "args": [] } ] }"#).unwrap();

        assert_eq!(run(Cli::try_parse_from(["exterior", "agent", "add", "--name", "second", "--", "echo", "hi"]).unwrap(), &paths).await, EXIT_OK);
        let loaded = read_gateway_config(&paths);
        assert!(loaded.warnings.is_empty() && loaded.config.agents.len() == 2);

        assert_eq!(run(Cli::try_parse_from(["exterior", "agent", "remove", "keep"]).unwrap(), &paths).await, EXIT_OK);
        let loaded = read_gateway_config(&paths);
        assert_eq!(loaded.config.agents.len(), 1);
        assert_eq!(loaded.config.agents[0].name, "second");

        let ws = dir.path().join("my-ws").to_string_lossy().into_owned();
        assert_eq!(run(Cli::try_parse_from(["exterior", "config", "set", "working-directory", &ws]).unwrap(), &paths).await, EXIT_OK);
        assert_eq!(read_gateway_config(&paths).config.working_directory.as_deref(), Some(ws.as_str()));
        assert_eq!(run(Cli::try_parse_from(["exterior", "config", "unset", "working-directory"]).unwrap(), &paths).await, EXIT_OK);
        assert_eq!(read_gateway_config(&paths).config.working_directory, None);
    }
}
