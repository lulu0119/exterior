use std::collections::{BTreeMap, HashSet};
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand, ValueEnum};
use exterior_core::auth::{
    http_client, parse_relay_url, revoke_refresh_token, sign_in_device, AuthError,
};
use exterior_core::config::{
    edit_gateway_config, expand_and_resolve_path, read_gateway_config, remove_agents_from_list,
    usable_working_directory, working_directory_info, AgentSummary, ConfigError,
};
use exterior_core::daemon::{run_daemon, DaemonOptions, DaemonOutcome};
use exterior_core::protocol::is_valid_env_name;
use exterior_core::registry::{add_configured_agent, search_registry_types};
use exterior_core::storage::{choose_relay, DaemonState, DaemonStatus, ExteriorPaths, SignIn};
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
    fn error(msg: impl ToString) -> Self {
        Self(EXIT_ERROR, Some(msg.to_string()))
    }

    fn usage(msg: impl ToString) -> Self {
        Self(EXIT_USAGE, Some(msg.to_string()))
    }
}

type CmdResult = Result<(), CliErr>;

#[derive(Parser, Debug)]
#[command(
    name = "exterior",
    version,
    about = "Connect this device's ACP agents to an Exterior account"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    Login {
        #[arg(long)]
        relay: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Logout {
        #[arg(long)]
        relay: Option<String>,
    },
    Status {
        #[arg(long)]
        json: bool,
    },
    Daemon {
        #[arg(long)]
        relay: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Agent {
        #[command(subcommand)]
        command: AgentCmd,
    },
    Registry {
        #[command(subcommand)]
        command: RegistryCmd,
    },
    Config {
        #[command(subcommand)]
        command: ConfigCmd,
    },
}

#[derive(Subcommand, Debug)]
enum AgentCmd {
    List {
        #[arg(long)]
        json: bool,
    },
    Add {
        #[arg(long)]
        name: Option<String>,
        #[arg(long = "env", value_name = "KEY=VALUE")]
        env: Vec<String>,
        #[arg(value_name = "REGISTRY_ID")]
        registry_id: Option<String>,
        #[arg(last = true, value_name = "COMMAND")]
        command: Vec<String>,
    },
    Remove {
        #[arg(required = true)]
        names: Vec<String>,
    },
}

#[derive(Subcommand, Debug)]
enum RegistryCmd {
    Search {
        query: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum ConfigSetting {
    WorkingDirectory,
}

#[derive(Subcommand, Debug)]
enum ConfigCmd {
    Get {
        setting: ConfigSetting,
        #[arg(long)]
        json: bool,
    },
    Set {
        setting: ConfigSetting,
        value: String,
    },
    Unset {
        setting: ConfigSetting,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    exterior_core::ensure_crypto_provider();
    ExitCode::from(run(Cli::parse(), &ExteriorPaths::default_home()).await)
}

async fn run(cli: Cli, paths: &ExteriorPaths) -> u8 {
    match dispatch(cli, paths).await {
        Ok(()) => EXIT_OK,
        Err(CliErr(code, msg)) => {
            if let Some(m) = msg {
                eprintln!("{m}");
            }
            code
        }
    }
}

async fn dispatch(cli: Cli, paths: &ExteriorPaths) -> CmdResult {
    match cli.command {
        Commands::Login { relay, json } => cmd_login(relay, json, paths).await,
        Commands::Logout { relay } => cmd_logout(relay, paths).await,
        Commands::Status { json } => cmd_status(json, paths),
        Commands::Daemon { relay, json } => cmd_daemon(relay, json, paths).await,
        Commands::Agent { command } => match command {
            AgentCmd::List { json } => cmd_agent_list(json, paths),
            AgentCmd::Add {
                name,
                env,
                registry_id,
                command,
            } => cmd_agent_add(name, env, registry_id, command, paths).await,
            AgentCmd::Remove { names } => cmd_agent_remove(names, paths),
        },
        Commands::Registry {
            command: RegistryCmd::Search { query, json },
        } => {
            let types = search_registry_types(paths, query.as_deref())
                .await
                .map_err(CliErr::error)?;
            if json {
                print_json(&json!({ "types": types }));
            } else if types.is_empty() {
                match query {
                    Some(t) => println!("No agent type matches \"{t}\"."),
                    None => println!("No agents in the ACP registry."),
                }
            } else {
                for e in types {
                    println!("{}\t{}", e.id, e.name);
                }
            }
            Ok(())
        }
        Commands::Config { command } => match command {
            ConfigCmd::Get { json, .. } => {
                let config = read_gateway_config(paths).map_err(CliErr::error)?;
                let info = working_directory_info(paths, &config);
                if json {
                    print_json(&info);
                } else {
                    println!("{}", info.working_directory);
                }
                Ok(())
            }
            ConfigCmd::Set { value, .. } => {
                let resolved = expand_and_resolve_path(paths, &value).map_err(CliErr::error)?;
                let usable = usable_working_directory(&resolved).map_err(CliErr::error)?;
                edit_gateway_config(paths, |cfg| {
                    cfg.working_directory = Some(usable.clone());
                    Ok(())
                })
                .map_err(CliErr::error)?;
                println!("Sessions work in {usable}.");
                Ok(())
            }
            ConfigCmd::Unset { .. } => {
                edit_gateway_config(paths, |cfg| {
                    cfg.working_directory = None;
                    Ok(())
                })
                .map_err(CliErr::error)?;
                println!(
                    "Sessions work in {}.",
                    paths.default_working_dir().display()
                );
                Ok(())
            }
        },
    }
}

fn print_json(value: &impl Serialize) {
    if let Ok(text) = serde_json::to_string_pretty(value) {
        println!("{text}");
    }
}

fn ctrl_c_watch() -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(false);
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = tx.send(true);
        }
    });
    rx
}

