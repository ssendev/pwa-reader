use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use bytes::Bytes;
use tokio::sync::Notify;
use tracing::warn;
use webrtc::api::APIBuilder;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

const CHUNK_SIZE: usize = 64 * 1024;
const HIGH_WATER: usize = 512 * 1024;
const LOW_WATER: usize = 256 * 1024;

fn build_ice_servers(stun_servers: Option<&str>) -> Vec<RTCIceServer> {
    let raw = stun_servers.unwrap_or("").trim();
    if raw.is_empty() {
        return vec![RTCIceServer {
            urls: vec![
                "stun:stun.l.google.com:19302".to_owned(),
                "stun:stun.cloudflare.com:3478".to_owned(),
            ],
            ..Default::default()
        }];
    }
    if raw.eq_ignore_ascii_case("none") {
        return vec![];
    }
    let urls: Vec<String> = raw
        .split(|c: char| c == ',' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if urls.is_empty() {
        vec![]
    } else {
        vec![RTCIceServer {
            urls,
            ..Default::default()
        }]
    }
}

pub async fn serve_book_over_webrtc(
    offer_sdp: String,
    data: Vec<u8>,
    stun_servers: Option<&str>,
) -> Result<String> {
    let api = APIBuilder::new().build();
    let config = RTCConfiguration {
        ice_servers: build_ice_servers(stun_servers),
        ..Default::default()
    };

    let pc = Arc::new(
        api.new_peer_connection(config)
            .await
            .context("Failed to create RTCPeerConnection")?,
    );

    let data = Arc::new(data);
    let pc_for_dc = Arc::clone(&pc);
    pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
        let data = Arc::clone(&data);
        let pc_close = Arc::clone(&pc_for_dc);
        Box::pin(async move {
            let dc_open = Arc::clone(&dc);
            let low_notify = Arc::new(Notify::new());
            let low_notify_cb = Arc::clone(&low_notify);
            dc.set_buffered_amount_low_threshold(LOW_WATER).await;
            dc.on_buffered_amount_low(Box::new(move || {
                low_notify_cb.notify_one();
                Box::pin(async {})
            }))
            .await;

            dc.on_open(Box::new(move || {
                let dc = Arc::clone(&dc_open);
                let data = Arc::clone(&data);
                let low_notify = Arc::clone(&low_notify);
                let pc_close = Arc::clone(&pc_close);
                Box::pin(async move {
                    tokio::spawn(async move {
                        let mut pos = 0;
                        while pos < data.len() {
                            while dc.buffered_amount().await > HIGH_WATER {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(5),
                                    low_notify.notified(),
                                )
                                .await;
                            }
                            let end = (pos + CHUNK_SIZE).min(data.len());
                            let chunk = Bytes::copy_from_slice(&data[pos..end]);
                            if let Err(err) = dc.send(&chunk).await {
                                warn!("WebRTC data channel send error: {err}");
                                break;
                            }
                            pos = end;
                        }
                        // Wait briefly for SCTP buffer to drain before closing
                        for _ in 0..80 {
                            if dc.buffered_amount().await == 0 {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        let _ = dc.close().await;
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        let _ = pc_close.close().await;
                    });
                })
            }));
        })
    }));

    // Auto-cleanup if the peer never connects
    let pc_timeout = Arc::clone(&pc);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        if pc_timeout.connection_state() != RTCPeerConnectionState::Connected {
            let _ = pc_timeout.close().await;
        }
    });

    let offer = RTCSessionDescription::offer(offer_sdp).context("Invalid SDP offer")?;
    pc.set_remote_description(offer)
        .await
        .context("Failed to set remote SDP offer")?;

    let answer = pc
        .create_answer(None)
        .await
        .context("Failed to create SDP answer")?;

    let mut gather_complete = pc.gathering_complete_promise().await;
    pc.set_local_description(answer)
        .await
        .context("Failed to set local SDP answer")?;

    let _ = tokio::time::timeout(Duration::from_millis(1500), gather_complete.recv()).await;

    let local = pc
        .local_description()
        .await
        .context("Missing local SDP after ICE gathering")?;
    Ok(local.sdp)
}
