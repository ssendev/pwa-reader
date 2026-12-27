mod gateway;
mod migrations;
mod model;
mod storage;
mod webrtc_transfer;
mod wire;
mod ws_server;

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::gateway::{Gateway, PAIRING_TTL_MS, PairingEvent};
use crate::storage::{Store, create_pairing_code_in_db, has_runtime_transport_in_db};

#[derive(Parser, Debug)]
#[command(
    name = "ebookreader-gateway",
    about = "Always-on Iroh sync gateway for EbookReader (auto-downloads books & honors delete requests)",
    arg_required_else_help = true
)]
struct Cli {
    /// Override XDG data directory (default: $XDG_DATA_HOME/ebookreader-gateway)
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,

    /// Device name advertised to paired peers
    #[arg(long, global = true)]
    name: Option<String>,

    /// Custom Iroh relay URL (enables Iroh transport with this relay)
    #[arg(long, global = true)]
    relay_url: Option<String>,

    /// Enable Iroh transport using n0's default public relays
    #[arg(long, global = true)]
    use_n0_relay: bool,

    /// Local STUN servers override for WebRTC (comma-separated URLs, or "none")
    #[arg(long, global = true)]
    stun_servers: Option<String>,

    /// Optional WebSocket listen address for Iroh-less gateway sync (e.g. 0.0.0.0:8787)
    #[arg(long, global = true)]
    ws_addr: Option<String>,

    /// Optional public WebSocket URL for this gateway (e.g. wss://gw.example.com/ws), embedded in pairing codes as local override (`gwl`)
    #[arg(long, global = true)]
    gateway_url: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Run the always-on gateway daemon
    Run,
    /// Generate and print a `reader-pair:v2:...` code (works even while `run` is already running)
    PrintPairCode,
    /// Show gateway EndpointId, XDG data directory, paired devices, and stored books
    Status,
}

fn print_pairing_code(code: &str) {
    println!(
        "\nPairing code (valid for 10 minutes — paste into EbookReader Settings → Sync):\n{code}\n"
    );
}

