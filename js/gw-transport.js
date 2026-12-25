/**
 * Browser WebSocket transport for Iroh-less Gateway Sync.
 *
 * Implements the same interface as the Iroh WASM `SyncNode` so `SyncManager`
 * can talk directly to `ebookreader-gateway --ws-addr ...` without loading
 * any WASM or connecting to Iroh relays.
 *
 * Binary frame format (big-endian):
 *   0 = GW_HELLO:       [0][jsonUtf8]
 *   1 = RPC_REQ:        [1][reqId:u32][headerLen:u32][headerUtf8][bodyBytes]
 *   2 = RPC_RESP:       [2][reqId:u32][headerLen:u32][headerUtf8][bodyBytes]
 *   3 = RPC_RESP_START: [3][reqId:u32][totalBodyLen:u64][headerLen:u32][headerUtf8]
 *   4 = RPC_RESP_CHUNK: [4][reqId:u32][chunkBytes]
 *   5 = RPC_RESP_END:   [5][reqId:u32]
 */

const FRAME_GW_HELLO = 0
const FRAME_RPC_REQ = 1
const FRAME_RPC_RESP = 2
const FRAME_RPC_RESP_START = 3
const FRAME_RPC_RESP_CHUNK = 4
const FRAME_RPC_RESP_END = 5

const WS_CHUNK_SIZE = 256 * 1024
const RPC_TIMEOUT_MS = 120_000

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

export function normalizeGatewayWsUrl(rawUrl, deviceId) {
    let s = (rawUrl || '').trim()
    if (!s) throw new Error('Gateway address is not configured')
    if (s.startsWith('http://')) {
        s = 'ws://' + s.slice(7)
    } else if (s.startsWith('https://')) {
        s = 'wss://' + s.slice(8)
    } else if (!s.startsWith('ws://') && !s.startsWith('wss://')) {
        const proto = (typeof location !== 'undefined' && location.protocol === 'https:') ? 'wss://' : 'ws://'
        s = proto + s
    }
    const url = new URL(s)
    if (!url.pathname || url.pathname === '/') {
        url.pathname = '/ws'
    }
    if (deviceId) {
        url.searchParams.set('deviceId', deviceId)
    }
    return url.toString()
}

function encodeSingleFrame(kind, reqId, headerJson, bodyBytes) {
    const headerBuf = TEXT_ENCODER.encode(headerJson)
    const body = bodyBytes instanceof Uint8Array
        ? bodyBytes
        : (bodyBytes ? new Uint8Array(bodyBytes) : new Uint8Array(0))
    const out = new Uint8Array(1 + 4 + 4 + headerBuf.byteLength + body.byteLength)
    const view = new DataView(out.buffer)
    out[0] = kind
    view.setUint32(1, reqId >>> 0, false)
    view.setUint32(5, headerBuf.byteLength >>> 0, false)
    out.set(headerBuf, 9)
    if (body.byteLength > 0) out.set(body, 9 + headerBuf.byteLength)
    return out
}

export class GatewayNode {
    constructor(deviceId, gatewayUrl) {
        this._deviceId = deviceId
        this._gatewayUrl = (gatewayUrl || '').trim()
        this._gwEndpointId = ''
        this._gwName = ''
        this._ws = null
        this._closed = false
        this._nextReqId = 1
        this._pending = new Map() // reqId -> { resolve, reject, timer, onProgress, header, total, chunks, received }
        this._connectPromise = null
        this._onIncomingStream = null
        this._onPeerStatus = null
    }

    endpoint_id() {
        return this._deviceId
    }

    relay_url() {
        return this._gatewayUrl
    }

    gateway_endpoint_id() {
        return this._gwEndpointId
    }

    is_connected() {
        return Boolean(this._ws && this._ws.readyState === WebSocket.OPEN && this._gwEndpointId)
    }

    set_on_incoming_stream(cb) {
        this._onIncomingStream = cb
    }

    set_on_peer_status(cb) {
        this._onPeerStatus = cb
    }

