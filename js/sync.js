import {
    getAllBookRecords,
    getBook,
    getBookByContentHash,
    saveBook,
    updateBookProgress,
    deleteBook,
    getSyncSettings,
    saveSyncSettings,
    getAllPeers,
    getAllPeerRecords,
    getPeer,
    getPeerRecord,
    savePeer,
} from './db.js'
import {
    sha256Hex,
    ensureBookSyncFields,
    mergeRemoteBookState,
    buildBookDigest,
    peerNeedsBookDelta,
    serializeBookForSync,
    deleteProposalKey,
    canPurgeDeletedBook,
    updateLocalDeviceProfile,
} from './sync-model.js'

const PAIRING_PREFIX = 'reader-pair:v1:'
const PAIRING_TTL_MS = 5 * 60 * 1000
const RECONNECT_INTERVAL_MS = 60 * 60 * 1000
const PROGRESS_DEBOUNCE_MS = 3_000

let wasmModulePromise = null
async function loadWasmModule() {
    if (!wasmModulePromise) {
        wasmModulePromise = (async () => {
            const mod = await import('../sync-wasm/pkg/ebookreader_sync_wasm.js')
            await mod.default()
            return mod
        })()
    }
    return wasmModulePromise
}

function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes)
}

function randomSecretBase64Url(len = 16) {
    const buf = new Uint8Array(len)
    crypto.getRandomValues(buf)
    let bin = ''
    for (const b of buf) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

export function isOnMobileData() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
    if (!conn) return false
    if (conn.type === 'cellular') return true
    if (conn.saveData) return true
    return false
}