fn try_acquire_gateway_lock(data_dir: &Path) -> Result<Option<File>> {
    std::fs::create_dir_all(data_dir)
        .with_context(|| format!("Failed to create data dir {}", data_dir.display()))?;
    let lock_path = data_dir.join("gateway.lock");
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("Failed to open lock file {}", lock_path.display()))?;
    match lock_file.try_lock() {
        Ok(()) => Ok(Some(lock_file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => {
            Err(e).with_context(|| format!("Failed to lock {}", lock_path.display()))
        }
    }
}

fn warn_ignored_cli_flags_when_daemon_running(cli: &Cli) {
    if cli.name.is_some()
        || cli.relay_url.is_some()
        || cli.use_n0_relay
        || cli.stun_servers.is_some()
        || cli.ws_addr.is_some()
        || cli.gateway_url.is_some()
    {
        warn!(
            "Using the already-running gateway daemon's active configuration; CLI transport/name flags are ignored"
        );
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .without_time()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("ebookreader_gateway=info")),
        )
        .init();

    let cli = Cli::parse();
    let data_dir = Store::resolve_data_dir(cli.data_dir.as_deref())?;

    match cli.command {
        Commands::Status => {
            let store = Store::open(data_dir, cli.name)?;
            let key = store.load_or_create_secret_key()?;
            let endpoint_id = key.public().to_string();
            let all_devices = store.all_device_ids();
            let active_peers: Vec<String> = all_devices
                .iter()
                .filter(|id| *id != &endpoint_id && store.is_device_active(id))
                .cloned()
                .collect();
            let removed_peers = all_devices
                .iter()
                .filter(|id| *id != &endpoint_id && !store.is_device_active(id))
                .count();
            let all_books = store.all_book_hashes();
            let total_books = all_books
                .iter()
                .filter(|ch| !store.local_book(ch).hidden_locally && !store.book_is_globally_deleted(ch))
                .count();
            let downloaded_books = all_books
                .iter()
                .filter(|ch| {
                    let lb = store.local_book(ch);
                    lb.has_file && !lb.hidden_locally && !store.book_is_globally_deleted(ch)
                })
                .count();
            let themes_count = store.active_themes_count();
            let fonts_count = store.active_fonts_count();
            let gc = store.gc_state();
            let tombstones = store.tombstone_count();

            println!("Data dir:    {}", store.data_dir().display());
            println!("Device name: {}", store.device_name());
            println!("Endpoint ID: {endpoint_id}");
            println!("Group/Gen:   {} (gen {})", if gc.group_id.is_empty() { "unassigned" } else { &gc.group_id }, gc.generation);
            println!("Peers:       {} ({} removed)", active_peers.len(), removed_peers);
            for pid in &active_peers {
                println!("  - {} ({pid})", store.device_name_for(pid));
            }
            println!("Books:       {downloaded_books}/{total_books} downloaded");
            println!("Themes:      {themes_count}  Fonts: {fonts_count}  Tombstones: {tombstones}");
            Ok(())
        }
        Commands::Run => {
            let Some(_lock_file) = try_acquire_gateway_lock(&data_dir)? else {
                bail!(
                    "Another ebookreader-gateway instance is already running for {}",
                    data_dir.display()
                );
            };

            let store = Store::open(data_dir, cli.name)?;
            let data_dir_display = store.data_dir().display().to_string();
            let gw = Gateway::start(
                store,
                cli.relay_url,
                cli.use_n0_relay,
                cli.stun_servers,
                cli.gateway_url,
            )
            .await?;

            info!("Gateway started (sync protocol v{})", crate::model::PROTOCOL_VERSION);
            info!("  Data dir:    {data_dir_display}");
            info!("  Endpoint ID: {}", gw.endpoint_id());
            let relay = gw.relay_url();
            if !relay.is_empty() {
                info!("  Relay URL:   {relay}");
            } else if !gw.iroh_enabled() {
                info!("  Iroh:        disabled (pass --relay-url or --use-n0-relay to enable)");
            }

            if let Some(ref ws_addr) = cli.ws_addr {
                ws_server::start_ws_server(std::sync::Arc::clone(&gw), ws_addr).await?;
            }

            if gw.active_peer_count().await == 0 {
                let code = gw.start_pairing_session().await;
                print_pairing_code(&code);
            }

            shutdown_signal().await;
            info!("Shutting down gateway...");
            gw.close().await;
            Ok(())
        }
        Commands::PrintPairCode => {
            let Some(_lock_file) = try_acquire_gateway_lock(&data_dir)? else {
                warn_ignored_cli_flags_when_daemon_running(&cli);
                // If `run` just started, wait briefly for it to finish initializing `secret.key`
                // and `meta['runtime_transport']` before writing `meta['active_pairing']`.
                for _ in 0..25 {
                    if has_runtime_transport_in_db(&data_dir) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                let code = create_pairing_code_in_db(&data_dir, PAIRING_TTL_MS)?;
                print_pairing_code(&code);
                return Ok(());
            };

            let has_transport = cli.use_n0_relay
                || cli
                    .relay_url
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || cli
                    .ws_addr
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
            if !has_transport {
                bail!(
                    "No running ebookreader-gateway instance found for {}, and no transport flags were provided.\nStart the gateway first with `ebookreader-gateway run ...`, or pass `--ws-addr`, `--relay-url`, or `--use-n0-relay` to accept pairing directly.",
                    data_dir.display()
                );
            }

            let store = Store::open(data_dir, cli.name)?;
            let gw = Gateway::start(
                store,
                cli.relay_url,
                cli.use_n0_relay,
                cli.stun_servers,
                cli.gateway_url,
            )
            .await?;

            if let Some(ref ws_addr) = cli.ws_addr {
                ws_server::start_ws_server(std::sync::Arc::clone(&gw), ws_addr).await?;
            }

            let (code, paired_rx) = gw.start_pairing_session_with_notify().await;
            print_pairing_code(&code);
            println!("Waiting for a device to pair (press Ctrl-C to cancel)...");

            let outcome = tokio::select! {
                res = tokio::time::timeout(Duration::from_millis(PAIRING_TTL_MS), paired_rx) => {
                    match res {
                        Ok(Ok(PairingEvent::Paired { device_id, name })) => {
                            println!("Paired with {name} ({device_id})");
                            // Allow PAIR_ACCEPT to flush cleanly to the newly paired peer before closing
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                                _ = shutdown_signal() => {}
                            }
                            Ok(())
                        }
                        Ok(Ok(PairingEvent::Expired)) | Err(_) => {
                            Err(anyhow::anyhow!("Pairing code expired before any device paired"))
                        }
                        Ok(Ok(PairingEvent::Replaced)) | Ok(Err(_)) => {
                            Err(anyhow::anyhow!("Pairing session ended before any device paired"))
                        }
                    }
                }
                _ = shutdown_signal() => {
                    info!("Cancelled pairing wait.");
                    Ok(())
                }
            };

            gw.close().await;
            outcome
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