    async _ensureConnected(timeoutMs = 10_000) {
        if (this._closed) throw new Error('Gateway node is closed')
        if (this.is_connected()) return this._gatewayUrl
        if (this._connectPromise) return this._connectPromise

        this._connectPromise = new Promise((resolve, reject) => {
            let wsUrl
            try {
                wsUrl = normalizeGatewayWsUrl(this._gatewayUrl, this._deviceId)
            } catch (err) {
                reject(err)
                return
            }

            let settled = false
            const done = (ok, val) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                if (ok) resolve(val)
                else reject(val)
            }

            const timer = setTimeout(() => {
                try { ws.close() } catch { /* ignore */ }
                done(false, new Error('Timed out connecting to gateway'))
            }, timeoutMs)

            const ws = new WebSocket(wsUrl)
            ws.binaryType = 'arraybuffer'
            this._ws = ws

            ws.onmessage = event => {
                if (!(event.data instanceof ArrayBuffer)) return
                const data = new Uint8Array(event.data)
                if (data.byteLength < 1) return
                const kind = data[0]

                if (kind === FRAME_GW_HELLO) {
                    try {
                        const info = JSON.parse(TEXT_DECODER.decode(data.subarray(1)))
                        this._gwEndpointId = info.endpointId || ''
                        this._gwName = info.name || 'Gateway'
                        if (this._gwEndpointId) {
                            this._onPeerStatus?.(this._gwEndpointId, true)
                        }
                        done(true, this._gatewayUrl)
                    } catch (err) {
                        done(false, err)
                    }
                    return
                }

                this._handleFrame(data)
            }

            ws.onerror = () => {
                done(false, new Error('Gateway WebSocket connection failed'))
            }

            ws.onclose = () => {
                const prevGwId = this._gwEndpointId
                if (this._ws === ws) this._ws = null
                this._failAllPending(new Error('Gateway WebSocket closed'))
                if (prevGwId) {
                    this._onPeerStatus?.(prevGwId, false)
                }
                done(false, new Error('Gateway WebSocket closed before handshake'))
            }
        }).finally(() => {
            this._connectPromise = null
        })