fn requested_relay(flag: Option<&str>) -> Result<Option<String>, CliErr> {
    if let Some(raw) = flag {
        return parse_relay_url(raw)
            .map(Some)
            .map_err(|_| CliErr::usage(format!("--relay is not a relay address: {raw}")));
    }
    if let Ok(env_val) = std::env::var("EXTERIOR_RELAY").map(|s| s.trim().to_string()) {
        if !env_val.is_empty() {
            return parse_relay_url(&env_val).map(Some).map_err(|_| {
                CliErr::usage(format!("EXTERIOR_RELAY is not a relay address: {env_val}"))
            });
        }
    }
    Ok(None)
}

fn resolve_relay(
    paths: &ExteriorPaths,
    flag: Option<&str>,
    cmd: &str,
) -> Result<(String, Vec<SignIn>), CliErr> {
    let relay = requested_relay(flag)?;
    let signed_in = paths.read_sign_ins().map_err(CliErr::error)?;
    let chosen = choose_relay(relay.as_deref(), &signed_in, cmd).map_err(CliErr::error)?;
    Ok((chosen, signed_in))
}

async fn cmd_login(
    relay_flag: Option<String>,
    json_mode: bool,
    paths: &ExteriorPaths,
) -> CmdResult {
    let relay = requested_relay(relay_flag.as_deref())?;
    let signed_in = paths.read_sign_ins().map_err(CliErr::error)?;
    let (relay_url, used_default) = match choose_relay(relay.as_deref(), &signed_in, "login") {
        Ok(url) => (url, false),
        Err(_) if signed_in.is_empty() && relay.is_none() => (DEFAULT_RELAY_URL.to_string(), true),
        Err(msg) => return Err(CliErr::error(msg)),
    };
    let intro = if used_default {
        format!(
            "Signing in to {relay_url}, the default relay. Pass --relay <url> to choose another."
        )
    } else {
        format!("Signing in to {relay_url}.")
    };
    if json_mode {
        eprintln!("{intro}");
    } else {
        println!("{intro}");
    }

    let on_code = Arc::new(move |p: exterior_core::auth::DeviceCodePrompt| {
        if json_mode {
            println!(
                "{}",
                json!({
                    "event": "code",
                    "relayUrl": p.relay_url,
                    "verificationUri": p.verification_uri,
                    "userCode": p.user_code,
                    "expiresAt": p.expires_at,
                })
            );
        } else {
            println!(
                "Open {} and approve the code {}.\nWaiting for approval...",
                p.verification_uri, p.user_code
            );
        }
    });

    match sign_in_device(
        paths,
        &relay_url,
        DEFAULT_CLIENT_ID,
        ctrl_c_watch(),
        on_code,
    )
    .await
    {
        Ok(_) => {
            if json_mode {
                println!("{}", json!({ "event": "signed-in", "relayUrl": relay_url }));
            } else {
                println!("Signed in to {relay_url}.");
                if signed_in.iter().any(|s| s.relay_url != relay_url) {
                    println!("Next: exterior daemon --relay {relay_url}");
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
                println!(
                    "{}",
                    json!({ "event": "failed", "relayUrl": relay_url, "message": msg })
                );
            }
            eprintln!("{msg}");
            if used_default {
                eprintln!(
                    "Check your network and the relay address. Pass --relay <url> to choose another."
                );
            }
            Err(CliErr(EXIT_ERROR, None))
        }
    }
}

async fn cmd_logout(relay_flag: Option<String>, paths: &ExteriorPaths) -> CmdResult {
    let (relay_url, signed_in) = resolve_relay(paths, relay_flag.as_deref(), "logout")?;
    let sign_in = signed_in
        .into_iter()
        .find(|s| s.relay_url == relay_url)
        .ok_or_else(|| CliErr::error(format!("This device is not signed in to {relay_url}.")))?;
    if let Ok(client) = http_client() {
        if let Err(err) = revoke_refresh_token(
            client,
            &sign_in.relay_url,
            &sign_in.client_id,
            &sign_in.refresh_token,
        )
        .await
        {
            eprintln!(
                "Could not revoke the sign-in on the relay: {err} Deleted it here; remove the device from the dashboard to revoke it."
            );
        }
    }
    paths.remove_sign_in(&relay_url).map_err(CliErr::error)?;
    println!("Signed out of {relay_url}.");
    Ok(())
}

fn cmd_status(json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let relays: Vec<_> = paths
        .read_sign_ins()
        .map_err(CliErr::error)?
        .into_iter()
        .map(|s| {
            let daemon = paths.read_daemon_state(&s.relay_url).ok().flatten();
            (s.relay_url, daemon)
        })
        .collect();
    if json_mode {
        let items: Vec<_> = relays
            .iter()
            .map(|(url, daemon)| json!({ "relayUrl": url, "daemon": daemon }))
            .collect();
        print_json(&json!({ "relays": items }));
        return Ok(());
    }
    if relays.is_empty() {
        println!("This device is not signed in. Run exterior login --relay <url>.");
        return Ok(());
    }
    for (url, daemon) in relays {
        match daemon {
            Some(d) => println!("Signed in to {url}. {}", describe_daemon(&d)),
            None => println!("Signed in to {url}"),
        }
    }
    Ok(())
}

fn describe_daemon(d: &DaemonState) -> String {
    let agents = if d.agents.is_empty() {
        "none".into()
    } else {
        d.agents.join(", ")
    };
    match d.status {
        DaemonStatus::Connected => format!("Daemon connected, offering {agents}."),
        DaemonStatus::Connecting => "Daemon connecting.".into(),
        DaemonStatus::Waiting => "Daemon waiting to reconnect.".into(),
        DaemonStatus::Stopped => format!(
            "Daemon stopped: {}",
            d.message.as_deref().unwrap_or("no reason given.")
        ),
    }
}

async fn cmd_daemon(
    relay_flag: Option<String>,
    json_mode: bool,
    paths: &ExteriorPaths,
) -> CmdResult {
    let (relay_url, _) = resolve_relay(paths, relay_flag.as_deref(), "daemon")?;
    let on_state = Arc::new(move |s: DaemonState| {
        if json_mode {
            if let Ok(line) = serde_json::to_string(&s) {
                println!("{line}");
            }
        }
    });
    let hostname = gethostname::gethostname().to_string_lossy().into_owned();
    match run_daemon(DaemonOptions::new(
        paths.clone(),
        relay_url.clone(),
        hostname,
        ctrl_c_watch(),
        on_state,
        Arc::new(|l| eprintln!("[exterior] {l}")),
    ))
    .await
    {
        DaemonOutcome::Stopped => Ok(()),
        DaemonOutcome::AlreadyRunning => Err(CliErr(
            EXIT_ALREADY_RUNNING,
            Some(format!("A daemon for {relay_url} is already running.")),
        )),
        DaemonOutcome::LoginRequired(msg) => Err(CliErr(EXIT_SIGN_IN_REQUIRED, Some(msg))),
        DaemonOutcome::Failed(msg) => Err(CliErr::error(msg)),
    }
}

fn cmd_agent_list(json_mode: bool, paths: &ExteriorPaths) -> CmdResult {
    let config = read_gateway_config(paths).map_err(CliErr::error)?;
    if json_mode {
        let agents: Vec<AgentSummary> = config.agents.into_iter().map(AgentSummary::from).collect();
        print_json(&json!({ "agents": agents }));
        return Ok(());
    }
    if config.agents.is_empty() {
        println!("No agents.\nNext: exterior agent add opencode");
    } else {
        for a in &config.agents {
            println!("{}\t{}", a.name, a.agent_type);
        }
    }
    Ok(())
}

async fn cmd_agent_add(
    name: Option<String>,
    env_flags: Vec<String>,
    registry_id: Option<String>,
    command: Vec<String>,
    paths: &ExteriorPaths,
) -> CmdResult {
    if registry_id.is_some() && !command.is_empty() {
        return Err(CliErr::usage(
            "Give an agent type or a command after --, not both.",
        ));
    }
    if registry_id.is_none() && command.is_empty() {
        return Err(CliErr::usage(
            "Give an agent type from `exterior registry search`, or a command after --.",
        ));
    }
    if !command.is_empty() && name.is_none() {
        return Err(CliErr::usage("A command needs --name <name>."));
    }
    let mut env = BTreeMap::new();
    for entry in &env_flags {
        let (k, v) = entry
            .split_once('=')
            .filter(|(k, _)| is_valid_env_name(k))
            .ok_or_else(|| CliErr::usage(format!("--env takes KEY=VALUE, got \"{entry}\".")))?;
        env.insert(k.into(), v.into());
    }
    let (added_name, added_type) = add_configured_agent(
        paths,
        registry_id,
        (!command.is_empty()).then_some(command),
        name,
        env,
    )
    .await
    .map_err(CliErr::error)?;
    println!("Added agent \"{added_name}\" ({added_type}).");
    Ok(())
}

fn cmd_agent_remove(names: Vec<String>, paths: &ExteriorPaths) -> CmdResult {
    edit_gateway_config(paths, |cfg| {
        cfg.agents = remove_agents_from_list(&cfg.agents, &names)?;
        Ok::<(), ConfigError>(())
    })
    .map_err(CliErr::error)?;
    let mut printed = HashSet::new();
    for name in names {
        if printed.insert(name.clone()) {
            println!("Removed agent \"{name}\".");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn parses_all_cli_subcommands_cleanly() {
        let parsed = Cli::try_parse_from([
            "exterior",
            "agent",
            "add",
            "--name",
            "claude",
            "--env",
            "FOO=bar",
            "--",
            "pnpm",
            "dlx",
            "@agentclientprotocol/claude-agent-acp",
            "--help",
        ])
        .unwrap();
        match parsed.command {
            Commands::Agent {
                command:
                    AgentCmd::Add {
                        name,
                        env,
                        registry_id,
                        command,
                    },
            } => {
                assert_eq!(name.as_deref(), Some("claude"));
                assert_eq!(env, vec!["FOO=bar"]);
                assert_eq!(registry_id, None);
                assert_eq!(
                    command,
                    vec![
                        "pnpm",
                        "dlx",
                        "@agentclientprotocol/claude-agent-acp",
                        "--help"
                    ]
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }
        let login =
            Cli::try_parse_from(["exterior", "login", "--relay", "relay.example.com"]).unwrap();
        assert!(matches!(
            login.command,
            Commands::Login {
                relay: Some(r),
                json: false
            } if r == "relay.example.com"
        ));
        assert!(matches!(
            Cli::try_parse_from(["exterior", "config", "get", "working-directory", "--json"])
                .unwrap()
                .command,
            Commands::Config {
                command: ConfigCmd::Get { json: true, .. }
            }
        ));
    }

    #[tokio::test]
    async fn agent_add_remove_and_config_set_unset_round_trip() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::from_home(dir.path().to_path_buf());

        assert_eq!(
            run(
                Cli::try_parse_from([
                    "exterior", "agent", "add", "--name", "first", "--", "echo", "hi"
                ])
                .unwrap(),
                &paths
            )
            .await,
            EXIT_OK
        );
        let config = read_gateway_config(&paths).unwrap();
        assert_eq!(config.agents.len(), 1);
        assert_eq!(config.agents[0].name, "first");

        assert_eq!(
            run(
                Cli::try_parse_from(["exterior", "agent", "remove", "first"]).unwrap(),
                &paths
            )
            .await,
            EXIT_OK
        );
        assert!(read_gateway_config(&paths).unwrap().agents.is_empty());

        let work_dir = dir.path().join("workspace");
        assert_eq!(
            run(
                Cli::try_parse_from([
                    "exterior",
                    "config",
                    "set",
                    "working-directory",
                    work_dir.to_str().unwrap()
                ])
                .unwrap(),
                &paths
            )
            .await,
            EXIT_OK
        );
        assert_eq!(
            read_gateway_config(&paths)
                .unwrap()
                .working_directory
                .as_deref(),
            work_dir.to_str()
        );
        assert_eq!(
            run(
                Cli::try_parse_from(["exterior", "config", "unset", "working-directory"]).unwrap(),
                &paths
            )
            .await,
            EXIT_OK
        );
        assert_eq!(read_gateway_config(&paths).unwrap().working_directory, None);
    }
}