export function guessDefaultDeviceName() {
    const ua = navigator.userAgent || ''
    let os = 'Device'
    if (/Android/i.test(ua)) os = 'Android'
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS'
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
    else if (/Windows/i.test(ua)) os = 'Windows'
    else if (/Linux/i.test(ua)) os = 'Linux'

    let browser = 'Browser'
    if (/Edg\//i.test(ua)) browser = 'Edge'
    else if (/Firefox\//i.test(ua)) browser = 'Firefox'
    else if (/Chrome\//i.test(ua)) browser = 'Chrome'
    else if (/Safari\//i.test(ua)) browser = 'Safari'

    return `${os} · ${browser}`
}

export function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B'
    const units = ['B', 'KB', 'MB', 'GB']
    let idx = 0
    let val = bytes
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024
        idx++
    }
    return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

export function formatRelativeTime(ts) {
    if (!ts) return 'never'
    const diff = Date.now() - ts
    if (diff < 60_000) return 'just now'
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`
    return new Date(ts).toLocaleDateString()
}

export function parsePairingCode(raw) {
    const trimmed = (raw || '').replace(/\s+/g, '')
    if (!trimmed.startsWith(PAIRING_PREFIX)) {
        throw new Error('Invalid sync code format')
    }
    let parsed
    try {
        parsed = JSON.parse(fromBase64Url(trimmed.slice(PAIRING_PREFIX.length)))
    } catch {
        throw new Error('Could not decode sync code')
    }
    if (!parsed || parsed.v !== 1 || !parsed.id || !parsed.s) {
        throw new Error('Incomplete sync code')
    }
    return {
        endpointId: String(parsed.id),
        relayUrl: parsed.r ? String(parsed.r) : '',
        secret: String(parsed.s),
        deviceName: parsed.n ? String(parsed.n) : 'Peer Device',
        isGateway: Boolean(parsed.g),
    }
}

function bytesToDataUrl(bytes, mimeType) {
    return new Promise((resolve, reject) => {
        const blob = new Blob([bytes], { type: mimeType || 'image/jpeg' })
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
    })
}

async function dataUrlToBytes(dataUrl) {
    const res = await fetch(dataUrl)
    const buf = await res.arrayBuffer()
    return { bytes: new Uint8Array(buf), mimeType: res.headers.get('content-type') || 'image/jpeg' }
}

/**
 * Compress a cover data URL into a lightweight thumbnail (~20-60 KB) for fast
 * automatic cover syncing.
 */
export async function compressCoverForSync(coverDataUrl) {
    if (!coverDataUrl || !coverDataUrl.startsWith('data:image/')) return null
    try {
        const img = new Image()
        await new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = reject
            img.src = coverDataUrl
        })
        const maxH = 480
        const scale = img.naturalHeight > maxH ? maxH / img.naturalHeight : 1
        const w = Math.max(1, Math.round(img.naturalWidth * scale))
        const h = Math.max(1, Math.round(img.naturalHeight * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, h)

        const blob = await new Promise(resolve => {
            canvas.toBlob(b => {
                if (b && b.size > 0) resolve(b)
                else canvas.toBlob(resolve, 'image/jpeg', 0.82)
            }, 'image/webp', 0.82)
        })
        if (!blob) throw new Error('toBlob returned null')
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const hash = await sha256Hex(bytes)
        return { bytes, mimeType: blob.type || 'image/jpeg', hash }
    } catch {
        try {
            const { bytes, mimeType } = await dataUrlToBytes(coverDataUrl)
            const hash = await sha256Hex(bytes)
            return { bytes, mimeType, hash }
        } catch {
            return null
        }
    }
}

export class SyncManager {
    settings = null
    node = null
    status = 'disabled' // disabled | starting | online | offline | error
    lastError = ''
    endpointId = ''
    relayUrl = ''
    onlinePeers = new Set()
    peerAvailableFiles = new Map() // endpointId -> Set<contentHash>
    activePairing = null // { secret, expiresAt, code }
    syncingPeers = new Set()
    activeDownloads = 0
    activeUploads = 0
    activeTransfers = new Map() // id -> { id, direction, title, peerName, received, total }
    partialDownloads = new Map() // contentHash -> Uint8Array
    _transferSeq = 0
    _lastTransferEmit = 0
    pushTimers = new Map() // bookId -> timeoutId
    reconnectTimer = null
    callbacks = {}
    _pendingProposals = new Map() // key -> proposal
    _localChangeSeq = 0
    _unsyncedBookSeq = new Map() // bookId -> latest local change seq not yet covered by a single peer
    _peerAckedSeq = new Map() // peerId -> Map<bookId, seq>

    constructor(callbacks = {}) {
        this.callbacks = callbacks
    }

    async init() {
        this.settings = await getSyncSettings()
        let dirty = false
        if (!this.settings.deviceName) {
            this.settings.deviceName = guessDefaultDeviceName()
            dirty = true
        }
        if (!Array.isArray(this.settings.secretKey) || this.settings.secretKey.length !== 32) {
            const bytes = new Uint8Array(32)
            crypto.getRandomValues(bytes)
            this.settings.secretKey = Array.from(bytes)
            dirty = true
        }
        if (!this.settings.syncMode) {
            this.settings.syncMode = this.settings.enabled ? 'on' : 'off'
            dirty = true
        }
        if (!this.settings.uploadMode) {
            this.settings.uploadMode = 'on'
            dirty = true
        }
        if (dirty) await saveSyncSettings(this.settings)

        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
        conn?.addEventListener?.('change', () => {
            this._applyNetworkPolicy().catch(() => {})
        })

        window.addEventListener('online', () => {
            if (this.canSyncNow()) this.syncAllPeers()
        })
        document.addEventListener('visibilitychange', () => {
            if (!this.canSyncNow()) return
            if (document.visibilityState === 'visible') {
                this.syncAllPeers()
            } else {
                this.flushPendingPushes()
            }
        })

        await this._applyNetworkPolicy()
    }

    get deviceId() {
        return this.endpointId || ''
    }

    get deviceName() {
        return this.settings?.deviceName || 'This device'
    }

    get deviceColor() {
        return this.settings?.deviceColor || ''
    }

    get syncMode() {
        return this.settings?.syncMode || (this.settings?.enabled ? 'on' : 'off')
    }

    get uploadMode() {
        return this.settings?.uploadMode || 'on'
    }

    get isEnabled() {
        return this.syncMode !== 'off'
    }

    canSyncNow() {
        if (this.syncMode === 'off') return false
        if (this.syncMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    canUploadNow() {
        if (this.uploadMode === 'off') return false
        if (this.uploadMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    async _applyNetworkPolicy() {
        if (this.syncMode === 'off') {
            if (this.node) await this.stop()
            else this._setStatus('disabled')
            return
        }
        if (!this.canSyncNow()) {
            if (this.node) await this.stop()
            this._setStatus('paused-mobile')
            return
        }
        if (!this.node) {
            await this.start()
        } else {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    _setStatus(status, error = '') {
        this.status = status
        this.lastError = error
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    getActiveTransfers() {
        return Array.from(this.activeTransfers.values())
    }

    _emitTransfers(force = false) {
        const now = Date.now()
        if (!force && now - this._lastTransferEmit < 120) return
        this._lastTransferEmit = now
        this.callbacks.onTransfersChange?.(this.getActiveTransfers())
    }

    getStatusSnapshot() {
        return {
            enabled: this.isEnabled,
            syncMode: this.syncMode,
            uploadMode: this.uploadMode,
            status: this.status,
            error: this.lastError,
            endpointId: this.endpointId,
            relayUrl: this.relayUrl,
            deviceName: this.deviceName,
            deviceColor: this.deviceColor,
            onlineCount: this.onlinePeers.size,
            syncing: this.syncingPeers.size > 0,
            downloading: this.activeDownloads > 0,
            uploading: this.activeUploads > 0,
            hasUnsyncedLocal: this._unsyncedBookSeq.size > 0 || this.pushTimers.size > 0,
        }
    }

    async setEnabled(enabled) {
        await this.setSyncMode(enabled ? 'on' : 'off')
    }

    async setSyncMode(mode) {
        const normalized = (mode === 'wifi' || mode === 'on') ? mode : 'off'
        this.settings = { ...this.settings, syncMode: normalized, enabled: normalized !== 'off' }
        await saveSyncSettings(this.settings)
        await this._applyNetworkPolicy()
    }

    async setUploadMode(mode) {
        const normalized = (mode === 'off' || mode === 'wifi') ? mode : 'on'
        this.settings = { ...this.settings, uploadMode: normalized }
        await saveSyncSettings(this.settings)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.node) {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    async updateConfig({ deviceName, deviceColor, relayUrl }) {
        const relayChanged = relayUrl !== undefined && relayUrl.trim() !== (this.settings.relayUrl || '').trim()
        const nameChanged = deviceName !== undefined && deviceName.trim() !== (this.settings.deviceName || '').trim()
        const colorChanged = deviceColor !== undefined && deviceColor.trim() !== (this.settings.deviceColor || '').trim()
        this.settings = {
            ...this.settings,
            ...(deviceName !== undefined ? { deviceName: deviceName.trim() || guessDefaultDeviceName() } : {}),
            ...(deviceColor !== undefined ? { deviceColor: deviceColor.trim() } : {}),
            ...(relayUrl !== undefined ? { relayUrl: relayUrl.trim() } : {}),
        }
        await saveSyncSettings(this.settings)

        if ((nameChanged || colorChanged) && this.deviceId) {
            const books = await getAllBookRecords()
            const now = Date.now()
            for (const book of books) {
                if (!book?.deviceStates?.[this.deviceId]) continue
                const updated = await updateBookProgress(book.id, existing =>
                    updateLocalDeviceProfile(existing, {
                        deviceId: this.deviceId,
                        deviceName: this.deviceName,
                        deviceColor: this.deviceColor,
                        now,
                    }) || existing
                )
                if (updated) this.notifyLocalBookChanged(book.id, { immediate: true })
            }
            this.callbacks.onLibraryChanged?.()
        }

        if (relayChanged && this.settings.enabled) {
            await this.stop()
            await this.start()
        } else if ((nameChanged || colorChanged) && this.node) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this.syncAllPeers()
        } else {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    async start() {
        if (this.node) return
        this._setStatus('starting')
        try {
            const mod = await loadWasmModule()
            const secretBytes = new Uint8Array(this.settings.secretKey)
            const customRelay = this.settings.relayUrl?.trim() || null
            const node = await mod.SyncNode.create(secretBytes, customRelay)
            this.node = node
            this.endpointId = node.endpoint_id()

            node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                    console.warn('Incoming sync stream error:', err)
                })
            })
            node.set_on_peer_status((peerId, online) => {
                if (online) {
                    this.onlinePeers.add(peerId)
                } else {
                    this.onlinePeers.delete(peerId)
                }
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            })

            // Index existing books (SHA-256 contentHash + coverHash) in background
            await this.ensureLocalBooksIndexed()

            // Wait for relay connection (bounded timeout so UI doesn't stall offline)
            const relay = await Promise.race([
                node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 10_000)),
            ])
            this.relayUrl = relay || node.relay_url() || this.settings.relayUrl || ''
            this._setStatus(this.relayUrl ? 'online' : 'offline')

            this._startReconnectLoop()
            this.syncAllPeers()
        } catch (err) {
            console.error('Failed to start Iroh sync node:', err)
            this._setStatus('error', err?.message || String(err))
        }
    }

    async stop() {
        this.cancelPairingSession()
        if (this.reconnectTimer) {
            clearInterval(this.reconnectTimer)
            this.reconnectTimer = null
        }
        for (const timer of this.pushTimers.values()) clearTimeout(timer)
        this.pushTimers.clear()
        this.onlinePeers.clear()
        this.peerAvailableFiles.clear()
        this.syncingPeers.clear()

        if (this.node) {
            const n = this.node
            this.node = null
            try {
                await n.close()
            } catch { /* ignore */ }
        }
        this.relayUrl = ''
        this._setStatus('disabled')
    }

    _startReconnectLoop() {
        if (this.reconnectTimer) clearInterval(this.reconnectTimer)
        this.reconnectTimer = setInterval(() => {
            if (!this.node || document.visibilityState !== 'visible') return
            const r = this.node.relay_url()
            if (r && r !== this.relayUrl) {
                this.relayUrl = r
                this._setStatus('online')
            }
            this.syncAllPeers({ onlyOffline: true })
        }, RECONNECT_INTERVAL_MS)
    }

    /**
     * Ensure every existing book with a local file has a SHA-256 `contentHash`,
     * `coverHash`, and initial `deviceStates[myDeviceId]`.
     */
    async ensureLocalBooksIndexed() {
        const books = await getAllBookRecords()
        let updatedAny = false
        for (const book of books) {
            let patch = null
            const updates = {}

            if (!book.contentHash && book.fileBlob) {
                try {
                    const buf = await book.fileBlob.arrayBuffer()
                    updates.contentHash = await sha256Hex(buf)
                    updates.fileSize = book.fileBlob.size
                    updates.mimeType = book.fileBlob.type || ''
                    updates.hasFile = true
                    patch = true
                } catch (err) {
                    console.warn('Could not hash book:', book.title, err)
                }
            }

            if (book.coverDataUrl && !book.coverHash) {
                const compressed = await compressCoverForSync(book.coverDataUrl)
                if (compressed) {
                    updates.coverHash = compressed.hash
                    updates.coverUpdatedAt = book.coverUpdatedAt || book.addedAt || Date.now()
                    patch = true
                }
            }

            const hasOnlyLegacyLocalState = book.activeSource?.type !== 'synced'
                && (Object.keys(book.deviceStates || {}).length === 0 || Boolean(book.deviceStates?.local))
            if (this.endpointId && book.lastCfi && !book.deviceStates?.[this.endpointId] && hasOnlyLegacyLocalState) {
                const seeded = ensureBookSyncFields({ ...book, ...updates }, {
                    deviceId: this.endpointId,
                    deviceName: this.deviceName,
                })
                Object.assign(updates, {
                    deviceStates: seeded.deviceStates,
                    activeHlc: seeded.activeHlc,
                    activeSource: seeded.activeSource,
                    metaUpdatedAt: seeded.metaUpdatedAt,
                    completedUpdatedAt: seeded.completedUpdatedAt,
                    positionHistory: seeded.positionHistory,
                    bookmarkTombstones: seeded.bookmarkTombstones,
                    dismissedDeleteProposals: seeded.dismissedDeleteProposals,
                    hasFile: seeded.hasFile,
                })
                patch = true
            }

            if (patch) {
                await updateBookProgress(book.id, updates)
                updatedAny = true
            }
        }
        if (updatedAny) this.callbacks.onLibraryChanged?.()
    }

    /**
     * Compute contentHash and coverHash when importing a new book file.
     */
    async prepareNewBookMetadata(file, coverDataUrl) {
        const buf = await file.arrayBuffer()
        const contentHash = await sha256Hex(buf)
        let coverHash = null
        let coverUpdatedAt = 0
        if (coverDataUrl) {
            const compressed = await compressCoverForSync(coverDataUrl)
            if (compressed) {
                coverHash = compressed.hash
                coverUpdatedAt = Date.now()
            }
        }
        return {
            contentHash,
            fileSize: file.size,
            mimeType: file.type || '',
            coverHash,
            coverUpdatedAt,
        }
    }

    // -------------------------------------------------------------------------
    // Pairing
    // -------------------------------------------------------------------------

    async startPairingSession() {
        if (!this.settings.enabled) {
            await this.setEnabled(true)
        } else if (!this.node) {
            await this.start()
        }
        if (!this.node) {
            throw new Error(this.lastError || 'Sync node could not start')
        }
        if (!this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) this._setStatus('online')
        }

        const secret = randomSecretBase64Url(16)
        const expiresAt = Date.now() + PAIRING_TTL_MS
        const payload = {
            v: 1,
            id: this.endpointId,
            r: this.relayUrl || '',
            s: secret,
            n: this.deviceName,
        }
        const code = PAIRING_PREFIX + toBase64Url(JSON.stringify(payload))
        this.activePairing = { secret, expiresAt, code }
        return { code, expiresAt, endpointId: this.endpointId, relayUrl: this.relayUrl }
    }

    cancelPairingSession() {
        this.activePairing = null
    }

    async pairWithCode(rawCode) {
        const ticket = parsePairingCode(rawCode)
        if (!this.settings.enabled) {
            await this.setEnabled(true)
        } else if (!this.node) {
            await this.start()
        }
        if (!this.node) {
            throw new Error(this.lastError || 'Sync node could not start')
        }
        if (ticket.endpointId === this.endpointId) {
            throw new Error('Cannot pair a device with itself')
        }

        if (!this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) this._setStatus('online')
        }

        const resp = await this.node.send_rpc(
            ticket.endpointId,
            ticket.relayUrl || null,
            JSON.stringify({
                type: 'PAIR_REQUEST',
                secret: ticket.secret,
                deviceName: this.deviceName,
                relayUrl: this.relayUrl || '',
            }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok) {
            throw new Error(header.error || 'Pairing rejected')
        }

        const now = Date.now()
        const peer = {
            endpointId: ticket.endpointId,
            name: header.deviceName || ticket.deviceName || 'Paired Device',
            relayUrl: header.relayUrl || ticket.relayUrl || '',
            isGateway: Boolean(header.isGateway || ticket.isGateway),
            addedAt: now,
            removedAt: 0,
            lastSeenAt: now,
        }
        await savePeer(peer)
        this.onlinePeers.add(peer.endpointId)
        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        // Propagate newly added device to all other online devices
        this._broadcastPeerRoster().catch(() => {})

        // Immediately run full state sync with the newly paired device
        this.syncWithPeer(peer.endpointId).catch(err => console.warn('Initial sync failed:', err))
        return peer
    }

    async removePeer(endpointId) {
        const existing = await getPeerRecord(endpointId)
        const now = Date.now()
        await savePeer({
            endpointId,
            name: existing?.name || 'Removed Device',
            relayUrl: existing?.relayUrl || '',
            isGateway: Boolean(existing?.isGateway),
            addedAt: existing?.addedAt || 0,
            removedAt: Math.max(now, (existing?.addedAt || 0) + 1),
            lastSeenAt: existing?.lastSeenAt || 0,
        })
        this.onlinePeers.delete(endpointId)
        this.peerAvailableFiles.delete(endpointId)
        this.node?.disconnect_peer(endpointId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        // Propagate removal to all other online devices
        this._broadcastPeerRoster().catch(() => {})
        await this.purgeFullyAckedDeletions()
    }

    async removeSelf() {
        const peers = await getAllPeers()
        const now = Date.now()
        if (this.node && this.endpointId && peers.length > 0) {
            const selfTombstone = [{
                endpointId: this.endpointId,
                name: this.deviceName,
                relayUrl: this.relayUrl || '',
                isGateway: false,
                addedAt: 0,
                removedAt: now,
            }]
            await Promise.allSettled(
                peers.map(peer => this.node.send_rpc(
                    peer.endpointId,
                    peer.relayUrl || null,
                    JSON.stringify({
                        type: 'PEER_ROSTER_UPDATE',
                        deviceName: this.deviceName,
                        peers: selfTombstone,
                    }),
                    null,
                )),
            )
        }
        for (const peer of peers) {
            await savePeer({
                endpointId: peer.endpointId,
                name: peer.name || 'Removed Device',
                relayUrl: peer.relayUrl || '',
                isGateway: Boolean(peer.isGateway),
                addedAt: peer.addedAt || 0,
                removedAt: Math.max(now, (peer.addedAt || 0) + 1),
                lastSeenAt: peer.lastSeenAt || 0,
            })
            this.onlinePeers.delete(peer.endpointId)
            this.peerAvailableFiles.delete(peer.endpointId)
            this.node?.disconnect_peer(peer.endpointId)
        }
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        await this.purgeFullyAckedDeletions()
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch
    // -------------------------------------------------------------------------

    async _handleIncomingStream(peerId, headerJson, body, responder) {
        let msg
        try {
            msg = JSON.parse(headerJson)
        } catch {
            await responder.reply(JSON.stringify({ ok: false, error: 'Malformed JSON' }), null)
            return
        }

        if (msg.type === 'PAIR_REQUEST') {
            await this._handlePairRequest(peerId, msg, responder)
            return
        }

        // All non-pairing RPCs require an authenticated, previously paired peer
        const peer = await getPeer(peerId)
        if (!peer) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Untrusted peer' }), null)
            this.node?.disconnect_peer(peerId)
            return
        }

        // Keep peer metadata fresh
        const peerPatch = { ...peer, lastSeenAt: Date.now() }
        if (msg.deviceName && msg.deviceName !== peer.name) peerPatch.name = msg.deviceName
        if (msg.relayUrl && msg.relayUrl !== peer.relayUrl) peerPatch.relayUrl = msg.relayUrl
        if (msg.isGateway && !peer.isGateway) peerPatch.isGateway = true
        await savePeer(peerPatch)

        switch (msg.type) {
            case 'HELLO':
                await this._handleHello(peerId, msg, responder)
                break
            case 'PEER_ROSTER_UPDATE':
                await this._handlePeerRosterUpdate(msg, responder)
                break
            case 'STATE_SUMMARY':
                await this._handleStateSummary(peerId, msg, responder)
                break
            case 'STATE_DELTA':
                await this._handleStateDelta(peerId, msg, responder)
                break
            case 'PROGRESS_PUSH':
                await this._handleStateDelta(peerId, { books: msg.book ? [msg.book] : [] }, responder)
                break
            case 'GET_COVER':
                await this._handleGetCover(msg, responder)
                break
            case 'GET_BOOK':
                await this._handleGetBook(peerId, msg, responder)
                break
            default:
                await responder.reply(JSON.stringify({ ok: false, error: `Unknown message type: ${msg.type}` }), null)
        }
    }

    async _handlePairRequest(peerId, msg, responder) {
        const session = this.activePairing
        if (!session || Date.now() > session.expiresAt) {
            this.activePairing = null
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                ok: false,
                error: 'Pairing code expired — generate a new one on the other device',
            }), null)
            return
        }
        if (!constantTimeEqual(msg.secret || '', session.secret)) {
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                ok: false,
                error: 'Invalid pairing secret',
            }), null)
            return
        }

        // Single-use pairing token consumed
        this.activePairing = null

        const now = Date.now()
        const peer = {
            endpointId: peerId,
            name: msg.deviceName || 'Paired Device',
            relayUrl: msg.relayUrl || '',
            isGateway: Boolean(msg.isGateway),
            addedAt: now,
            removedAt: 0,
            lastSeenAt: now,
        }
        await savePeer(peer)
        this.onlinePeers.add(peerId)

        await responder.reply(JSON.stringify({
            type: 'PAIR_ACCEPT',
            ok: true,
            deviceName: this.deviceName,
            relayUrl: this.relayUrl || '',
        }), null)

        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        // Propagate newly added device to all other online devices
        this._broadcastPeerRoster().catch(() => {})

        // Kick off sync shortly after accept
        setTimeout(() => {
            this.syncWithPeer(peerId).catch(err => console.warn('Post-pair sync failed:', err))
        }, 300)
    }

    async _localFileHashes() {
        if (!this.canUploadNow()) return []
        const books = await getAllBookRecords()
        return books.filter(b => b.contentHash && b.hasFile && !b.hiddenLocally).map(b => b.contentHash)
    }

    async _buildLocalDigests() {
        const books = await getAllBookRecords()
        const digests = {}
        for (const b of books) {
            if (!b.contentHash) continue
            digests[b.contentHash] = buildBookDigest(b)
        }
        return { books, digests }
    }

    async _serializePeerRoster() {
        const records = await getAllPeerRecords()
        return records.map(p => ({
            endpointId: p.endpointId,
            name: p.name || 'Paired Device',
            relayUrl: p.relayUrl || '',
            isGateway: Boolean(p.isGateway),
            addedAt: p.addedAt || 0,
            removedAt: p.removedAt || 0,
        }))
    }

    async _mergePeerRoster(remoteRoster) {
        if (!Array.isArray(remoteRoster) || !remoteRoster.length) return
        let changed = false
        const newlyAdded = []

        for (const entry of remoteRoster) {
            if (!entry?.endpointId || entry.endpointId === this.endpointId) continue
            const local = await getPeerRecord(entry.endpointId)
            const localAdded = local?.addedAt || 0
            const localRemoved = local?.removedAt || 0
            const remoteAdded = entry.addedAt || 0
            const remoteRemoved = entry.removedAt || 0

            const nextAdded = Math.max(localAdded, remoteAdded)
            const nextRemoved = Math.max(localRemoved, remoteRemoved)
            const wasActive = localAdded > localRemoved
            const isActive = nextAdded > nextRemoved
            const nextIsGateway = Boolean(entry.isGateway || local?.isGateway)

            if (!local || nextAdded !== localAdded || nextRemoved !== localRemoved || nextIsGateway !== Boolean(local?.isGateway)) {
                await savePeer({
                    endpointId: entry.endpointId,
                    name: entry.name || local?.name || 'Paired Device',
                    relayUrl: entry.relayUrl || local?.relayUrl || '',
                    isGateway: nextIsGateway,
                    addedAt: nextAdded,
                    removedAt: nextRemoved,
                    lastSeenAt: local?.lastSeenAt || 0,
                })
                changed = true
                if (!wasActive && isActive) {
                    newlyAdded.push({ endpointId: entry.endpointId, isGateway: nextIsGateway })
                } else if (wasActive && !isActive) {
                    this.onlinePeers.delete(entry.endpointId)
                    this.peerAvailableFiles.delete(entry.endpointId)
                    this.node?.disconnect_peer(entry.endpointId)
                }
            }
        }

        if (changed) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            await this.purgeFullyAckedDeletions()
            const allPeers = await getAllPeers()
            const hasOnlineGateway = allPeers.some(p => p.isGateway && this.onlinePeers.has(p.endpointId))
            for (const item of newlyAdded) {
                if (item.isGateway || !hasOnlineGateway) {
                    this.syncWithPeer(item.endpointId).catch(() => {})
                }
            }
        }
    }

    _targetPeersForBroadcast(peers) {
        const online = peers.filter(p => this.onlinePeers.has(p.endpointId))
        const onlineGateways = online.filter(p => p.isGateway)
        return onlineGateways.length > 0 ? onlineGateways : online
    }

    async _broadcastPeerRoster() {
        if (!this.node) return
        const peers = await getAllPeers()
        const roster = await this._serializePeerRoster()
        for (const peer of this._targetPeersForBroadcast(peers)) {
            this.node.send_rpc(
                peer.endpointId,
                peer.relayUrl || null,
                JSON.stringify({
                    type: 'PEER_ROSTER_UPDATE',
                    deviceName: this.deviceName,
                    peers: roster,
                }),
                null,
            ).catch(() => {})
        }
    }

    async _handlePeerRosterUpdate(msg, responder) {
        await responder.reply(JSON.stringify({ ok: true }), null)
        await this._mergePeerRoster(msg.peers)
    }

    async _handleHello(peerId, msg, responder) {
        if (Array.isArray(msg.localFileHashes)) {
            this.peerAvailableFiles.set(peerId, new Set(msg.localFileHashes))
        }
        if (Array.isArray(msg.peers)) {
            await this._mergePeerRoster(msg.peers)
        }
        const localFileHashes = await this._localFileHashes()
        const peers = await this._serializePeerRoster()
        await responder.reply(JSON.stringify({
            type: 'HELLO_ACK',
            ok: true,
            deviceName: this.deviceName,
            relayUrl: this.relayUrl || '',
            localFileHashes,
            peers,
        }), null)
    }

    async _handleStateSummary(peerId, msg, responder) {
        const peerDigests = msg.digests || {}
        const { books, digests: ourDigests } = await this._buildLocalDigests()

        const deltasForPeer = []
        for (const book of books) {
            if (!book.contentHash) continue
            if (peerNeedsBookDelta(book, peerDigests[book.contentHash])) {
                deltasForPeer.push(serializeBookForSync(book))
            }
        }

        await responder.reply(JSON.stringify({
            type: 'STATE_SUMMARY_ACK',
            ok: true,
            digests: ourDigests,
            deltas: deltasForPeer,
        }), null)
    }

    async _handleStateDelta(peerId, msg, responder) {
        const incomingBooks = Array.isArray(msg.books) ? msg.books : []
        await responder.reply(JSON.stringify({ ok: true }), null)
        await this._applyIncomingBookDeltas(peerId, incomingBooks)
    }

    async _handleGetCover(msg, responder) {
        const book = await getBookByContentHash(msg.contentHash)
        if (!book || !book.coverDataUrl) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Cover not found' }), null)
            return
        }
        const compressed = await compressCoverForSync(book.coverDataUrl)
        if (!compressed) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Cover unreadable' }), null)
            return
        }
        await responder.reply(JSON.stringify({
            ok: true,
            contentHash: book.contentHash,
            mimeType: compressed.mimeType,
            coverHash: book.coverHash || compressed.hash,
            coverUpdatedAt: book.coverUpdatedAt || book.addedAt || Date.now(),
        }), compressed.bytes)
    }

    async _handleGetBook(peerId, msg, responder) {
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const book = await getBookByContentHash(msg.contentHash)
        if (!book || !book.hasFile || !book.fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }
        const peer = await getPeer(peerId)
        const transferId = ++this._transferSeq
        this.activeUploads++
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'upload',
            title: book.title || book.fileName || 'Book',
            peerName: peer?.name || 'Peer',
            received: 0,
            total: book.fileSize || book.fileBlob.size || 0,
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._emitTransfers(true)
        try {
            const buf = await book.fileBlob.arrayBuffer()
            const bytes = new Uint8Array(buf)
            const reqOffset = Number(msg.offset) || 0
            const offset = reqOffset > 0 && reqOffset <= bytes.byteLength ? reqOffset : 0
            const slice = offset > 0 ? bytes.subarray(offset) : bytes
            const curInit = this.activeTransfers.get(transferId)
            if (curInit) {
                curInit.received = offset
                curInit.total = bytes.byteLength
                this._emitTransfers(true)
            }
            await responder.reply(JSON.stringify({
                ok: true,
                contentHash: book.contentHash,
                fileName: book.fileName || 'book.epub',
                fileSize: bytes.byteLength,
                offset,
                mimeType: book.mimeType || book.fileBlob.type || '',
            }), slice, (sent, _total) => {
                const cur = this.activeTransfers.get(transferId)
                if (cur) {
                    cur.received = offset + sent
                    cur.total = bytes.byteLength
                    this._emitTransfers(false)
                }
            })
        } finally {
            this.activeTransfers.delete(transferId)
            this.activeUploads = Math.max(0, this.activeUploads - 1)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
        }
    }

    // -------------------------------------------------------------------------
    // Outgoing Sync & Merge
    // -------------------------------------------------------------------------

    async syncAllPeers({ onlyOffline = false } = {}) {
        if (!this.node) return
        const peers = await getAllPeers()
        if (!peers.length) return

        const gateways = peers.filter(p => p.isGateway)
        const regularPeers = peers.filter(p => !p.isGateway)

        if (gateways.length > 0) {
            const gatewaysToTry = gateways.filter(p => !onlyOffline || !this.onlinePeers.has(p.endpointId))
            if (gatewaysToTry.length > 0) {
                await Promise.allSettled(gatewaysToTry.map(p => this.syncWithPeer(p.endpointId)))
            }
            // If at least one gateway is online, prefer it and skip connecting to other peers
            if (gateways.some(p => this.onlinePeers.has(p.endpointId))) {
                return
            }
        }

        const othersToTry = regularPeers.filter(p => !onlyOffline || !this.onlinePeers.has(p.endpointId))
        if (othersToTry.length > 0) {
            await Promise.allSettled(othersToTry.map(p => this.syncWithPeer(p.endpointId)))
        }
    }

    async syncWithPeer(peerId) {
        if (!this.node || this.syncingPeers.has(peerId)) return false
        const peer = await getPeer(peerId)
        if (!peer) return false

        const seqAtStart = this._localChangeSeq
        this.syncingPeers.add(peerId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        try {
            const relayHint = peer.relayUrl || null

            // 1. HELLO — exchange device names, peer roster & available downloadable book hashes
            const localFileHashes = await this._localFileHashes()
            const localPeers = await this._serializePeerRoster()
            const helloResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'HELLO',
                    protocolVersion: 1,
                    deviceName: this.deviceName,
                    relayUrl: this.relayUrl || '',
                    localFileHashes,
                    peers: localPeers,
                }),
                null,
            )
            const helloAck = JSON.parse(helloResp.headerJson)
            if (!helloAck.ok) throw new Error(helloAck.error || 'HELLO rejected')

            if (Array.isArray(helloAck.localFileHashes)) {
                this.peerAvailableFiles.set(peerId, new Set(helloAck.localFileHashes))
            }
            if (Array.isArray(helloAck.peers)) {
                await this._mergePeerRoster(helloAck.peers)
            }
            await savePeer({
                ...peer,
                name: helloAck.deviceName || peer.name,
                relayUrl: helloAck.relayUrl || peer.relayUrl,
                isGateway: Boolean(helloAck.isGateway || peer.isGateway),
                lastSeenAt: Date.now(),
            })

            // 2. STATE_SUMMARY — send our digests, receive peer's digests + deltas we need
            const { books, digests: ourDigests } = await this._buildLocalDigests()
            const sumResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'STATE_SUMMARY',
                    deviceName: this.deviceName,
                    digests: ourDigests,
                }),
                null,
            )
            const sumAck = JSON.parse(sumResp.headerJson)
            if (!sumAck.ok) throw new Error(sumAck.error || 'STATE_SUMMARY failed')

            // 3. Apply deltas the peer sent us
            if (Array.isArray(sumAck.deltas) && sumAck.deltas.length > 0) {
                await this._applyIncomingBookDeltas(peerId, sumAck.deltas)
            }

            // 4. Send deltas the peer is missing (based on sumAck.digests)
            const peerDigests = sumAck.digests || {}
            const deltasToSend = []
            for (const book of books) {
                if (!book.contentHash) continue
                if (peerNeedsBookDelta(book, peerDigests[book.contentHash])) {
                    deltasToSend.push(serializeBookForSync(book))
                }
            }
            if (deltasToSend.length > 0) {
                await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'STATE_DELTA',
                        deviceName: this.deviceName,
                        books: deltasToSend,
                    }),
                    null,
                )
            }

            for (const [bookId, seq] of this._unsyncedBookSeq.entries()) {
                if (seq <= seqAtStart) this._recordPeerAck(peerId, bookId, seq)
            }
            this._checkAnyPeerHasAllUnsynced()
            return true
        } catch (err) {
            console.debug(`Sync with ${peer.name} skipped/failed:`, err)
            return false
        } finally {
            this.syncingPeers.delete(peerId)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    async _applyIncomingBookDeltas(peerId, remoteBooks) {
        if (!remoteBooks.length) return
        let libraryChanged = false
        const coverHashesToFetch = []
        const newProposals = []
        const ackedBookIds = []

        for (const remoteBook of remoteBooks) {
            if (!remoteBook?.contentHash) continue
            const localBook = await getBookByContentHash(remoteBook.contentHash)
            const maxPos = this.callbacks.getMaxPositionHistory
                ? this.callbacks.getMaxPositionHistory()
                : undefined
            const result = mergeRemoteBookState(localBook, remoteBook, {
                myDeviceId: this.endpointId,
                myDeviceName: this.deviceName,
                now: Date.now(),
                maxPositionHistory: maxPos,
            })

            if (result.changed && result.book) {
                await saveBook(result.book)
                libraryChanged = true
            }
            if (result.ackAdded && result.book?.id) {
                ackedBookIds.push(result.book.id)
            }
            if (result.needsCover) {
                coverHashesToFetch.push(remoteBook.contentHash)
            }
            if (result.positionChanged && result.appliedFrom) {
                this.callbacks.onBookPositionSynced?.({
                    bookId: result.book.id,
                    contentHash: result.book.contentHash,
                    title: result.book.title,
                    appliedFrom: result.appliedFrom,
                    displacedPosition: result.displacedPosition,
                })
            }
            if (result.incomingDeleteProposal) {
                const p = result.incomingDeleteProposal
                if (!this._pendingProposals.has(p.key)) {
                    this._pendingProposals.set(p.key, p)
                    newProposals.push(p)
                }
            }
        }

        for (const bookId of ackedBookIds) {
            await this._pushBookToOnlinePeers(bookId)
        }
        if (libraryChanged) {
            await this.purgeFullyAckedDeletions()
            this.callbacks.onLibraryChanged?.()
        }
        if (newProposals.length > 0) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }

        // Auto-fetch missing/updated covers in background
        for (const contentHash of coverHashesToFetch) {
            this._fetchCoverFromPeer(peerId, contentHash).catch(() => {})
        }
    }

    async _fetchCoverFromPeer(peerId, contentHash) {
        if (!this.node) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            peer?.relayUrl || null,
            JSON.stringify({ type: 'GET_COVER', contentHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const dataUrl = await bytesToDataUrl(resp.body, header.mimeType)
        const book = await getBookByContentHash(contentHash)
        if (!book) return
        await updateBookProgress(book.id, {
            coverDataUrl: dataUrl,
            coverHash: header.coverHash,
            coverUpdatedAt: header.coverUpdatedAt || Date.now(),
        })
        this.callbacks.onLibraryChanged?.()
    }

    // -------------------------------------------------------------------------
    // Debounced Live Push & On-Demand Book Download
    // -------------------------------------------------------------------------

    _recordPeerAck(peerId, bookId, seq) {
        let map = this._peerAckedSeq.get(peerId)
        if (!map) {
            map = new Map()
            this._peerAckedSeq.set(peerId, map)
        }
        if ((map.get(bookId) || 0) < seq) {
            map.set(bookId, seq)
        }
    }

    _checkAnyPeerHasAllUnsynced() {
        if (this._unsyncedBookSeq.size === 0) return true
        for (const ackedMap of this._peerAckedSeq.values()) {
            let hasAll = true
            for (const [bookId, seq] of this._unsyncedBookSeq.entries()) {
                if ((ackedMap.get(bookId) || 0) < seq) {
                    hasAll = false
                    break
                }
            }
            if (hasAll) {
                this._unsyncedBookSeq.clear()
                this._peerAckedSeq.clear()
                return true
            }
        }
        return false
    }

    notifyLocalBookChanged(bookId, { immediate = false } = {}) {
        if (!bookId) return
        const wasUnsynced = this._unsyncedBookSeq.size > 0 || this.pushTimers.size > 0
        this._unsyncedBookSeq.set(bookId, ++this._localChangeSeq)
        if (!wasUnsynced) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
        if (!this.node) return
        const existing = this.pushTimers.get(bookId)
        if (existing) clearTimeout(existing)

        if (immediate) {
            this.pushTimers.delete(bookId)
            this._pushBookToOnlinePeers(bookId).catch(() => {})
        } else {
            const timer = setTimeout(() => {
                this.pushTimers.delete(bookId)
                this._pushBookToOnlinePeers(bookId).catch(() => {})
            }, PROGRESS_DEBOUNCE_MS)
            this.pushTimers.set(bookId, timer)
        }
    }

    flushPendingPushes() {
        for (const [bookId, timer] of this.pushTimers.entries()) {
            clearTimeout(timer)
            this.pushTimers.delete(bookId)
            this._pushBookToOnlinePeers(bookId).catch(() => {})
        }
    }

    async _pushBookToOnlinePeers(bookId) {
        if (!this.node) return
        const seq = this._unsyncedBookSeq.get(bookId) || this._localChangeSeq
        const book = await getBook(bookId)
        if (!book?.contentHash) return
        const serialized = serializeBookForSync(book)
        const peers = await getAllPeers()
        const targets = this._targetPeersForBroadcast(peers)
        if (!targets.length) return

        const results = await Promise.allSettled(targets.map(peer =>
            this.node.send_rpc(
                peer.endpointId,
                peer.relayUrl || null,
                JSON.stringify({
                    type: 'PROGRESS_PUSH',
                    deviceName: this.deviceName,
                    book: serialized,
                }),
                null,
            ).then(() => peer.endpointId),
        ))
        let anyAcked = false
        for (const r of results) {
            if (r.status === 'fulfilled') {
                this._recordPeerAck(r.value, bookId, seq)
                anyAcked = true
            }
        }
        if (anyAcked && this._checkAnyPeerHasAllUnsynced()) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    /**
     * Broadcast updated list of locally available book files (after import or offload).
     */
    async broadcastAvailableFiles() {
        if (!this.node) return
        const localFileHashes = await this._localFileHashes()
        const peers = await getAllPeers()
        for (const peer of this._targetPeersForBroadcast(peers)) {
            this.node.send_rpc(
                peer.endpointId,
                peer.relayUrl || null,
                JSON.stringify({
                    type: 'HELLO',
                    protocolVersion: 1,
                    deviceName: this.deviceName,
                    relayUrl: this.relayUrl || '',
                    localFileHashes,
                }),
                null,
            ).catch(() => {})
        }
    }

    /**
     * Check if any paired peer currently advertises having the raw file for `contentHash`.
     */
    isBookAvailableOnAnyPeer(contentHash) {
        if (!contentHash) return false
        for (const hashes of this.peerAvailableFiles.values()) {
            if (hashes.has(contentHash)) return true
        }
        return false
    }

    /**
     * Undelete a book locally and cancel any active global delete proposal.
     */
    async undeleteBook(book) {
        if (!book?.id) return
        const updates = {
            hiddenLocally: false,
        }
        const proposedAt = book.deleteProposal?.proposedAt || 0
        if (proposedAt > (book.deleteCancelledAt || 0)) {
            updates.deleteCancelledAt = Math.max(Date.now(), proposedAt + 1)
        }
        await updateBookProgress(book.id, updates)
        this.notifyLocalBookChanged(book.id, { immediate: true })
        this.broadcastAvailableFiles().catch(() => {})
    }

    /**
     * Find paired peers that have the raw file for `contentHash`.
     */
    async findPeersWithBook(contentHash) {
        const peers = await getAllPeers()
        return peers.map(p => ({
            ...p,
            online: this.onlinePeers.has(p.endpointId),
            hasBook: this.peerAvailableFiles.get(p.endpointId)?.has(contentHash) || false,
        }))
    }

    /**
     * Explicitly download a book binary from an online paired peer (only called
     * after user confirmation). Verifies SHA-256 against `contentHash`.
     */
    async downloadBookFromPeer(contentHash, { onProgress } = {}) {
        if (!this.node) throw new Error('Sync is not active')
        const candidates = await this.findPeersWithBook(contentHash)
        // Prefer gateways first (online with book -> online -> offline), then non-gateway peers
        const ordered = [
            ...candidates.filter(p => p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => p.isGateway && !p.online),
            ...candidates.filter(p => !p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => !p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => !p.isGateway && !p.online),
        ]
        if (!ordered.length) {
            throw new Error('No paired devices available')
        }

        let lastErr = null
        let reachedAnyPeer = false
        const localBook = await getBookByContentHash(contentHash)
        const transferId = ++this._transferSeq
        this.activeDownloads++
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'download',
            title: localBook?.title || localBook?.fileName || 'Book',
            peerName: ordered[0]?.name || 'Peer',
            received: 0,
            total: localBook?.fileSize || 0,
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._emitTransfers(true)
        try {
            for (const peer of ordered) {
                const existing = this.partialDownloads.get(contentHash) || null
                const reqOffset = existing ? existing.byteLength : 0
                const entry = this.activeTransfers.get(transferId)
                if (entry) {
                    entry.peerName = peer.name || 'Peer'
                    entry.received = reqOffset
                    this._emitTransfers(true)
                }
                try {
                    const resp = await this.node.download_blob(
                        peer.endpointId,
                        peer.relayUrl || null,
                        JSON.stringify({ type: 'GET_BOOK', contentHash, offset: reqOffset }),
                        (received, total) => {
                            const cur = this.activeTransfers.get(transferId)
                            const absReceived = reqOffset + received
                            const absTotal = total > 0 ? reqOffset + total : (cur?.total || 0)
                            if (cur) {
                                cur.received = absReceived
                                if (absTotal > 0) cur.total = absTotal
                                this._emitTransfers(false)
                            }
                            onProgress?.(absReceived, absTotal)
                        },
                    )
                    reachedAnyPeer = true
                    const header = JSON.parse(resp.headerJson)
                    if (!header.ok) {
                        lastErr = new Error(`${peer.name} doesn't have this book downloaded`)
                        continue
                    }
                    const respOffset = Number(header.offset) || 0
                    const chunk = resp.body
                    let combined
                    if (existing && respOffset > 0 && respOffset === existing.byteLength) {
                        combined = new Uint8Array(existing.byteLength + chunk.byteLength)
                        combined.set(existing, 0)
                        combined.set(chunk, existing.byteLength)
                    } else {
                        combined = chunk
                    }

                    if (resp.complete === false) {
                        if (combined.byteLength > 0) {
                            this.partialDownloads.set(contentHash, combined)
                        }
                        lastErr = new Error(resp.error || 'Download interrupted (partial progress saved)')
                        continue
                    }

                    const actualHash = await sha256Hex(combined)
                    if (actualHash !== contentHash) {
                        this.partialDownloads.delete(contentHash)
                        throw new Error('Integrity check failed (SHA-256 mismatch)')
                    }
                    this.partialDownloads.delete(contentHash)
                    const file = new File([combined], header.fileName || 'book.epub', {
                        type: header.mimeType || 'application/octet-stream',
                    })
                    const book = await getBookByContentHash(contentHash)
                    if (!book) throw new Error('Book record disappeared')
                    await updateBookProgress(book.id, {
                        fileBlob: file,
                        fileName: header.fileName || book.fileName,
                        fileSize: combined.byteLength,
                        mimeType: file.type,
                        hasFile: true,
                        hiddenLocally: false,
                    })
                    this.callbacks.onLibraryChanged?.()
                    this.broadcastAvailableFiles().catch(() => {})
                    return book.id
                } catch (err) {
                    lastErr = err
                }
            }
        } finally {
            this.activeTransfers.delete(transferId)
            this.activeDownloads = Math.max(0, this.activeDownloads - 1)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
        }
        if (reachedAnyPeer) {
            throw new Error('None of your currently online devices have this book file downloaded. Open the app on a device that has the book and try again.')
        }
        throw lastErr || new Error('Could not reach any paired device. Open the app on a device that has this book and try again.')
    }

    // -------------------------------------------------------------------------
    // Safe Delete Proposals (Checkbox Resolution)
    // -------------------------------------------------------------------------

    async resolveDeleteProposals(selectedKeys) {
        const selected = new Set(selectedKeys)
        const proposals = Array.from(this._pendingProposals.values())
        this._pendingProposals.clear()

        for (const p of proposals) {
            const book = await getBookByContentHash(p.contentHash)
            if (!book) continue
            const dismissed = { ...(book.dismissedDeleteProposals || {}), [p.key]: Date.now() }
            if (selected.has(p.key)) {
                // User confirmed: also delete here and ack!
                const acks = { ...(book.deleteAckedBy || {}) }
                if (this.endpointId) acks[this.endpointId] = p.proposedAt
                await updateBookProgress(book.id, {
                    fileBlob: null,
                    hasFile: false,
                    coverDataUrl: null,
                    hiddenLocally: true,
                    deleteAckedBy: acks,
                    dismissedDeleteProposals: dismissed,
                })
                await this._pushBookToOnlinePeers(book.id)
            } else {
                // User chose to keep it on this device
                await updateBookProgress(book.id, {
                    dismissedDeleteProposals: dismissed,
                })
            }
        }
        await this.purgeFullyAckedDeletions()
        this.callbacks.onLibraryChanged?.()
        this.broadcastAvailableFiles().catch(() => {})
    }

    async purgeFullyAckedDeletions() {
        const peers = await getAllPeers()
        const activePeerIds = peers.map(p => p.endpointId)
        const books = await getAllBookRecords()
        let purged = false
        for (const book of books) {
            if (canPurgeDeletedBook(book, activePeerIds, this.endpointId)) {
                await deleteBook(book.id)
                purged = true
            }
        }
        if (purged) this.callbacks.onLibraryChanged?.()
    }

    /**
     * Propose deleting a book across all devices (used when removing a
     * non-downloaded stub and user confirms "Also ask other devices to delete").
     */
    async proposeDeleteOnAllDevices(book) {
        const proposal = {
            deviceId: this.endpointId || 'local',
            deviceName: this.deviceName,
            proposedAt: Date.now(),
        }
        const key = deleteProposalKey(proposal)
        const acks = { ...(book.deleteAckedBy || {}) }
        if (this.endpointId) acks[this.endpointId] = proposal.proposedAt
        await updateBookProgress(book.id, {
            fileBlob: null,
            hasFile: false,
            coverDataUrl: null,
            hiddenLocally: true,
            deleteProposal: proposal,
            deleteAckedBy: acks,
            dismissedDeleteProposals: { ...(book.dismissedDeleteProposals || {}), [key]: Date.now() },
        })
        this.notifyLocalBookChanged(book.id, { immediate: true })
        this.broadcastAvailableFiles().catch(() => {})
    }

    /**
     * Remove a book locally only:
     * - If downloaded and synced peers exist (or peer has file), offload local file
     *   (or hide stub locally if already not downloaded).
     * - If not synced, hard-delete from IndexedDB.
     */
    async removeBookLocally(book) {
        const peers = await getAllPeers()
        const hasPeers = this.isEnabled && peers.length > 0

        if (!hasPeers) {
            await deleteBook(book.id)
            return 'deleted'
        }

        if (book.hasFile) {
            // Check if any paired peer has this book or if sync knows about it
            const anyPeerHasFile = peers.some(p =>
                this.peerAvailableFiles.get(p.endpointId)?.has(book.contentHash))
            if (anyPeerHasFile) {
                // Turn into remote-only stub (keeps cover & progress, frees file storage)
                await updateBookProgress(book.id, {
                    fileBlob: null,
                    hasFile: false,
                })
                this.broadcastAvailableFiles().catch(() => {})
                return 'offloaded'
            }
            // No peer holds the file; hide locally (or remove local file)
            await updateBookProgress(book.id, {
                fileBlob: null,
                hasFile: false,
                hiddenLocally: true,
            })
            this.broadcastAvailableFiles().catch(() => {})
            return 'removed-local'
        } else {
            // Remote-only stub removed locally only
            await updateBookProgress(book.id, {
                hiddenLocally: true,
            })
            return 'hidden-local'
        }
    }
}