        return this._connectPromise
    }

    async wait_online(timeoutMs = 10_000) {
        try {
            return await this._ensureConnected(timeoutMs)
        } catch {
            return null
        }
    }

    _handleFrame(data) {
        if (data.byteLength < 5) return
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
        const kind = data[0]
        const reqId = view.getUint32(1, false)

        if (kind === FRAME_RPC_REQ) {
            if (data.byteLength < 9) return
            const headerLen = view.getUint32(5, false)
            if (data.byteLength < 9 + headerLen) return
            const headerJson = TEXT_DECODER.decode(data.subarray(9, 9 + headerLen))
            const body = data.subarray(9 + headerLen)
            const responder = {
                reply: async (respHeaderJson, respBodyBytes) => {
                    await this._sendReply(reqId, respHeaderJson, respBodyBytes)
                },
            }
            this._onIncomingStream?.(this._gwEndpointId, headerJson, body, responder)
            return
        }

        const p = this._pending.get(reqId)
        if (!p) return

        if (kind === FRAME_RPC_RESP) {
            if (data.byteLength < 9) return
            const headerLen = view.getUint32(5, false)
            if (data.byteLength < 9 + headerLen) return
            const header = TEXT_DECODER.decode(data.subarray(9, 9 + headerLen))
            const body = data.slice(9 + headerLen)
            this._pending.delete(reqId)
            clearTimeout(p.timer)
            if (p.onProgress && body.byteLength > 0) {
                try { p.onProgress(body.byteLength, body.byteLength) } catch { /* ignore */ }
            }
            p.resolve({ header, body })
            return
        }

        if (kind === FRAME_RPC_RESP_START) {
            if (data.byteLength < 17) return
            const totalHi = view.getUint32(5, false)
            const totalLo = view.getUint32(9, false)
            const total = totalHi * 0x100000000 + totalLo
            const headerLen = view.getUint32(13, false)
            if (data.byteLength < 17 + headerLen) return
            p.header = TEXT_DECODER.decode(data.subarray(17, 17 + headerLen))
            p.total = total
            p.chunks = []
            p.received = 0
            if (p.onProgress) {
                try { p.onProgress(0, total) } catch { /* ignore */ }
            }
            return
        }

        if (kind === FRAME_RPC_RESP_CHUNK) {
            const chunk = data.slice(5)
            p.chunks.push(chunk)
            p.received += chunk.byteLength
            if (p.onProgress) {
                try { p.onProgress(p.received, p.total || p.received) } catch { /* ignore */ }
            }
            return
        }

        if (kind === FRAME_RPC_RESP_END) {
            this._pending.delete(reqId)
            clearTimeout(p.timer)
            const out = new Uint8Array(p.received)
            let off = 0
            for (const c of p.chunks) {
                out.set(c, off)
                off += c.byteLength
            }
            p.resolve({ header: p.header || '{}', body: out })
        }
    }

    async _sendReply(reqId, headerJson, bodyBytes) {
        if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return
        const body = bodyBytes instanceof Uint8Array
            ? bodyBytes
            : (bodyBytes ? new Uint8Array(bodyBytes) : new Uint8Array(0))

        if (body.byteLength <= WS_CHUNK_SIZE) {
            this._ws.send(encodeSingleFrame(FRAME_RPC_RESP, reqId, headerJson, body))
            return
        }

        const headerBuf = TEXT_ENCODER.encode(headerJson)
        const startFrame = new Uint8Array(1 + 4 + 8 + 4 + headerBuf.byteLength)
        const sv = new DataView(startFrame.buffer)
        startFrame[0] = FRAME_RPC_RESP_START
        sv.setUint32(1, reqId >>> 0, false)
        sv.setUint32(5, Math.floor(body.byteLength / 0x100000000) >>> 0, false)
        sv.setUint32(9, (body.byteLength >>> 0), false)
        sv.setUint32(13, headerBuf.byteLength >>> 0, false)
        startFrame.set(headerBuf, 17)
        this._ws.send(startFrame)

        for (let offset = 0; offset < body.byteLength; offset += WS_CHUNK_SIZE) {
            const end = Math.min(offset + WS_CHUNK_SIZE, body.byteLength)
            const slice = body.subarray(offset, end)
            const chunkFrame = new Uint8Array(5 + slice.byteLength)
            const cv = new DataView(chunkFrame.buffer)
            chunkFrame[0] = FRAME_RPC_RESP_CHUNK
            cv.setUint32(1, reqId >>> 0, false)
            chunkFrame.set(slice, 5)
            this._ws.send(chunkFrame)
        }

        const endFrame = new Uint8Array(5)
        const ev = new DataView(endFrame.buffer)
        endFrame[0] = FRAME_RPC_RESP_END
        ev.setUint32(1, reqId >>> 0, false)
        this._ws.send(endFrame)
    }

    async _rpcInternal(headerJson, bodyBytes, onProgress = null) {
        await this._ensureConnected(10_000)
        if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
            throw new Error('Gateway WebSocket is not connected')
        }
        const reqId = this._nextReqId++
        if (this._nextReqId > 0x7fffffff) this._nextReqId = 1

        const frame = encodeSingleFrame(FRAME_RPC_REQ, reqId, headerJson, bodyBytes)
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this._pending.delete(reqId)
                reject(new Error('Gateway RPC timed out'))
            }, RPC_TIMEOUT_MS)

            this._pending.set(reqId, {
                resolve,
                reject,
                timer,
                onProgress,
                header: '',
                total: 0,
                chunks: [],
                received: 0,
            })

            try {
                this._ws.send(frame)
            } catch (err) {
                clearTimeout(timer)
                this._pending.delete(reqId)
                reject(err)
            }
        })
    }

    async send_rpc(_peerId, _relayHint, headerJson, bodyBytes) {
        return this._rpcInternal(headerJson, bodyBytes, null)
    }

    async download_blob(_peerId, _relayHint, headerJson, onProgress) {
        return this._rpcInternal(headerJson, null, onProgress)
    }

    disconnect_peer(peerId) {
        if (!peerId || peerId === this._gwEndpointId) {
            try { this._ws?.close() } catch { /* ignore */ }
        }
    }

    _failAllPending(err) {
        for (const [, p] of this._pending) {
            clearTimeout(p.timer)
            p.reject(err)
        }
        this._pending.clear()
    }

    async close() {
        this._closed = true
        this._failAllPending(new Error('Gateway node closed'))
        if (this._ws) {
            const ws = this._ws
            this._ws = null
            try { ws.close() } catch { /* ignore */ }
        }
        if (this._gwEndpointId) {
            this._onPeerStatus?.(this._gwEndpointId, false)
        }
    }
}
