use anyhow::{Result, bail};
use iroh::endpoint::{RecvStream, SendStream};

pub const ALPN: &[u8] = b"/ebookreader/sync/1";
pub const MAX_HEADER_BYTES: usize = 2 * 1024 * 1024; // 2 MiB JSON header cap
pub const MAX_RPC_BODY_BYTES: usize = 32 * 1024 * 1024; // 32 MiB RPC body cap
pub const MAX_BLOB_BYTES: usize = 512 * 1024 * 1024; // 512 MiB book file cap
const CHUNK_SIZE: usize = 64 * 1024;

pub async fn write_frame(send: &mut SendStream, header_json: &str, body: &[u8]) -> Result<()> {
    let header_bytes = header_json.as_bytes();
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| anyhow::anyhow!("header too large"))?;
    let body_len = u64::try_from(body.len())
        .map_err(|_| anyhow::anyhow!("body too large"))?;

    send.write_all(&header_len.to_be_bytes()).await?;
    send.write_all(header_bytes).await?;
    send.write_all(&body_len.to_be_bytes()).await?;

    let mut offset = 0;
    while offset < body.len() {
        let end = (offset + CHUNK_SIZE).min(body.len());
        send.write_all(&body[offset..end]).await?;
        offset = end;
    }

    send.finish()?;
    Ok(())
}

pub async fn read_header_and_len(recv: &mut RecvStream) -> Result<(String, usize)> {
    let mut header_len_buf = [0u8; 4];
    recv.read_exact(&mut header_len_buf).await?;
    let header_len = u32::from_be_bytes(header_len_buf) as usize;
    if header_len > MAX_HEADER_BYTES {
        bail!("header too large: {header_len}");
    }

    let mut header_bytes = vec![0u8; header_len];
    if header_len > 0 {
        recv.read_exact(&mut header_bytes).await?;
    }
    let header_json = String::from_utf8(header_bytes)?;

    let mut body_len_buf = [0u8; 8];
    recv.read_exact(&mut body_len_buf).await?;
    let body_len_u64 = u64::from_be_bytes(body_len_buf);
    let body_len = usize::try_from(body_len_u64)
        .map_err(|_| anyhow::anyhow!("body length exceeds platform usize"))?;

    Ok((header_json, body_len))
}

pub async fn read_body_exact(
    recv: &mut RecvStream,
    body_len: usize,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    if body_len > max_bytes {
        bail!("body too large: {body_len} > {max_bytes}");
    }
    let mut out = vec![0u8; body_len];
    let mut read_total = 0usize;

    while read_total < body_len {
        let end = (read_total + CHUNK_SIZE).min(body_len);
        match recv.read(&mut out[read_total..end]).await? {
            Some(0) => continue,
            Some(n) => read_total += n,
            None => bail!("unexpected EOF after {read_total} of {body_len} bytes"),
        }
    }
    Ok(out)
}
