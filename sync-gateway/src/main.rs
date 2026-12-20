mod gateway;
mod model;
mod storage;
mod wire;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};
use tracing::info;
use tracing_subscriber::EnvFilter;

use crate::gateway::Gateway;
use crate::storage::Store;

#[derive(Parser, Debug)]
#[command(
    name = "ebookreader-gateway",
    about = "Always-on Iroh sync gateway for EbookReader (auto-downloads books & honors delete requests)"
)]
struct Cli {
    /// Override XDG data directory (default: $XDG_DATA_HOME/ebookreader-gateway)
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,

    /// Device name advertised to paired peers
    #[arg(long, global = true)]
    name: Option<String>,

    /// Custom Iroh relay URL (uses n0 default relays if omitted)
    #[arg(long, global = true)]
    relay_url: Option<String>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Run the always-on gateway daemon (default)
    Run {
        /// Pair with an existing device using a `reader-pair:v1:...` code on startup
        #[arg(long)]
        pair: Option<String>,

        /// Generate and print a `reader-pair:v1:...` code on startup
        #[arg(long)]
        print_pair_code: bool,
    },
    /// Show gateway EndpointId, XDG data directory, paired peers, and stored books
    Status,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("ebookreader_gateway=info")),
        )
        .init();

    let cli = Cli::parse();
    let data_dir = Store::resolve_data_dir(cli.data_dir.as_deref())?;
    let store = Store::open(data_dir, cli.name)?;

    match cli.command {
        Some(Commands::Status) => {
            let key = store.load_or_create_secret_key()?;
            let endpoint_id = key.public().to_string();
            let active_peers: Vec<_> = store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active())
                .collect();
            let total_books = store
                .state()
                .books
                .values()
                .filter(|b| !b.hidden_locally)
                .count();
            let downloaded_books = store
                .state()
                .books
                .values()
                .filter(|b| b.has_file && !b.hidden_locally)
                .count();

            println!("Data dir:    {}", store.data_dir().display());
            println!("Device name: {}", store.device_name());
            println!("Endpoint ID: {endpoint_id}");
            println!("Peers:       {}", active_peers.len());
            for p in active_peers {
                println!("  - {} ({})", p.name, p.endpoint_id);
            }
            println!("Books:       {downloaded_books}/{total_books} downloaded");
            Ok(())
        }
        command => {
            let (pair_code, print_pair_code) = match command {
                Some(Commands::Run {
                    pair,
                    print_pair_code,
                }) => (pair, print_pair_code),
                _ => (None, false),
            };

            let data_dir_display = store.data_dir().display().to_string();
            let gw = Gateway::start(store, cli.relay_url).await?;

            info!("Gateway started");
            info!("  Data dir:    {data_dir_display}");
            info!("  Endpoint ID: {}", gw.endpoint_id());
            let relay = gw.relay_url();
            if !relay.is_empty() {
                info!("  Relay URL:   {relay}");
            }

            if let Some(code) = pair_code {
                gw.pair_with_code(&code).await?;
            }

            if print_pair_code || gw.active_peer_count().await == 0 {
                let code = gw.start_pairing_session().await;
                println!("\nPairing code (valid for 10 minutes — paste into EbookReader Settings → Sync):\n{code}\n");
            }

            gw.sync_all_peers().await;

            // Wait for Ctrl+C / SIGTERM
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
