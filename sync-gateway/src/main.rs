mod gateway;
mod migrations;
mod model;
mod storage;
mod webrtc_transfer;
mod wire;
mod ws_server;

use std::fs::{OpenOptions, TryLockError};
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use tracing::info;
use tracing_subscriber::EnvFilter;

use crate::gateway::Gateway;
use crate::storage::Store;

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
    Run {
        /// Pair with an existing device using a `reader-pair:v2:...` code on startup
        #[arg(long)]
        pair: Option<String>,

        /// Generate and print a `reader-pair:v2:...` code on startup
        #[arg(long)]
        print_pair_code: bool,
    },
    /// Show gateway EndpointId, XDG data directory, paired devices, and stored books
    Status,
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
    let store = Store::open(data_dir, cli.name)?;

    match cli.command {
        Commands::Status => {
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
        Commands::Run {
            pair: pair_code,
            print_pair_code,
        } => {
            let lock_path = store.data_dir().join("gateway.lock");
            let _lock_file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&lock_path)
                .with_context(|| format!("Failed to open lock file {}", lock_path.display()))?;
            match _lock_file.try_lock() {
                Ok(()) => {}
                Err(TryLockError::WouldBlock) => {
                    bail!(
                        "Another ebookreader-gateway instance is already running for {}",
                        store.data_dir().display()
                    );
                }
                Err(TryLockError::Error(e)) => {
                    return Err(e)
                        .with_context(|| format!("Failed to lock {}", lock_path.display()));
                }
            }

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

            if let Some(code) = pair_code {
                gw.pair_with_code(&code).await?;
            }

            if print_pair_code || gw.active_peer_count().await == 0 {
                let code = gw.start_pairing_session().await;
                println!("\nPairing code (valid for 10 minutes — paste into EbookReader Settings → Sync):\n{code}\n");
            }

            shutdown_signal().await;
            info!("Shutting down gateway...");
            gw.close().await;
            Ok(())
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
