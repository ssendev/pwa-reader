import {
    getAllBookRecords,
    getBook,
    getLocalBook,
    getAllLocalBookHashes,
    updateLocalBook,
    deleteLocalBook,
    deleteBookCompletely,
    getBookFile,
    saveBookFile,
    deleteBookFile,
    getPositionsForBook,
    getPosition,
    getAllBookmarks,
    getAllDeviceRecords,
    getAllPeers,
    getDeviceRecord,
    getPeer,
    getAllPeerMetaIds,
    getAllPeerMeta,
    updatePeerMeta,
    setPeerLastSeen,
    getThemeRecord,
    getAllFontRecords,
    getFontRecord,
    getFontBlob,
    hasFontBlob,
    saveFontBlob,
    deleteFontBlob,
    getAllFontBlobHashes,
    getSettings,
    getSyncSettings,
    saveSyncSettings,
    saveSyncMetadata,
    getGroupConfig,
    getGcState,
    saveGcState,
    getSyncRecord,
    getSyncRecordsByKeys,
    forEachSyncRecord,
    getSyncRootHash,
    getSyncRootAndBuckets,
    getSyncBucketEntries,
    getSyncRecordsByPrefix,
    getSyncRecordsSinceSeq,
    getLatestSyncSeq,
    putSyncRecordsBatch,
    deleteSyncRecord,
    deleteSyncRecordsBatch,
    replaceSyncRecordsBatch,
    getCoverBlob,
    hasCoverBlob,
    saveCoverBlob,
    deleteCoverBlob,
    getAllCoverBlobHashes,
} from './db.js'
import {
    PROTOCOL_VERSION,
    sha256Hex,
    hlcCompare,
    hlcTick,
    hlcMax,
    hlcIsZero,
    hlcTickMonotonic,
    mergeSyncRecord,
    computeLocalFilesHash,
    Keys,
    parseSyncKey,
    isDeviceActive,
    normalizeDeleteState,
    isBookGloballyDeleted,
    deleteProposalKey,
    deriveInitialGroupId,
    genCompare,
    normalizeGcState,
    encodeGcState,
    encodeGcData,
    decodeGcDataWithMeta,
    computeGcStateHash,
    pruneRetiredSeenRows,
    mergeGcStateSameGen,
    recordSelfLocalWrite,
    advanceSelfSeenFromPeer,
    advanceGcFloor,
    computeCompactedFloor,
    isHlcAtOrBelowFloor,
    isPurgeableTombstone,
    bookContentHashFromKey,
    isBookAuxiliaryKey,
    isBlockedByPurgedBook,
    findBooksReadyForPurgeStep1,
    normalizeThemeValue,
    normalizeFontValue,
    normalizeBookMetaValue,
    normalizePositionValue,
    normalizeBookmarkValue,
    normalizeGroupConfigValue,
    extractSyncableReaderSettings,
    reconcileBookActivePosition,
    FONT_BUNDLE_MIME,
    detectFontMime,
    isFontBundleBytes,
} from './sync-model.js'
import { GatewayNode, importEd25519Key } from './gw-transport.js'

const PAIRING_PREFIX = 'reader-pair:v2:'
const PAIRING_TTL_MS = 5 * 60 * 1000
const RECONNECT_INTERVAL_MS = 15 * 60 * 1000
const PROGRESS_DEBOUNCE_MS = 3_000
const SETTINGS_DEBOUNCE_MS = 2_000
const RECORD_BATCH_SIZE = 200

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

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
    const bytes = TEXT_ENCODER.encode(str)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return TEXT_DECODER.decode(bytes)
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

function stripSeq(rec) {
    return { key: rec.key, hlc: rec.hlc, value: rec.value }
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
    else if (/Safari/i.test(ua)) browser = 'Safari'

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
        if (trimmed.startsWith('reader-pair:v1:')) {
            throw new Error(`This is a v1 sync code — please update the other device to sync v${PROTOCOL_VERSION}`)
        }
        throw new Error('Invalid sync code format')
    }
    let parsed
    try {
        parsed = JSON.parse(fromBase64Url(trimmed.slice(PAIRING_PREFIX.length)))
    } catch {
        throw new Error('Could not decode sync code')
    }
    if (!parsed || parsed.v !== PROTOCOL_VERSION || !parsed.id || !parsed.s) {
        throw new Error(`Incomplete or incompatible sync code (expected v${PROTOCOL_VERSION})`)
    }
    return {
        endpointId: String(parsed.id),
        relayUrl: parsed.r ? String(parsed.r) : '',
        secret: String(parsed.s),
        deviceName: parsed.n ? String(parsed.n) : 'Peer Device',
        deviceColor: parsed.c ? String(parsed.c) : '',
        isGateway: Boolean(parsed.g),
        customRelay: Boolean(parsed.cr),
        gatewayUrl: parsed.gwl ? String(parsed.gwl).trim() : (parsed.gw ? String(parsed.gw).trim() : ''),
        gatewayShared: Boolean(parsed.gw && !parsed.gwl),
    }
}

function normalizeRelayUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '')
}

/**
 * Compress a cover Blob into a lightweight binary WebP/JPEG thumbnail (~20-60 KB)
 * and return `{ blob, bytes, mimeType, hash }` (SHA-256 of raw bytes).
 */
export async function compressCoverForSync(coverBlob) {
    if (!(coverBlob instanceof Blob) || coverBlob.size === 0) return null

    let objectUrl = null
    try {
        objectUrl = URL.createObjectURL(coverBlob)
        const img = new Image()
        await new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = reject
            img.src = objectUrl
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
        const mimeType = blob.type || 'image/jpeg'
        return { blob, bytes, mimeType, hash }
    } catch {
        try {
            const bytes = new Uint8Array(await coverBlob.arrayBuffer())
            if (!bytes.byteLength) return null
            const mimeType = coverBlob.type || 'image/jpeg'
            const hash = await sha256Hex(bytes)
            return { blob: coverBlob, bytes, mimeType, hash }
        } catch {
            return null
        }
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
}

export class SyncManager {
    settings = null
    sharedStunServers = ''
    sharedGatewayUrl = ''
    _selfDevice = null
    node = null
    _activeTransport = ''
    status = 'disabled' // disabled | starting | online | offline | error | paused-mobile | manual
    lastError = ''
    endpointId = ''
    relayUrl = ''
    onlinePeers = new Set()
    peerErrors = new Map() // deviceId -> protocol/auth error string
    peerRelayHints = new Map() // deviceId -> ephemeral local relayUrl hint (NOT synced!)
    peerAvailableFiles = new Map() // deviceId -> Set<contentHash>
    peerLocalFilesHash = new Map() // deviceId -> localFilesHash string
    peerLastRemoteSeq = new Map() // deviceId -> last persistent seq received from peer
    activePairing = null // { secret, expiresAt, code }
    syncingPeers = new Set()
    activeDownloads = 0
    activeUploads = 0
    _preparingUploads = 0
    activeTransfers = new Map()
    partialDownloads = new Map() // contentHash -> Uint8Array
    _transferSeq = 0
    _lastTransferEmit = 0
    positionPushTimers = new Map() // contentHash -> timeoutId
    settingsPushTimer = null
    reconnectTimer = null
    callbacks = {}
    _pendingProposals = new Map() // key -> proposal
    _pendingUploadRequests = new Map() // `${peerId}:${contentHash}` -> pending upload prompt entry
    _approvedUploads = new Map() // `${peerId}:${contentHash}` -> expiresAt ms
    _pendingRejoin = null // { peerId, remoteGc, remoteRecords, remoteOnlyBooks, localOnlyBooks, isStaleRejoin }
    _justJoinedGroup = false
    gcState = normalizeGcState(null)
    _localChangeSeq = 0
    _unsyncedSeq = new Map() // entityKey -> latest local change seq
    _peerAckedSeq = new Map() // peerId -> Map<entityKey, seq>
    _syncQueue = Promise.resolve()

    constructor(callbacks = {}) {
        this.callbacks = callbacks
        this._loadUnsyncedState()
    }

    /**
     * Single serialized transaction queue for ALL syncRecords writes and
     * materialized-store projections (both local mutations and remote merges).
     */
    _withSyncLock(fn) {
        const run = this._syncQueue.then(fn, fn)
        this._syncQueue = run.catch(() => {})
        return run
    }

    async init() {
        this.settings = await getSyncSettings()
        this.gcState = normalizeGcState(await getGcState().catch(() => null))
        const sharedCfg = await getGroupConfig().catch(() => null)
        this.sharedStunServers = typeof sharedCfg?.stunServers === 'string'
            ? sharedCfg.stunServers.trim()
            : ''
        this.sharedGatewayUrl = typeof sharedCfg?.gatewayUrl === 'string'
            ? sharedCfg.gatewayUrl.trim()
            : ''
        let dirty = false
        if (this.settings.endpointId) {
            this.endpointId = this.settings.endpointId
        }
        if (!this.settings.deviceName) {
            this.settings.deviceName = guessDefaultDeviceName()
            dirty = true
        }
        if (dirty) await saveSyncSettings(this.settings)

        await this._loadPeerCaches()

        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
        conn?.addEventListener?.('change', () => {
            this._applyNetworkPolicy().catch(() => {})
        })

        window.addEventListener('online', () => {
            if (this.canSyncNow()) this.syncAllPeers()
        })
        window.addEventListener('storage', e => {
            if (e.key !== 'foliate-sync-unsynced-v1') return
            this._reloadUnsyncedStateFromStorage()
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
        return this.endpointId || this.settings?.endpointId || ''
    }

    get deviceName() {
        return this._selfDevice?.name || this.settings?.deviceName || 'This device'
    }

    get deviceColor() {
        return this._selfDevice?.color ?? this.settings?.deviceColor ?? ''
    }

    get syncMode() {
        return this.settings?.syncMode || 'off'
    }

    get gwSyncMode() {
        return this.settings?.gwSyncMode || 'off'
    }

    get gatewayUrl() {
        return (this.settings?.gatewayUrl || '').trim() || (this.sharedGatewayUrl || '').trim()
    }

    get uploadMode() {
        return this.settings?.uploadMode || 'wifi'
    }

    get isEnabled() {
        return this.syncMode !== 'off' || this.gwSyncMode !== 'off'
    }

    canP2pSyncNow() {
        if (this.syncMode === 'off') return false
        if (this.syncMode === 'manual') return Boolean(this._manualSyncRunning)
        if (this.syncMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    canGwSyncNow() {
        if (this.gwSyncMode === 'off' || !this.gatewayUrl) return false
        if (this.gwSyncMode === 'manual') return Boolean(this._manualSyncRunning)
        if (this.gwSyncMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    canSyncNow() {
        return this.canP2pSyncNow() || this.canGwSyncNow()
    }

    canUploadNow() {
        if (this.uploadMode === 'off') return false
        if (this.uploadMode === 'wifi' && isOnMobileData()) return false
        return true
    }

    async _applyNetworkPolicy() {
        const wantP2p = this.canP2pSyncNow()
        const wantGw = this.canGwSyncNow()

        if (!wantP2p && !wantGw) {
            if (this.node) await this.stop()
            if (!this.isEnabled) {
                this._setStatus('disabled')
            } else if ((this.syncMode === 'manual' || this.gwSyncMode === 'manual') && !this._manualSyncRunning) {
                this._setStatus('manual')
            } else if ((this.syncMode === 'wifi' || this.gwSyncMode === 'wifi') && isOnMobileData()) {
                this._setStatus('paused-mobile')
            } else if (this.gwSyncMode !== 'off' && !this.gatewayUrl) {
                this._setStatus('error', 'Set Gateway Address in Advanced')
            } else {
                this._setStatus('disabled')
            }
            return
        }

        const targetTransport = wantP2p ? 'iroh' : 'gateway'
        if (this.node && this._activeTransport !== targetTransport) {
            await this.stop()
        }
        if (!this.node) {
            await this.start(targetTransport)
        } else {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    async runManualSync(peerId = null) {
        if (this._manualSyncRunning) return false
        this._manualSyncRunning = true
        try {
            const targetTransport = this.canP2pSyncNow() ? 'iroh' : 'gateway'
            if (this.node && this._activeTransport !== targetTransport) {
                await this.stop()
            }
            await this.start(targetTransport)
            if (peerId) {
                return await this.syncWithPeer(peerId)
            }
            await this.syncAllPeers()
            return true
        } finally {
            this._manualSyncRunning = false
            await this._maybeStopIfIdle()
        }
    }

    async _maybeStopIfIdle() {
        if (
            this.node
            && !this.canSyncNow()
            && !this.activePairing
            && this.activeDownloads === 0
            && this.activeUploads === 0
            && this._preparingUploads === 0
            && this._pendingUploadRequests.size === 0
        ) {
            await this.stop()
            if (this.syncMode === 'manual' || this.gwSyncMode === 'manual') {
                this._setStatus('manual')
            }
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

    isPeerConnected(peerId) {
        return Boolean(peerId && this.onlinePeers.has(peerId) && !this.peerErrors.has(peerId))
    }

    /**
     * Return the latest HLC wall timestamp observed/authored by `peer` in `gcState.seenMatrix`.
     */
    getPeerMatrixLastChangeAt(peer) {
        const devId = typeof peer === 'string' ? peer : peer?.deviceId
        const row = devId ? this.gcState?.seenMatrix?.[devId] : null
        let matrixMax = 0
        if (row && typeof row === 'object') {
            for (const hlc of Object.values(row)) {
                const w = Number(hlc?.wall) || 0
                if (w > matrixMax) matrixMax = w
            }
        }
        return matrixMax
    }

    /**
     * Return the newer of a peer's direct local `lastSeenAt` and the latest HLC
     * wall timestamp recorded for that peer in `gcState.seenMatrix`.
     */
    getPeerLastSeenAt(peer) {
        const direct = Number(peer?.lastSeenAt) || 0
        return Math.max(direct, this.getPeerMatrixLastChangeAt(peer))
    }

    getStatusSnapshot() {
        let onlineCount = 0
        for (const pid of this.onlinePeers) {
            if (!this.peerErrors.has(pid)) onlineCount++
        }
        return {
            enabled: this.isEnabled,
            syncMode: this.syncMode,
            gwSyncMode: this.gwSyncMode,
            gatewayUrl: this.gatewayUrl,
            transport: this._activeTransport || '',
            uploadMode: this.uploadMode,
            status: this.status,
            error: this.lastError,
            endpointId: this.endpointId,
            relayUrl: this.relayUrl,
            deviceName: this.deviceName,
            deviceColor: this.deviceColor,
            onlineCount,
            hasPeerError: this.peerErrors.size > 0,
            syncing: this.syncingPeers.size > 0,
            downloading: this.activeDownloads > 0,
            uploading: this.activeUploads > 0,
            hasUnsyncedLocal: this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0,
        }
    }

    async setSyncMode(mode) {
        const normalized = (mode === 'manual' || mode === 'wifi' || mode === 'on') ? mode : 'off'
        const nextGwMode = normalized !== 'off' ? 'off' : this.gwSyncMode
        this.settings = {
            ...this.settings,
            syncMode: normalized,
            gwSyncMode: nextGwMode,
        }
        await saveSyncSettings(this.settings)
        await this._applyNetworkPolicy()
    }

    async setGwSyncMode(mode) {
        const normalized = (mode === 'manual' || mode === 'wifi' || mode === 'on') ? mode : 'off'
        const nextP2pMode = normalized !== 'off' ? 'off' : this.syncMode
        this.settings = {
            ...this.settings,
            syncMode: nextP2pMode,
            gwSyncMode: normalized,
        }
        await saveSyncSettings(this.settings)
        await this._applyNetworkPolicy()
    }

    async setUploadMode(mode) {
        const normalized = (mode === 'off' || mode === 'manual' || mode === 'wifi') ? mode : 'on'
        this.settings = { ...this.settings, uploadMode: normalized }
        await saveSyncSettings(this.settings)
        if (normalized === 'off' || (normalized === 'wifi' && isOnMobileData())) {
            this._clearPendingUploadRequests(false)
            this._approvedUploads.clear()
        } else if (normalized === 'on' || (normalized === 'wifi' && !isOnMobileData())) {
            this._clearPendingUploadRequests(true)
        }
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.node) {
            this.broadcastAvailableFiles().catch(() => {})
        }
    }

    getPendingUploadRequests() {
        return Array.from(this._pendingUploadRequests.values()).map(r => ({
            key: r.key,
            peerId: r.peerId,
            peerName: r.peerName,
            contentHash: r.contentHash,
            title: r.title,
            author: r.author,
            coverHash: r.coverHash,
            fileSize: r.fileSize,
            transport: r.transport,
            onMobileData: isOnMobileData(),
        }))
    }

    _emitUploadRequests() {
        this.callbacks.onUploadRequestsChange?.(this.getPendingUploadRequests())
    }

    _clearPendingUploadRequests(allowed = false, peerId = null) {
        let changed = false
        const expiresAt = Date.now() + 60_000
        for (const [key, entry] of [...this._pendingUploadRequests.entries()]) {
            if (peerId && entry.peerId !== peerId) continue
            this._pendingUploadRequests.delete(key)
            clearTimeout(entry.timer)
            if (allowed) this._approvedUploads.set(key, expiresAt)
            for (const fn of entry.resolvers) fn(Boolean(allowed))
            changed = true
        }
        if (changed) {
            this._emitUploadRequests()
        }
    }

    resolveUploadRequests(allowedKeys = [], handledKeys = null) {
        const allowedSet = new Set(allowedKeys || [])
        const targetKeys = handledKeys ? Array.from(handledKeys) : Array.from(this._pendingUploadRequests.keys())
        let changed = false
        const expiresAt = Date.now() + 60_000
        for (const key of targetKeys) {
            const entry = this._pendingUploadRequests.get(key)
            if (!entry) continue
            this._pendingUploadRequests.delete(key)
            clearTimeout(entry.timer)
            const allowed = allowedSet.has(key)
            if (allowed) this._approvedUploads.set(key, expiresAt)
            for (const fn of entry.resolvers) fn(allowed)
            changed = true
        }
        if (changed) {
            this._emitUploadRequests()
        }
    }

    async _requestUploadApproval(peerId, book, fileSize, transport) {
        if (this.uploadMode !== 'manual') return this.canUploadNow()
        const key = `${peerId}:${book.contentHash}`
        const approvedUntil = this._approvedUploads.get(key) || 0
        if (approvedUntil > Date.now()) {
            return true
        }
        if (approvedUntil) this._approvedUploads.delete(key)

        if (!this.callbacks.onUploadRequestsChange) return false

        const existing = this._pendingUploadRequests.get(key)
        if (existing) {
            return new Promise(resolve => {
                existing.resolvers.push(resolve)
            })
        }

        const peer = await getPeer(peerId)
        if (this.uploadMode !== 'manual') return this.canUploadNow()

        const existingAfterAwait = this._pendingUploadRequests.get(key)
        if (existingAfterAwait) {
            return new Promise(resolve => {
                existingAfterAwait.resolvers.push(resolve)
            })
        }

        return new Promise(resolve => {
            const entry = {
                key,
                peerId,
                peerName: peer?.name || 'Paired device',
                contentHash: book.contentHash,
                title: book.title || book.fileName || 'Untitled',
                author: book.author || '',
                coverHash: book.coverHash || '',
                fileSize: Number(fileSize) || Number(book.fileSize) || 0,
                transport: transport || '',
                resolvers: [resolve],
                timer: null,
            }
            entry.timer = setTimeout(() => {
                const cur = this._pendingUploadRequests.get(key)
                if (cur !== entry) return
                this._pendingUploadRequests.delete(key)
                for (const fn of entry.resolvers) fn(false)
                this._emitUploadRequests()
            }, 110_000)
            this._pendingUploadRequests.set(key, entry)
            this._emitUploadRequests()
        })
    }

    // -------------------------------------------------------------------------
    // Unified LWW-KV Write, Merge, and Materialized Store Projection
    // -------------------------------------------------------------------------

    /**
     * Write one or more local LWW-KV mutations atomically through `_withSyncLock`.
     * Each entry is `{ key, value, hlc? }`. If `hlc` is omitted, ticks from the
     * current `syncRecords[key].hlc`. Projects changes onto materialized stores.
     */
    async _putLocalRecords(entries, { push = false, entityKey = null, includePeerId = null } = {}) {
        if (!entries || !entries.length) return []
        const { written } = await this._withSyncLock(async () => {
            const now = Date.now()
            const nodeId = this.endpointId || 'local'
            let lastLocal = this.settings?.lastLocalHlc || null
            let lastLocalChanged = false
            let gcChanged = false
            const toWrite = []
            for (const item of entries) {
                if (!item?.key) continue
                const existing = await getSyncRecord(item.key)
                const hlc = item.hlc || hlcTickMonotonic(lastLocal, existing?.hlc, nodeId, now)
                const { record, changed } = mergeSyncRecord(existing, {
                    key: item.key,
                    hlc,
                    value: item.value,
                })
                if (changed && record) {
                    toWrite.push(record)
                    if (record.hlc?.node === nodeId) {
                        const nextLast = hlcMax(lastLocal, record.hlc)
                        if (!lastLocal || hlcCompare(nextLast, lastLocal) > 0) {
                            lastLocal = nextLast
                            lastLocalChanged = true
                        }
                    }
                    if (this.endpointId) {
                        const res = recordSelfLocalWrite(this.gcState, this.endpointId, record.hlc)
                        if (res.changed) {
                            this.gcState = res.state
                            gcChanged = true
                        }
                    }
                }
            }
            if (!toWrite.length) return { written: [] }
            const nextSettings = (lastLocalChanged && this.settings)
                ? { ...this.settings, lastLocalHlc: lastLocal }
                : undefined
            const { written } = await putSyncRecordsBatch(toWrite, {
                syncSettings: nextSettings,
                gcState: gcChanged ? encodeGcState(this.gcState) : undefined,
            })
            if (nextSettings) this.settings = nextSettings
            await this._reconcileLocalEffectsLocked(written, { sourcePeerId: null })
            return { written }
        })

        const wireRecords = written.map(stripSeq)
        if (push && wireRecords.length > 0) {
            if (entityKey) this._markUnsynced(entityKey)
            await this._pushRecordsToOnlinePeers(wireRecords, entityKey, { includePeerId })
        }
        return wireRecords
    }

    /**
     * Merge incoming remote SyncRecords through `_withSyncLock`, persist them,
     * project onto materialized stores, invoke `onPersisted`, then run side effects.
     */
    async _applyIncomingRecords(peerId, remoteRecords, { onPersisted = null } = {}) {
        if (!Array.isArray(remoteRecords) || remoteRecords.length === 0) {
            if (onPersisted) await onPersisted()
            return
        }

        const effects = await this._withSyncLock(async () => {
            const toWrite = []
            // Deduplicate batch by merging identical keys in-memory first
            const batchMap = new Map()
            for (const raw of remoteRecords) {
                if (!raw?.key || !raw?.hlc) continue
                const prev = batchMap.get(raw.key)
                if (!prev) {
                    batchMap.set(raw.key, raw)
                } else {
                    const m = mergeSyncRecord(prev, raw)
                    if (m.record) batchMap.set(raw.key, m.record)
                }
            }

            const myFloor = computeCompactedFloor(this.gcState, this.endpointId)

            // Point-read only incoming keys + relevant book:<ch>:delete and dev:<id>:member keys (O(batchSize))
            const keysToFetch = new Set(batchMap.keys())
            const touchedBookHashes = new Set()
            const touchedDeviceIds = new Set()
            for (const key of batchMap.keys()) {
                const ch = bookContentHashFromKey(key)
                if (ch) {
                    touchedBookHashes.add(ch)
                    keysToFetch.add(Keys.bookDelete(ch))
                }
                const p = parseSyncKey(key)
                if (p?.kind === 'device') {
                    touchedDeviceIds.add(p.deviceId)
                    keysToFetch.add(Keys.devMember(p.deviceId))
                }
            }
            const existingMap = await getSyncRecordsByKeys([...keysToFetch])

            // Collect purged book deletes across touched books + incoming batch
            const purgedDeletes = new Map()
            for (const ch of touchedBookHashes) {
                const delRec = existingMap.get(Keys.bookDelete(ch))
                if (delRec?.value?.purged) {
                    purgedDeletes.set(ch, delRec)
                }
            }
            for (const rec of batchMap.values()) {
                const p = parseSyncKey(rec.key)
                if (p?.kind === 'book' && p.field === 'delete') {
                    const local = existingMap.get(rec.key) || null
                    const { record: winner } = mergeSyncRecord(local, rec)
                    if (winner?.value?.purged) purgedDeletes.set(p.contentHash, winner)
                    else purgedDeletes.delete(p.contentHash)
                }
            }

            for (const [key, remoteRec] of batchMap.entries()) {
                const localRec = existingMap.get(key) || null
                // Anti-resurrection guard: ignore absent keys at or below compactedFloor
                if (!localRec && isHlcAtOrBelowFloor(remoteRec.hlc, myFloor)) {
                    continue
                }
                // Purged-book auxiliary guard
                const ch = bookContentHashFromKey(key)
                if (ch && purgedDeletes.has(ch) && isBlockedByPurgedBook(remoteRec, purgedDeletes.get(ch))) {
                    continue
                }
                const { record, changed } = mergeSyncRecord(localRec, remoteRec)
                if (changed && record) {
                    toWrite.push(record)
                }
            }

            let eff = {
                libraryChanged: false,
                devicesChanged: false,
                themesOrFontsChanged: false,
                selfWasRemoved: false,
                coverHashesToFetch: [],
                fontBlobsToFetch: [],
                newProposals: [],
                autoAckEntries: [],
                newlyAddedPeers: [],
                positionSyncEvents: [],
            }

            if (toWrite.length > 0) {
                const prevActiveDevices = new Set()
                for (const devId of touchedDeviceIds) {
                    const memRec = existingMap.get(Keys.devMember(devId))
                    if (memRec?.value?.active) {
                        prevActiveDevices.add(devId)
                    }
                }
                const { written } = await putSyncRecordsBatch(toWrite)
                eff = await this._reconcileLocalEffectsLocked(written, {
                    sourcePeerId: peerId,
                    prevActiveDevices,
                })
            }
            return eff
        })

        if (onPersisted) await onPersisted()

        if (effects.selfWasRemoved) {
            console.warn('This device was removed from the sync group by another peer; disconnecting peers.')
            await this._handleSelfRemoved()
            return
        }

        for (const ev of effects.positionSyncEvents) {
            this.callbacks.onBookPositionSynced?.(ev)
        }

        if (effects.autoAckEntries.length > 0) {
            await this._putLocalRecords(effects.autoAckEntries, {
                push: true,
                includePeerId: peerId,
            }).catch(() => {})
        }

        if (effects.devicesChanged) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            if (effects.newlyAddedPeers.length) {
                const allPeers = await getAllPeers(this.endpointId)
                const hasOnlineGw = allPeers.some(p => p.isGateway && this.onlinePeers.has(p.deviceId))
                for (const item of effects.newlyAddedPeers) {
                    if (item.isGateway || !hasOnlineGw) {
                        this.syncWithPeer(item.deviceId).catch(() => {})
                    }
                }
            }
        }

        if (effects.libraryChanged) {
            this.callbacks.onLibraryChanged?.()
        }
        if (effects.themesOrFontsChanged) {
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (effects.newProposals.length > 0) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }

        for (const coverHash of [...new Set(effects.coverHashesToFetch)]) {
            this._fetchCoverBlobFromPeer(peerId, coverHash).catch(() => {})
        }
        for (const blobHash of [...new Set(effects.fontBlobsToFetch)]) {
            this._fetchFontBlobFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _handleSelfRemoved() {
        await this._withSyncLock(async () => {
            const peers = await getAllPeers(this.endpointId)
            const now = Date.now()
            const toWrite = []
            for (const p of peers) {
                this.onlinePeers.delete(p.deviceId)
                this.peerAvailableFiles.delete(p.deviceId)
                this.node?.disconnect_peer(p.deviceId)
                const existing = await getSyncRecord(Keys.devMember(p.deviceId))
                toWrite.push({
                    key: Keys.devMember(p.deviceId),
                    hlc: hlcTickMonotonic(this.settings?.lastLocalHlc, existing?.hlc, this.endpointId || 'local', now),
                    value: { active: false },
                })
            }
            if (toWrite.length > 0) {
                await putSyncRecordsBatch(toWrite)
            }
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    /**
     * Reconcile purely local side effects after writing `syncRecords` (device
     * membership transitions, local book init/purges/proposals, active reading
     * position reconciliation, missing blob fetches, group config reload).
     * Always runs inside `_withSyncLock`.
     */
    async _reconcileLocalEffectsLocked(records, { sourcePeerId = null, prevActiveDevices = null } = {}) {
        const effects = {
            libraryChanged: false,
            devicesChanged: false,
            themesOrFontsChanged: false,
            selfWasRemoved: false,
            coverHashesToFetch: [],
            fontBlobsToFetch: [],
            newProposals: [],
            autoAckEntries: [],
            newlyAddedPeers: [],
            positionSyncEvents: [],
        }

        const touchedDevices = new Set()
        const touchedBooks = new Set()
        const touchedPositionBooks = new Set()
        const touchedFonts = []
        let touchedGroupConfig = null

        for (const rec of records) {
            const parsed = parseSyncKey(rec.key)
            if (!parsed) continue
            switch (parsed.kind) {
                case 'device':
                    touchedDevices.add(parsed.deviceId)
                    break
                case 'book':
                case 'bookDelAck':
                    touchedBooks.add(parsed.contentHash)
                    break
                case 'position':
                    touchedPositionBooks.add(parsed.contentHash)
                    effects.libraryChanged = true
                    break
                case 'bookmark':
                    effects.libraryChanged = true
                    break
                case 'theme':
                    effects.themesOrFontsChanged = true
                    break
                case 'font':
                    touchedFonts.push(rec)
                    effects.themesOrFontsChanged = true
                    break
                case 'groupConfig':
                    touchedGroupConfig = rec
                    break
            }
        }

        // 1. Device membership & profile side effects
        for (const deviceId of touchedDevices) {
            const dev = await getDeviceRecord(deviceId)
            if (!dev) continue
            const wasActive = prevActiveDevices ? prevActiveDevices.has(deviceId) : dev.active
            effects.devicesChanged = true

            if (deviceId === this.endpointId) {
                this._selfDevice = dev
                if (this.settings && (dev.name !== this.settings.deviceName || (dev.color || '') !== (this.settings.deviceColor || ''))) {
                    this.settings = { ...this.settings, deviceName: dev.name, deviceColor: dev.color || '' }
                    await saveSyncSettings(this.settings)
                }
                if (wasActive && !dev.active && sourcePeerId) {
                    effects.selfWasRemoved = true
                }
            } else if (!wasActive && dev.active && sourcePeerId) {
                effects.newlyAddedPeers.push({ deviceId, isGateway: dev.isGateway })
            } else if (wasActive && !dev.active) {
                this.onlinePeers.delete(deviceId)
                this.peerAvailableFiles.delete(deviceId)
                this.node?.disconnect_peer(deviceId)
            }
        }

        // 2. Book local side effects (purge cleanup, localBooks init, delete proposals, cover fetch)
        for (const contentHash of touchedBooks) {
            const delRec = await getSyncRecord(Keys.bookDelete(contentHash))
            if (delRec?.value?.purged) {
                const [bookRecs, posRecs, bmRecs] = await Promise.all([
                    getSyncRecordsByPrefix(`book:${contentHash}:`),
                    getSyncRecordsByPrefix(`pos:${contentHash}:`),
                    getSyncRecordsByPrefix(`bm:${contentHash}:`),
                ])
                const auxKeys = [...bookRecs, ...posRecs, ...bmRecs]
                    .filter(r => isBookAuxiliaryKey(r.key, contentHash) && hlcCompare(r.hlc, delRec.hlc) <= 0)
                    .map(r => r.key)
                await deleteSyncRecordsBatch(auxKeys, { deleteLocalBooks: [contentHash] })
                effects.libraryChanged = true
                continue
            }

            const existingLocal = await getLocalBook(contentHash)
            const isNew = !existingLocal
            const book = await getBook(contentHash)
            if (!book) continue

            const localPatch = {}
            let localDirty = isNew
            if (isNew) {
                localPatch.lastOpenedAt = book.addedAt || Date.now()
            }

            const activeDelete = isBookGloballyDeleted(book)
            if (activeDelete && book.deleteState) {
                const key = deleteProposalKey(book.deleteState)
                const alreadyAcked = this.endpointId && (book.deleteState.ackedBy || []).includes(this.endpointId)
                if (isNew && sourcePeerId) {
                    localPatch.hiddenLocally = true
                    localDirty = true
                    if (this.endpointId && !alreadyAcked) {
                        effects.autoAckEntries.push({
                            key: Keys.bookDelAck(contentHash, this.endpointId),
                            value: { proposalKey: key, acked: true },
                        })
                    }
                } else if (book.hiddenLocally) {
                    if (this.endpointId && !alreadyAcked) {
                        effects.autoAckEntries.push({
                            key: Keys.bookDelAck(contentHash, this.endpointId),
                            value: { proposalKey: key, acked: true },
                        })
                    }
                } else if (
                    sourcePeerId
                    && book.deleteState.proposedBy !== this.endpointId
                    && !book.dismissedDeleteProposals?.[key]
                    && !this._pendingProposals.has(key)
                ) {
                    const proposer = await getDeviceRecord(book.deleteState.proposedBy)
                    const proposal = {
                        contentHash,
                        bookId: contentHash,
                        title: book.title,
                        author: book.author,
                        hasFile: Boolean(book.hasFile),
                        deviceId: book.deleteState.proposedBy,
                        deviceName: proposer?.name || 'another device',
                        proposedAt: book.deleteState.proposedAt,
                        key,
                    }
                    this._pendingProposals.set(key, proposal)
                    effects.newProposals.push(proposal)
                }
            }

            if (localDirty) {
                await updateLocalBook(contentHash, localPatch)
            }
            if (isNew) touchedPositionBooks.add(contentHash)
            effects.libraryChanged = true

            const hidden = localPatch.hiddenLocally ?? book.hiddenLocally
            if (sourcePeerId && !hidden && book.coverHash && !(await hasCoverBlob(book.coverHash))) {
                effects.coverHashesToFetch.push(book.coverHash)
            }
        }

        // 3. Reconcile active reading position into localBooks
        const maxPos = this.callbacks.getMaxPositionHistory
            ? this.callbacks.getMaxPositionHistory()
            : undefined
        for (const contentHash of touchedPositionBooks) {
            const book = await getBook(contentHash)
            if (!book) continue
            const allPos = await getPositionsForBook(contentHash)
            const rec = reconcileBookActivePosition(book, allPos, {
                myDeviceId: this.endpointId,
                now: Date.now(),
                maxPositionHistory: maxPos,
            })
            if (rec.changed && rec.bookPatch) {
                await updateLocalBook(contentHash, rec.bookPatch)
                effects.libraryChanged = true
            }
            if (rec.positionChanged && rec.appliedFrom && sourcePeerId) {
                const dev = await getDeviceRecord(rec.appliedFrom.deviceId)
                effects.positionSyncEvents.push({
                    bookId: contentHash,
                    contentHash,
                    title: book.title,
                    appliedFrom: {
                        ...rec.appliedFrom,
                        deviceName: dev?.name || 'another device',
                    },
                    displacedPosition: rec.displacedPosition,
                })
            }
        }

        // 4. Queue missing font blobs
        if (sourcePeerId) {
            for (const rec of touchedFonts) {
                const val = normalizeFontValue(rec.value)
                if (!val.deleted && val.blobHash && !(await hasFontBlob(val.blobHash))) {
                    effects.fontBlobsToFetch.push(val.blobHash)
                }
            }
        }

        // 5. Reload Group Config in memory
        if (touchedGroupConfig) {
            const val = normalizeGroupConfigValue(touchedGroupConfig.value)
            this.sharedStunServers = val.stunServers
            const prevGw = this.sharedGatewayUrl
            this.sharedGatewayUrl = val.gatewayUrl
            effects.devicesChanged = true
            if (sourcePeerId && this.gwSyncMode !== 'off' && !(this.settings?.gatewayUrl || '').trim() && this.sharedGatewayUrl !== prevGw) {
                this.stop().then(() => this._applyNetworkPolicy()).catch(() => {})
            }
        }

        return effects
    }

    /**
     * Claim any offline-authored `pos:<ch>:local` records under our real
     * `endpointId` when sync first starts, and initialize `gcState`.
     */
    async _prepareSyncStateOnStart() {
        await this._withSyncLock(async () => {
            if (this.endpointId) {
                const posRecs = await getSyncRecordsByPrefix('pos:')
                const toWrite = []
                const toDelete = []
                const localBookUpdates = []
                for (const r of posRecs) {
                    const p = parseSyncKey(r.key)
                    if (p?.kind !== 'position' || p.deviceId !== 'local') continue
                    const targetKey = Keys.position(p.contentHash, this.endpointId)
                    const existing = await getSyncRecord(targetKey)
                    const candidate = {
                        key: targetKey,
                        hlc: r.hlc?.node === 'local' ? { ...r.hlc, node: this.endpointId } : r.hlc,
                        value: r.value,
                    }
                    const { record, changed } = mergeSyncRecord(existing, candidate)
                    if (changed && record) toWrite.push(record)
                    toDelete.push(r.key)
                    const localBook = await getLocalBook(p.contentHash)
                    if (localBook?.activeSource?.type === 'local' && localBook.activeSource.deviceId === 'local') {
                        localBookUpdates.push([p.contentHash, {
                            activeSource: { ...localBook.activeSource, deviceId: this.endpointId },
                        }])
                    }
                }
                if (toWrite.length > 0 || toDelete.length > 0 || localBookUpdates.length > 0) {
                    await putSyncRecordsBatch(toWrite, { deleteKeys: toDelete, localBookUpdates })
                }
            }
            await this._ensureGcStateInitializedLocked()
        })
    }

    async _ensureGcStateInitializedLocked() {
        const activeIds = []
        let gcChanged = false
        let lastLocal = this.settings?.lastLocalHlc || null
        let lastLocalChanged = false

        // Stream via cursor with O(1) RAM
        await forEachSyncRecord(r => {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member' && r.value?.active) {
                activeIds.push(p.deviceId)
            }
            if (!r?.hlc?.node || hlcIsZero(r.hlc)) return
            if (r.hlc.node === this.endpointId) {
                const nextLast = hlcMax(lastLocal, r.hlc)
                if (!lastLocal || hlcCompare(nextLast, lastLocal) > 0) {
                    lastLocal = nextLast
                    lastLocalChanged = true
                }
            }
            if (this.endpointId) {
                const res = recordSelfLocalWrite(this.gcState, this.endpointId, r.hlc)
                if (res.changed) {
                    this.gcState = res.state
                    gcChanged = true
                }
            }
        })

        if (!this.gcState.groupId && activeIds.length > 1) {
            const derived = await deriveInitialGroupId(activeIds)
            if (derived) {
                this.gcState = normalizeGcState({
                    ...this.gcState,
                    groupId: derived,
                    gen: 1,
                    genId: '',
                })
                gcChanged = true
            }
        }

        let settingsDirty = lastLocalChanged
        const nextSettings = { ...(this.settings || {}) }
        if (lastLocalChanged) nextSettings.lastLocalHlc = lastLocal
        if (this.gcState.groupId) {
            if (nextSettings.lastGroupId !== this.gcState.groupId
                || nextSettings.lastGroupGen !== this.gcState.gen
                || nextSettings.lastGroupGenId !== this.gcState.genId) {
                nextSettings.lastGroupId = this.gcState.groupId
                nextSettings.lastGroupGen = this.gcState.gen
                nextSettings.lastGroupGenId = this.gcState.genId
                settingsDirty = true
            }
        }
        const syncSettingsToSave = (settingsDirty && this.settings) ? nextSettings : undefined
        if (gcChanged || syncSettingsToSave) {
            await saveSyncMetadata({
                gcState: gcChanged ? encodeGcState(this.gcState) : undefined,
                syncSettings: syncSettingsToSave,
            })
            if (syncSettingsToSave) this.settings = syncSettingsToSave
        }
    }

    async _ensureGroupIdForPairingLocked() {
        if (!this.gcState.groupId) {
            const bytes = new Uint8Array(16)
            crypto.getRandomValues(bytes)
            const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
            this.gcState = normalizeGcState({
                ...this.gcState,
                groupId: hex,
                gen: 1,
                genId: '',
            })
            const nextSettings = {
                ...this.settings,
                lastGroupId: hex,
                lastGroupGen: 1,
                lastGroupGenId: '',
            }
            await saveSyncMetadata({
                gcState: encodeGcState(this.gcState),
                syncSettings: nextSettings,
            })
            this.settings = nextSettings
        }
        return this.gcState.groupId
    }

    _gcHeaderSummary() {
        return {
            groupId: this.gcState.groupId || '',
            gen: this.gcState.gen || 1,
            genId: this.gcState.genId || '',
        }
    }

    /**
     * Run causal-stability compaction inside `_withSyncLock`:
     * - Advances `gcFloor` from `seenMatrix` across all active devices.
     * - Step 1: marks fully-acked stable deleted books as `{ purged: true }`.
     * - Step 2: deletes purged books' auxiliary keys & all stable single-key tombstones.
     */
    async _runCompactionLocked() {
        if (!this.endpointId || !this.gcState.groupId) return { step1Written: [], deletedCount: 0 }
        const [devRecords, bookRecords] = await Promise.all([
            getSyncRecordsByPrefix('dev:'),
            getSyncRecordsByPrefix('book:'),
        ])
        const activeIds = []
        const retiredIds = []
        for (const r of devRecords) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'device' && p.field === 'member') {
                if (r.value?.active) activeIds.push(p.deviceId)
                else retiredIds.push(p.deviceId)
            }
        }
        if (!activeIds.length) return { step1Written: [], deletedCount: 0 }

        const pruned = pruneRetiredSeenRows(this.gcState, retiredIds, this.endpointId)
        this.gcState = pruned.state

        const { state: nextGc, stable, changed: floorChanged } = advanceGcFloor(this.gcState, activeIds)
        this.gcState = nextGc

        // Step 1: mark eligible deleted books as `{ purged: true }`
        const readyBooks = findBooksReadyForPurgeStep1(bookRecords, activeIds, stable)
        const step1ToWrite = []
        let lastLocal = this.settings?.lastLocalHlc || null
        let lastLocalChanged = false
        const now = Date.now()
        for (const { contentHash, deleteRecord } of readyBooks) {
            let maxBookHlc = deleteRecord.hlc
            const [bRecs, pRecs, bmRecs] = await Promise.all([
                getSyncRecordsByPrefix(`book:${contentHash}:`),
                getSyncRecordsByPrefix(`pos:${contentHash}:`),
                getSyncRecordsByPrefix(`bm:${contentHash}:`),
            ])
            for (const r of [...bRecs, ...pRecs, ...bmRecs]) {
                if (hlcCompare(r.hlc, maxBookHlc) > 0) {
                    maxBookHlc = r.hlc
                }
            }
            const hlc = hlcTickMonotonic(lastLocal, maxBookHlc, this.endpointId, now)
            const rec = {
                key: Keys.bookDelete(contentHash),
                hlc,
                value: { ...(deleteRecord.value || {}), purged: true },
            }
            step1ToWrite.push(rec)
            lastLocal = hlcMax(lastLocal, hlc)
            lastLocalChanged = true
            this.gcState = recordSelfLocalWrite(this.gcState, this.endpointId, hlc).state
        }

        let step1Written = []
        const purgedBooks = new Map()
        for (const r of bookRecords) {
            const p = parseSyncKey(r.key)
            if (p?.kind === 'book' && p.field === 'delete' && r.value?.purged) {
                purgedBooks.set(p.contentHash, r)
            }
        }
        if (step1ToWrite.length > 0) {
            const nextSettings = (lastLocalChanged && this.settings)
                ? { ...this.settings, lastLocalHlc: lastLocal }
                : undefined
            const res = await putSyncRecordsBatch(step1ToWrite, {
                syncSettings: nextSettings,
                gcState: encodeGcState(this.gcState),
            })
            step1Written = res.written
            if (nextSettings) this.settings = nextSettings
            for (const r of step1Written) {
                const p = parseSyncKey(r.key)
                if (p?.kind === 'book' && p.field === 'delete' && r.value?.purged) {
                    purgedBooks.set(p.contentHash, r)
                }
            }
        }

        // Step 2: stream records via cursor to collect purged auxiliary keys & stable single-key tombstones
        const toDelete = []
        const gcFloor = this.gcState.gcFloor
        await forEachSyncRecord(r => {
            const ch = bookContentHashFromKey(r.key)
            if (ch && purgedBooks.has(ch)) {
                const delRec = purgedBooks.get(ch)
                if (isBookAuxiliaryKey(r.key, ch) && hlcCompare(r.hlc, delRec.hlc) <= 0) {
                    toDelete.push(r.key)
                    return
                }
            }
            if (isPurgeableTombstone(r) && isHlcAtOrBelowFloor(r.hlc, gcFloor)) {
                toDelete.push(r.key)
            }
        })
        const orphanPlan = toDelete.length > 0
            ? await this._planOrphanedLocalCleanupLocked(toDelete)
            : { deleteLocalBooks: [], deletePeerMetaIds: [] }
        const stalePeerMetaIds = await this._collectStalePeerMetaIdsLocked(activeIds)
        const allDeletePeerMetaIds = [...new Set([...orphanPlan.deletePeerMetaIds, ...stalePeerMetaIds])]
        const saveGcNow = pruned.changed || floorChanged || (step1Written.length === 0 && toDelete.length > 0)

        let deletedCount = 0
        if (toDelete.length > 0 || allDeletePeerMetaIds.length > 0 || saveGcNow) {
            deletedCount = await deleteSyncRecordsBatch(toDelete, {
                deleteLocalBooks: orphanPlan.deleteLocalBooks,
                deletePeerMetaIds: allDeletePeerMetaIds,
                gcState: saveGcNow ? encodeGcState(this.gcState) : undefined,
            })
        }
        this._pruneStalePeerMemoryMaps(activeIds)

        return { step1Written: step1Written.map(stripSeq), deletedCount }
    }

    async _collectStalePeerMetaIdsLocked(activeIds = []) {
        const keep = new Set(activeIds)
        if (this.endpointId) keep.add(this.endpointId)
        for (const devId of Object.keys(this.gcState?.seenMatrix || {})) {
            keep.add(devId)
        }
        const metaIds = await getAllPeerMetaIds()
        return metaIds.filter(devId => !keep.has(devId))
    }

    _pruneStalePeerMemoryMaps(activeIds = []) {
        const keep = new Set(activeIds)
        if (this.endpointId) keep.add(this.endpointId)
        for (const devId of Object.keys(this.gcState?.seenMatrix || {})) {
            keep.add(devId)
        }
        for (const map of [this.peerLocalFilesHash, this.peerAvailableFiles, this.peerLastRemoteSeq, this.peerRelayHints]) {
            for (const pid of [...map.keys()]) {
                if (!keep.has(pid)) {
                    map.delete(pid)
                }
            }
        }
    }

    /**
     * Plan orphaned `localBooks`/`bookFiles` and `peerMeta` deletions for a
     * batch of `syncRecords` keys about to be deleted, so they can be committed
     * atomically inside the same IndexedDB transaction.
     */
    async _planOrphanedLocalCleanupLocked(deletedKeys) {
        const deletedSet = new Set(deletedKeys)
        const candidateBooks = new Set()
        const deletePeerMetaIds = new Set()
        for (const key of deletedKeys) {
            const p = parseSyncKey(key)
            if (!p) continue
            if (p.kind === 'book' && (p.field === 'delete' || p.field === 'meta')) {
                candidateBooks.add(p.contentHash)
            } else if (p.kind === 'device' && p.field === 'member') {
                deletePeerMetaIds.add(p.deviceId)
            }
        }
        const deleteLocalBooks = []
        for (const ch of candidateBooks) {
            const metaKey = Keys.bookMeta(ch)
            if (deletedSet.has(metaKey) || !(await getSyncRecord(metaKey))) {
                deleteLocalBooks.push(ch)
            }
        }
        return {
            deleteLocalBooks,
            deletePeerMetaIds: [...deletePeerMetaIds],
        }
    }

    async _gcLocalBlobs() {
        try {
            const [books, fonts, coverHashes, fontHashes] = await Promise.all([
                getAllBookRecords(),
                getAllFontRecords(),
                getAllCoverBlobHashes(),
                getAllFontBlobHashes(),
            ])
            const liveCovers = new Set()
            for (const b of books) {
                if (b && !b.hiddenLocally && b.coverHash) liveCovers.add(b.coverHash)
            }
            for (const ch of coverHashes) {
                if (!liveCovers.has(ch)) await deleteCoverBlob(ch)
            }
            const liveFonts = new Set()
            for (const f of fonts) {
                if (f && !f.deleted && f.blobHash) liveFonts.add(f.blobHash)
            }
            for (const fh of fontHashes) {
                if (!liveFonts.has(fh)) await deleteFontBlob(fh)
            }
        } catch (err) {
            console.debug('Local blob GC skipped:', err)
        }
    }

    async getCompactionStatus() {
        const activeDevices = []
        let tombstoneCount = 0
        let retiredDeviceCount = 0
        const [allDevices] = await Promise.all([
            getAllDeviceRecords(),
            forEachSyncRecord(r => {
                const p = parseSyncKey(r.key)
                if (p?.kind === 'device' && p.field === 'member') {
                    if (r.value?.active) activeDevices.push(p.deviceId)
                    else {
                        retiredDeviceCount += 1
                        tombstoneCount += 1
                    }
                } else if (isPurgeableTombstone(r)) {
                    tombstoneCount += 1
                } else if (p?.kind === 'book' && p.field === 'delete') {
                    const prop = Number(r.value?.proposedAt) || 0
                    const canc = Number(r.value?.cancelledAt) || 0
                    if (prop > 0 && prop > canc) tombstoneCount += 1
                }
            }),
        ])

        // Identify active peers that are behind our seen vector (blocking automatic compaction)
        const devMap = new Map(allDevices.map(d => [d.deviceId, d]))
        const selfSeen = this.gcState.seenMatrix[this.endpointId] || {}
        const blockingPeers = []
        if (tombstoneCount > retiredDeviceCount) {
            for (const devId of activeDevices) {
                if (devId === this.endpointId) continue
                const peerRow = this.gcState.seenMatrix[devId] || {}
                let behind = false
                for (const [origin, sHlc] of Object.entries(selfSeen)) {
                    const pHlc = peerRow[origin]
                    if (!pHlc || hlcCompare(pHlc, sHlc) < 0) {
                        behind = true
                        break
                    }
                }
                if (behind) {
                    const dev = devMap.get(devId)
                    blockingPeers.push({
                        deviceId: devId,
                        name: dev?.name || 'Paired Device',
                        lastSeenAt: this.getPeerLastSeenAt(dev || { deviceId: devId }),
                    })
                }
            }
        }

        return {
            groupId: this.gcState.groupId || '',
            gen: this.gcState.gen || 1,
            tombstoneCount,
            retiredDeviceCount,
            blockingPeers,
        }
    }

    /**
     * Explicit Generation Rollover (triggered from Sync Settings "Compact & Clear History").
     * Purges all tombstones, hidden globally-deleted books, retired devices, and old gcFloor,
     * bumping `(gen, genId)` so online peers and gateways roll over cleanly.
     */
    async rollGeneration() {
        const result = await this._withSyncLock(async () => {
            await this._ensureGroupIdForPairingLocked()
            const groupId = this.gcState.groupId
            const newGen = (this.gcState.gen || 1) + 1
            const newGenId = `${this.endpointId || 'local'}:${Date.now()}`

            const [devRecords, bookRecords, allBooks] = await Promise.all([
                getSyncRecordsByPrefix('dev:'),
                getSyncRecordsByPrefix('book:'),
                getAllBookRecords(),
            ])
            const bookByHash = new Map(allBooks.map(b => [b.contentHash, b]))

            const retiredDevices = new Set()
            const purgeBooks = new Set()
            for (const r of devRecords) {
                const p = parseSyncKey(r.key)
                if (p?.kind === 'device' && p.field === 'member' && !r.value?.active) {
                    retiredDevices.add(p.deviceId)
                }
            }
            for (const r of bookRecords) {
                const p = parseSyncKey(r.key)
                if (p?.kind === 'book' && p.field === 'delete') {
                    const prop = Number(r.value?.proposedAt) || 0
                    const canc = Number(r.value?.cancelledAt) || 0
                    const localBook = bookByHash.get(p.contentHash)
                    if (r.value?.purged || (prop > 0 && prop > canc && (!localBook || localBook.hiddenLocally))) {
                        purgeBooks.add(p.contentHash)
                    }
                }
            }

            const toDelete = []
            await forEachSyncRecord(r => {
                const p = parseSyncKey(r.key)
                if (!p) return
                if (isPurgeableTombstone(r)) {
                    toDelete.push(r.key)
                    return
                }
                const ch = bookContentHashFromKey(r.key)
                if (ch && purgeBooks.has(ch)) {
                    toDelete.push(r.key)
                    return
                }
                if ((p.kind === 'device' || p.kind === 'settings') && retiredDevices.has(p.deviceId)) {
                    toDelete.push(r.key)
                }
            })

            const orphanPlan = toDelete.length > 0
                ? await this._planOrphanedLocalCleanupLocked(toDelete)
                : { deleteLocalBooks: [], deletePeerMetaIds: [] }

            // Reset gcState for the new generation
            const selfRow = {}
            const lastLocal = this.settings?.lastLocalHlc
            if (lastLocal && !hlcIsZero(lastLocal) && lastLocal.node) {
                selfRow[lastLocal.node] = lastLocal
            }
            const nextGc = normalizeGcState({
                groupId,
                gen: newGen,
                genId: newGenId,
                seenMatrix: this.endpointId && Object.keys(selfRow).length ? { [this.endpointId]: selfRow } : {},
                gcFloor: {},
            })

            const latestSeq = await getLatestSyncSeq()
            const nextSettings = {
                ...this.settings,
                lastGroupId: groupId,
                lastGroupGen: newGen,
                lastGroupGenId: newGenId,
                lastSyncedSeq: latestSeq,
            }

            // Prepare atomic generation stamp for surviving non-hidden books
            const deletedBookSet = new Set(orphanPlan.deleteLocalBooks)
            const existingBooks = await getAllBookRecords()
            const localBookUpdates = []
            for (const b of existingBooks) {
                if (b?.contentHash && !b.hiddenLocally && !deletedBookSet.has(b.contentHash) && !purgeBooks.has(b.contentHash)) {
                    if (b.syncedGroupId !== groupId || b.syncedGen !== newGen) {
                        localBookUpdates.push([b.contentHash, { syncedGroupId: groupId, syncedGen: newGen }])
                    }
                }
            }

            const activeAfterRoll = (await getAllDeviceRecords())
                .filter(d => d?.deviceId && isDeviceActive(d) && !retiredDevices.has(d.deviceId))
                .map(d => d.deviceId)
            const keepPeerSet = new Set(activeAfterRoll)
            if (this.endpointId) keepPeerSet.add(this.endpointId)
            const stalePeerIds = (await getAllPeerMetaIds()).filter(pid => !keepPeerSet.has(pid))
            const allDeletePeerMetaIds = [...new Set([...orphanPlan.deletePeerMetaIds, ...stalePeerIds])]

            // Atomically commit sync record deletes, local book cleanups & generation stamps,
            // peerMeta pruning/seq reset, new gcState, and updated syncSettings in ONE transaction.
            await deleteSyncRecordsBatch(toDelete, {
                deleteLocalBooks: orphanPlan.deleteLocalBooks,
                localBookUpdates,
                deletePeerMetaIds: allDeletePeerMetaIds,
                clearPeerLastRemoteSeqs: true,
                gcState: encodeGcState(nextGc),
                syncSettings: nextSettings,
            })

            this.gcState = nextGc
            this.settings = nextSettings
            this.peerLastRemoteSeq.clear()
            this._pruneStalePeerMemoryMaps(activeAfterRoll)

            return { gen: newGen, purgedCount: toDelete.length }
        })

        await this._gcLocalBlobs()
        this.callbacks.onLibraryChanged?.()
        this.callbacks.onThemesOrFontsChanged?.()
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.node) {
            this.syncAllPeers().catch(() => {})
        }
        return result
    }

    async _ensureSelfDeviceRecord({ reactivate = false } = {}) {
        if (!this.endpointId) return null
        const effectiveRelay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

        const entries = []
        const [memberRec, profileRec, relayRec] = await Promise.all([
            getSyncRecord(Keys.devMember(this.endpointId)),
            getSyncRecord(Keys.devProfile(this.endpointId)),
            getSyncRecord(Keys.devRelay(this.endpointId)),
        ])

        if (!memberRec || (reactivate && !memberRec.value?.active)) {
            entries.push({
                key: Keys.devMember(this.endpointId),
                value: { active: true },
            })
        }
        if (!profileRec) {
            entries.push({
                key: Keys.devProfile(this.endpointId),
                value: {
                    name: this.settings.deviceName || guessDefaultDeviceName(),
                    color: this.settings.deviceColor || '',
                    isGateway: false,
                },
            })
        }
        if (!relayRec || (relayRec.value?.relayUrl || '') !== effectiveRelay) {
            entries.push({
                key: Keys.devRelay(this.endpointId),
                value: { relayUrl: effectiveRelay },
            })
        }

        if (entries.length > 0) {
            await this._putLocalRecords(entries, { push: Boolean(this.node) })
        }

        const selfDev = await getDeviceRecord(this.endpointId)
        this._selfDevice = selfDev
        if (selfDev && (selfDev.name !== this.settings.deviceName || (selfDev.color || '') !== (this.settings.deviceColor || ''))) {
            this.settings = { ...this.settings, deviceName: selfDev.name, deviceColor: selfDev.color || '' }
            await saveSyncSettings(this.settings)
        }
        return selfDev
    }

    async updateDeviceProfile(targetDeviceId, { name, color }) {
        if (!targetDeviceId) return null
        const existing = await getDeviceRecord(targetDeviceId)
        if (!existing) return null
        const nextName = name !== undefined ? (name.trim() || existing.name || 'Device') : existing.name
        const nextColor = color !== undefined ? color.trim() : (existing.color || '')
        if (nextName === existing.name && nextColor === (existing.color || '')) return existing

        await this._putLocalRecords([{
            key: Keys.devProfile(targetDeviceId),
            value: {
                name: nextName,
                color: nextColor,
                isGateway: Boolean(existing.isGateway),
            },
        }], { push: true, entityKey: `dev:${targetDeviceId}` })

        const updated = await getDeviceRecord(targetDeviceId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this.callbacks.onLibraryChanged?.()
        return updated
    }

    async updateConfig({ deviceName, deviceColor, relayUrl, gatewayUrl, stunServers }) {
        const relayChanged = relayUrl !== undefined && relayUrl.trim() !== (this.settings.relayUrl || '').trim()
        const gwChanged = gatewayUrl !== undefined && gatewayUrl.trim() !== (this.settings.gatewayUrl || '').trim()
        if (relayUrl !== undefined) {
            this.settings = { ...this.settings, relayUrl: relayUrl.trim() }
            await saveSyncSettings(this.settings)
        }
        if (gatewayUrl !== undefined) {
            this.settings = { ...this.settings, gatewayUrl: gatewayUrl.trim() }
            await saveSyncSettings(this.settings)
        }
        if (stunServers !== undefined) {
            this.settings = { ...this.settings, stunServers: stunServers.trim() }
            await saveSyncSettings(this.settings)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }

        if (deviceName !== undefined || deviceColor !== undefined) {
            if (this.endpointId) {
                await this.updateDeviceProfile(this.endpointId, {
                    ...(deviceName !== undefined ? { name: deviceName.trim() || guessDefaultDeviceName() } : {}),
                    ...(deviceColor !== undefined ? { color: deviceColor.trim() } : {}),
                })
            } else {
                this.settings = {
                    ...this.settings,
                    ...(deviceName !== undefined ? { deviceName: deviceName.trim() || guessDefaultDeviceName() } : {}),
                    ...(deviceColor !== undefined ? { color: deviceColor.trim() } : {}),
                }
                await saveSyncSettings(this.settings)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if ((relayChanged && this._activeTransport === 'iroh') || (gwChanged && this.gwSyncMode !== 'off')) {
            await this.stop()
            await this._applyNetworkPolicy()
        }
    }

    // -------------------------------------------------------------------------
    // Synced Themes, Fonts, Group Config & Per-Device Settings API
    // -------------------------------------------------------------------------

    async deleteDevicePositionForBook(contentHash, deviceId) {
        if (!contentHash || !deviceId) return
        await this._putLocalRecords([{
            key: Keys.position(contentHash, deviceId),
            value: normalizePositionValue({ deleted: true }),
        }], { push: Boolean(this.node), entityKey: Keys.position(contentHash, deviceId) })
    }

    async saveAndSyncTheme(themeObj) {
        if (!themeObj?.id) return null
        const val = normalizeThemeValue({ ...themeObj, deleted: false })
        await this._putLocalRecords([{
            key: Keys.theme(themeObj.id),
            value: val,
        }], { push: true, entityKey: `theme:${themeObj.id}` })
        return getThemeRecord(themeObj.id)
    }

    async deleteAndSyncTheme(themeId) {
        if (!themeId) return
        const existing = await getThemeRecord(themeId)
        if (!existing) return
        const val = normalizeThemeValue({ ...existing, deleted: true })
        await this._putLocalRecords([{
            key: Keys.theme(themeId),
            value: val,
        }], { push: true, entityKey: `theme:${themeId}` })
    }

    async saveAndSyncFont({ id, name, kind, bytes, blob, mimeType }) {
        const rawBytes = bytes instanceof Uint8Array
            ? bytes
            : (blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer()) : null)
        if (!rawBytes || rawBytes.byteLength === 0) return null
        const resolvedMime = mimeType
            || (kind === 'css' ? FONT_BUNDLE_MIME : detectFontMime(rawBytes))
        const fontBlob = blob instanceof Blob ? blob : new Blob([rawBytes], { type: resolvedMime })
        const blobHash = await sha256Hex(rawBytes)
        await saveFontBlob(blobHash, fontBlob, resolvedMime)

        const all = await getAllFontRecords()
        const fontId = id || Date.now().toString(36)
        const entries = []
        for (const existing of all) {
            if (!existing.deleted && existing.name === name && existing.id !== fontId) {
                entries.push({
                    key: Keys.font(existing.id),
                    value: normalizeFontValue({ ...existing, deleted: true }),
                })
            }
        }
        entries.push({
            key: Keys.font(fontId),
            value: normalizeFontValue({
                name: name || 'Custom Font',
                kind: kind === 'css' ? 'css' : 'file',
                blobHash,
                blobSize: rawBytes.byteLength,
                deleted: false,
            }),
        })
        await this._putLocalRecords(entries, { push: true, entityKey: `font:${fontId}` })
        return getFontRecord(fontId)
    }

    async deleteAndSyncFont(fontId) {
        if (!fontId) return
        const existing = await getFontRecord(fontId)
        if (!existing) return
        await this._putLocalRecords([{
            key: Keys.font(fontId),
            value: normalizeFontValue({ ...existing, deleted: true }),
        }], { push: true, entityKey: `font:${fontId}` })
    }

    notifyLocalReaderSettingsChanged(readerSettings) {
        if (!this.endpointId) return
        if (this.settingsPushTimer) clearTimeout(this.settingsPushTimer)
        this.settingsPushTimer = setTimeout(() => {
            this.settingsPushTimer = null
            this._saveAndPushLocalSettings(readerSettings).catch(() => {})
        }, SETTINGS_DEBOUNCE_MS)
    }

    async _saveAndPushLocalSettings(readerSettings) {
        if (!this.endpointId) return
        const syncable = extractSyncableReaderSettings(readerSettings)
        await this._putLocalRecords([{
            key: Keys.settings(this.endpointId),
            value: syncable,
        }], { push: true, entityKey: `settings:${this.endpointId}` })
    }

    async setSharedStunServers(stunServers) {
        const value = String(stunServers || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const nextVal = normalizeGroupConfigValue({
            stunServers: value,
            gatewayUrl: typeof existing?.gatewayUrl === 'string' ? existing.gatewayUrl : this.sharedGatewayUrl,
        })
        await this._putLocalRecords([{
            key: Keys.groupConfig(),
            value: nextVal,
        }], { push: true, entityKey: 'groupConfig' })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        return getGroupConfig()
    }

    async setSharedGatewayUrl(gatewayUrl) {
        const value = String(gatewayUrl || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const prevEffective = this.gatewayUrl
        const nextVal = normalizeGroupConfigValue({
            stunServers: typeof existing?.stunServers === 'string' ? existing.stunServers : this.sharedStunServers,
            gatewayUrl: value,
        })
        await this._putLocalRecords([{
            key: Keys.groupConfig(),
            value: nextVal,
        }], { push: true, entityKey: 'groupConfig' })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        if (this.gwSyncMode !== 'off' && this.gatewayUrl !== prevEffective) {
            await this.stop()
            await this._applyNetworkPolicy()
        }
        return getGroupConfig()
    }

    // -------------------------------------------------------------------------
    // Node Lifecycle
    // -------------------------------------------------------------------------

    async start(preferredTransport = null) {
        if (this.node) return
        if (this._startPromise) return this._startPromise
        this._startPromise = this._startImpl(preferredTransport).finally(() => {
            this._startPromise = null
        })
        return this._startPromise
    }

    async _startImpl(preferredTransport = null) {
        if (this.node) return
        this._setStatus('starting')
        const transport = preferredTransport
            || (this.canP2pSyncNow() ? 'iroh' : (this.canGwSyncNow() ? 'gateway' : (this.syncMode !== 'off' ? 'iroh' : 'gateway')))

        if (transport === 'gateway') {
            try {
                if (!this.gatewayUrl) {
                    throw new Error('Gateway address is not configured')
                }
                if (!Array.isArray(this.settings.secretKey) || this.settings.secretKey.length !== 32) {
                    const bytes = new Uint8Array(32)
                    crypto.getRandomValues(bytes)
                    this.settings = { ...this.settings, secretKey: Array.from(bytes) }
                    await saveSyncSettings(this.settings)
                }
                const secretBytes = new Uint8Array(this.settings.secretKey)
                const { privateKey, endpointId } = await importEd25519Key(secretBytes)
                this.endpointId = endpointId
                if (this.settings.endpointId !== this.endpointId) {
                    this.settings = { ...this.settings, endpointId: this.endpointId }
                    await saveSyncSettings(this.settings)
                }

                const node = new GatewayNode(this.endpointId, privateKey, this.gatewayUrl)
                this.node = node
                this._activeTransport = 'gateway'
                this.relayUrl = ''

                await this._prepareSyncStateOnStart()
                await this._ensureSelfDeviceRecord()

                node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                    this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                        console.warn('Incoming gateway sync stream error:', err)
                    })
                })
                node.set_on_peer_status((peerId, online) => {
                    if (online) this.onlinePeers.add(peerId)
                    else {
                        this.onlinePeers.delete(peerId)
                        this._clearPendingUploadRequests(false, peerId)
                    }
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                })

                const connected = await node.wait_online(10_000)
                this.relayUrl = ''
                await this._ensureSelfDeviceRecord()
                this._setStatus(connected ? 'online' : 'offline')

                if (!(await getSyncRecord(Keys.settings(this.endpointId)))) {
                    const readerSettings = await getSettings()
                    await this._putLocalRecords([{
                        key: Keys.settings(this.endpointId),
                        value: extractSyncableReaderSettings(readerSettings),
                    }])
                }

                await this._emitPendingDeleteProposals()
                this._startReconnectLoop()
                this.syncAllPeers()
            } catch (err) {
                console.error('Failed to start gateway sync node:', err)
                this._activeTransport = ''
                this._setStatus('error', err?.message || String(err))
            }
            return
        }

        try {
            const mod = await loadWasmModule()
            if (!Array.isArray(this.settings.secretKey) || this.settings.secretKey.length !== 32) {
                const bytes = new Uint8Array(32)
                crypto.getRandomValues(bytes)
                this.settings = { ...this.settings, secretKey: Array.from(bytes) }
                await saveSyncSettings(this.settings)
            }
            const secretBytes = new Uint8Array(this.settings.secretKey)
            const customRelay = this.settings.relayUrl?.trim() || null
            const node = await mod.SyncNode.create(secretBytes, customRelay)
            this.node = node
            this._activeTransport = 'iroh'
            this.endpointId = node.endpoint_id()
            if (this.settings.endpointId !== this.endpointId) {
                this.settings = { ...this.settings, endpointId: this.endpointId }
                await saveSyncSettings(this.settings)
            }

            await this._prepareSyncStateOnStart()
            await this._ensureSelfDeviceRecord()

            node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                    console.warn('Incoming sync stream error:', err)
                })
            })
            node.set_on_peer_status((peerId, online) => {
                if (online) this.onlinePeers.add(peerId)
                else {
                    this.onlinePeers.delete(peerId)
                    this._clearPendingUploadRequests(false, peerId)
                }
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            })

            const relay = await Promise.race([
                node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 10_000)),
            ])
            this.relayUrl = relay || node.relay_url() || this.settings.relayUrl || ''
            await this._ensureSelfDeviceRecord()
            this._setStatus(this.relayUrl ? 'online' : 'offline')

            if (!(await getSyncRecord(Keys.settings(this.endpointId)))) {
                const readerSettings = await getSettings()
                await this._putLocalRecords([{
                    key: Keys.settings(this.endpointId),
                    value: extractSyncableReaderSettings(readerSettings),
                }])
            }

            await this._emitPendingDeleteProposals()
            this._startReconnectLoop()
            this.syncAllPeers()
        } catch (err) {
            console.error('Failed to start Iroh sync node:', err)
            this._setStatus('error', err?.message || String(err))
        }
    }

    async stop() {
        this.cancelPairingSession()
        this._clearPendingUploadRequests(false)
        this._approvedUploads.clear()
        this._preparingUploads = 0
        if (this.reconnectTimer) {
            clearInterval(this.reconnectTimer)
            this.reconnectTimer = null
        }
        for (const timer of this.positionPushTimers.values()) clearTimeout(timer)
        this.positionPushTimers.clear()
        if (this.settingsPushTimer) {
            clearTimeout(this.settingsPushTimer)
            this.settingsPushTimer = null
        }
        this.onlinePeers.clear()
        this.peerErrors.clear()
        this.syncingPeers.clear()

        if (this.node) {
            const n = this.node
            this.node = null
            this._activeTransport = ''
            try { await n.close() } catch { /* ignore */ }
        }
        this.relayUrl = ''
        this._setStatus('disabled')
    }

    _startReconnectLoop() {
        if (this.reconnectTimer) clearInterval(this.reconnectTimer)
        this.reconnectTimer = setInterval(() => {
            if (!this.node || document.visibilityState !== 'visible') return
            if (this._activeTransport === 'gateway') {
                if (!this.node.is_connected?.()) {
                    this.node.wait_online(8_000).then(ok => {
                        if (ok) {
                            this._setStatus('online')
                            this.syncAllPeers({ onlyOffline: true })
                        }
                    }).catch(() => {})
                } else {
                    this.syncAllPeers({ onlyOffline: true })
                }
                return
            }
            const r = this.node.relay_url()
            if (r && r !== this.relayUrl) {
                this.relayUrl = r
                this._ensureSelfDeviceRecord().catch(() => {})
                this._setStatus('online')
            }
            this.syncAllPeers({ onlyOffline: true })
        }, RECONNECT_INTERVAL_MS)
    }

    async _emitPendingDeleteProposals() {
        const books = await getAllBookRecords()
        let foundAny = false
        for (const b of books) {
            if (!b?.contentHash || b.hiddenLocally || !isBookGloballyDeleted(b)) continue
            const ds = normalizeDeleteState(b.deleteState)
            if (!ds || ds.proposedBy === this.endpointId) continue
            const key = deleteProposalKey(ds)
            if (!key || b.dismissedDeleteProposals?.[key] || this._pendingProposals.has(key)) continue
            const proposer = await getDeviceRecord(ds.proposedBy)
            this._pendingProposals.set(key, {
                contentHash: b.contentHash,
                bookId: b.id,
                title: b.title,
                author: b.author,
                hasFile: Boolean(b.hasFile),
                deviceId: ds.proposedBy,
                deviceName: proposer?.name || 'another device',
                proposedAt: ds.proposedAt,
                key,
            })
            foundAny = true
        }
        if (foundAny) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }
    }

    async prepareNewBookMetadata(file, coverBlob) {
        const buf = await file.arrayBuffer()
        const contentHash = await sha256Hex(buf)
        let coverHash = null
        let coverHlc = { wall: 0, counter: 0, node: '' }
        const now = Date.now()
        if (coverBlob) {
            const compressed = await compressCoverForSync(coverBlob)
            if (compressed) {
                coverHash = compressed.hash
                coverHlc = { wall: now, counter: 0, node: this.endpointId || 'local' }
                await saveCoverBlob(compressed.hash, compressed.blob, compressed.mimeType)
            }
        }
        return {
            contentHash,
            fileSize: file.size,
            mimeType: file.type || '',
            coverHash,
            coverHlc,
            metaHlc: { wall: now, counter: 0, node: this.endpointId || 'local' },
            completedHlc: { wall: 0, counter: 0, node: '' },
        }
    }

    // -------------------------------------------------------------------------
    // Pairing (Protocol v9)
    // -------------------------------------------------------------------------

    async startPairingSession() {
        if (!this.isEnabled) {
            throw new Error('Enable P2P Sync or GW Sync first to show a pairing code')
        }
        if (!this.node) {
            await this.start()
        }
        if (!this.node) throw new Error(this.lastError || 'Sync node could not start')

        // NEVER copy GatewayNode's WebSocket URL into this.relayUrl!
        if (this._activeTransport !== 'gateway' && !this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) {
                this._setStatus('online')
            }
        }
        await this._ensureSelfDeviceRecord({ reactivate: true })
        await this._withSyncLock(() => this._ensureGroupIdForPairingLocked())

        const secret = randomSecretBase64Url(16)
        const expiresAt = Date.now() + PAIRING_TTL_MS
        const localGw = (this.settings.gatewayUrl || '').trim()
        const sharedGw = (this.sharedGatewayUrl || '').trim()
        const payload = {
            v: PROTOCOL_VERSION,
            id: this.endpointId,
            r: this._activeTransport === 'gateway' ? '' : (this.relayUrl || ''),
            s: secret,
            n: this.deviceName,
            ...(this.deviceColor ? { c: this.deviceColor } : {}),
            ...(this.settings.relayUrl?.trim() ? { cr: true } : {}),
            ...(localGw ? { gwl: localGw } : (sharedGw ? { gw: sharedGw } : {})),
        }
        const code = PAIRING_PREFIX + toBase64Url(JSON.stringify(payload))
        this.activePairing = { secret, expiresAt, code }
        return { code, expiresAt, endpointId: this.endpointId, relayUrl: this.relayUrl }
    }

    cancelPairingSession() {
        this.activePairing = null
    }

    _serializeDeviceWire(dev) {
        return {
            deviceId: dev.deviceId,
            name: dev.name || 'Paired Device',
            color: dev.color || '',
            relayUrl: dev.relayUrl || '',
            isGateway: Boolean(dev.isGateway),
        }
    }

    async _recordPairedDevice(deviceId, info, { push = true } = {}) {
        const relayUrl = info?.relayUrl || ''
        if (relayUrl) this.peerRelayHints.set(deviceId, relayUrl)
        const entries = [
            { key: Keys.devMember(deviceId), value: { active: true } },
            {
                key: Keys.devProfile(deviceId),
                value: {
                    name: info?.name || 'Paired Device',
                    color: info?.color || '',
                    isGateway: Boolean(info?.isGateway),
                },
            },
        ]
        // Only seed relay if no record exists yet (owning device remains authoritative)
        if (!(await getSyncRecord(Keys.devRelay(deviceId))) && relayUrl) {
            entries.push({
                key: Keys.devRelay(deviceId),
                hlc: { wall: Date.now(), counter: 0, node: deviceId },
                value: { relayUrl },
            })
        }
        await this._putLocalRecords(entries, { push })
        await setPeerLastSeen(deviceId, Date.now())
        return getDeviceRecord(deviceId)
    }

    async pairWithCode(rawCode, { confirmRelaySwitch } = {}) {
        const ticket = parsePairingCode(rawCode)

        const ticketRelay = (ticket.relayUrl || '').trim()
        const currentRelay = (this.settings.relayUrl || '').trim()
        if (ticket.customRelay && ticketRelay) {
            let shouldAdopt = false
            if (!currentRelay) {
                shouldAdopt = true
            } else if (normalizeRelayUrl(currentRelay) !== normalizeRelayUrl(ticketRelay)) {
                shouldAdopt = confirmRelaySwitch
                    ? Boolean(await confirmRelaySwitch(currentRelay, ticketRelay))
                    : false
            }
            if (shouldAdopt) {
                this.settings = { ...this.settings, relayUrl: ticketRelay }
                await saveSyncSettings(this.settings)
                if (this.node) await this.stop()
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if (ticket.gatewayUrl) {
            if (ticket.gatewayShared) {
                if (!this.sharedGatewayUrl) {
                    this.sharedGatewayUrl = ticket.gatewayUrl
                    if (!(await getSyncRecord(Keys.groupConfig()))) {
                        await putSyncRecordsBatch([{
                            key: Keys.groupConfig(),
                            hlc: { wall: 0, counter: 0, node: '' },
                            value: normalizeGroupConfigValue({
                                stunServers: this.sharedStunServers,
                                gatewayUrl: ticket.gatewayUrl,
                            }),
                        }])
                    }
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                }
            } else if (!(this.settings.gatewayUrl || '').trim()) {
                this.settings = { ...this.settings, gatewayUrl: ticket.gatewayUrl }
                await saveSyncSettings(this.settings)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if (!this.isEnabled) {
            throw new Error('Enable P2P Sync or GW Sync first to pair with another device')
        }
        if (!this.node) {
            await this.start()
        }
        if (!this.node) throw new Error(this.lastError || 'Sync node could not start')
        if (ticket.endpointId === this.endpointId) {
            throw new Error('Cannot pair a device with itself')
        }

        if (this._activeTransport !== 'gateway' && !this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) this._setStatus('online')
        }
        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        const hadNoGroup = !this.gcState.groupId

        if (this._activeTransport === 'gateway') {
            const gwId = this.node.gateway_endpoint_id?.() || ''
            if (gwId && ticket.endpointId !== gwId) {
                const knownGw = await getDeviceRecord(gwId)
                const isPairedWithGw = isDeviceActive(knownGw)
                let gwResp
                if (isPairedWithGw) {
                    gwResp = await this.node.send_rpc(
                        gwId,
                        null,
                        JSON.stringify({
                            type: 'PAIR_WITH_CODE',
                            v: PROTOCOL_VERSION,
                            code: rawCode.trim(),
                        }),
                        null,
                    )
                } else {
                    gwResp = await this.node.send_rpc(
                        gwId,
                        null,
                        JSON.stringify({
                            type: 'PAIR_REQUEST',
                            v: PROTOCOL_VERSION,
                            targetId: ticket.endpointId,
                            secret: ticket.secret,
                            device: this._serializeDeviceWire(selfDev),
                            ...this._gcHeaderSummary(),
                        }),
                        null,
                    )
                }
                const gwHeader = JSON.parse(gwResp.headerJson)
                if (!gwHeader.ok) {
                    throw new Error(gwHeader.error || 'Gateway pairing failed')
                }
                if (hadNoGroup) this._justJoinedGroup = true
                if (gwHeader.gateway?.deviceId) {
                    await this._recordPairedDevice(gwHeader.gateway.deviceId, {
                        ...gwHeader.gateway,
                        isGateway: true,
                    }, { push: false })
                }
                const remoteDev = gwHeader.device || {}
                const peerId = remoteDev.deviceId || ticket.endpointId
                const peer = await this._recordPairedDevice(peerId, {
                    name: remoteDev.name || ticket.deviceName || 'Paired Device',
                    color: remoteDev.color || ticket.deviceColor || '',
                    relayUrl: remoteDev.relayUrl || ticket.relayUrl || '',
                    isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
                }, { push: false })
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this.syncWithPeer(gwId).catch(() => {})
                return peer
            }
        }

        const resp = await this.node.send_rpc(
            ticket.endpointId,
            ticket.relayUrl || null,
            JSON.stringify({
                type: 'PAIR_REQUEST',
                v: PROTOCOL_VERSION,
                secret: ticket.secret,
                device: this._serializeDeviceWire(selfDev),
                ...this._gcHeaderSummary(),
            }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok) {
            throw new Error(header.error || 'Pairing rejected')
        }

        if (hadNoGroup) this._justJoinedGroup = true
        const remoteDev = header.device || {}
        const peer = await this._recordPairedDevice(ticket.endpointId, {
            name: remoteDev.name || ticket.deviceName || 'Paired Device',
            color: remoteDev.color || ticket.deviceColor || '',
            relayUrl: remoteDev.relayUrl || ticket.relayUrl || '',
            isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
        }, { push: !hadNoGroup })

        this.onlinePeers.add(peer.deviceId)
        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this.syncWithPeer(peer.deviceId).catch(err => console.warn('Initial sync failed:', err))
        return peer
    }

    async removePeer(deviceId) {
        await this._putLocalRecords([{
            key: Keys.devMember(deviceId),
            value: { active: false },
        }], { push: true, entityKey: `dev:${deviceId}` })

        this.onlinePeers.delete(deviceId)
        this.peerErrors.delete(deviceId)
        this.peerAvailableFiles.delete(deviceId)
        this.peerRelayHints.delete(deviceId)
        this.node?.disconnect_peer(deviceId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
    }

    async removeSelf() {
        const peers = await getAllPeers(this.endpointId)
        if (this.node && this.endpointId && peers.length > 0) {
            const existing = await getSyncRecord(Keys.devMember(this.endpointId))
            const tombstone = {
                key: Keys.devMember(this.endpointId),
                hlc: hlcTickMonotonic(this.settings?.lastLocalHlc, existing?.hlc, this.endpointId, Date.now()),
                value: { active: false },
            }
            const payload = JSON.stringify({
                type: 'SYNC_PATCH',
                v: PROTOCOL_VERSION,
                ...this._gcHeaderSummary(),
                records: [tombstone],
            })
            await Promise.allSettled(
                peers.map(peer => this.node.send_rpc(
                    peer.deviceId,
                    this._relayHintForPeer(peer),
                    payload,
                    null,
                )),
            )
        }

        const prevGroupId = this.gcState.groupId || this.settings?.lastGroupId || ''
        const prevGroupGen = this.gcState.groupId ? (this.gcState.gen || 1) : (this.settings?.lastGroupGen || 1)
        const prevGroupGenId = this.gcState.groupId ? (this.gcState.genId || '') : (this.settings?.lastGroupGenId || '')

        await this._withSyncLock(async () => {
            const oldEndpointId = this.endpointId || this.settings?.endpointId || ''
            const books = await getAllBookRecords()

            const keptBookHashes = new Set()
            const deleteLocalBooks = []
            const localBookUpdates = []
            for (const b of books) {
                if (b.hasFile && !b.hiddenLocally) {
                    keptBookHashes.add(b.contentHash)
                    if (prevGroupId) {
                        localBookUpdates.push([b.contentHash, {
                            syncedGroupId: prevGroupId,
                            syncedGen: prevGroupGen,
                        }])
                    }
                } else {
                    deleteLocalBooks.push(b.contentHash)
                }
            }

            // Retain only this device's own local books, positions (rekeyed to 'local'),
            // bookmarks, active themes, and active fonts; strip all group/peer sync metadata.
            const keptRecords = []
            await forEachSyncRecord(r => {
                const p = parseSyncKey(r.key)
                if (!p) return
                if (p.kind === 'book' && p.field !== 'delete' && keptBookHashes.has(p.contentHash)) {
                    keptRecords.push({ key: r.key, hlc: r.hlc, value: r.value })
                } else if (p.kind === 'bookmark' && !r.value?.deleted && keptBookHashes.has(p.contentHash)) {
                    keptRecords.push({ key: r.key, hlc: r.hlc, value: r.value })
                } else if (p.kind === 'position' && !r.value?.deleted && keptBookHashes.has(p.contentHash)
                    && (p.deviceId === oldEndpointId || p.deviceId === 'local')) {
                    keptRecords.push({
                        key: Keys.position(p.contentHash, 'local'),
                        hlc: { ...r.hlc, node: 'local' },
                        value: r.value,
                    })
                } else if ((p.kind === 'theme' || p.kind === 'font') && !r.value?.deleted) {
                    keptRecords.push({ key: r.key, hlc: r.hlc, value: r.value })
                }
            })

            const nextGc = normalizeGcState(null)
            const nextSettings = {
                ...this.settings,
                syncMode: 'off',
                gwSyncMode: 'off',
                secretKey: null,
                endpointId: '',
                lastGroupId: prevGroupId,
                lastGroupGen: prevGroupGen,
                lastGroupGenId: prevGroupGenId,
                lastSyncedSeq: 0,
                lastLocalHlc: null,
            }
            await replaceSyncRecordsBatch(keptRecords, {
                deleteLocalBooks,
                localBookUpdates,
                clearAllPeerMeta: true,
                gcState: encodeGcState(nextGc),
                syncSettings: nextSettings,
            })

            for (const peer of peers) {
                this.onlinePeers.delete(peer.deviceId)
                this.peerAvailableFiles.delete(peer.deviceId)
                this.peerLocalFilesHash.delete(peer.deviceId)
                this.peerLastRemoteSeq.delete(peer.deviceId)
                this.peerRelayHints.delete(peer.deviceId)
                this.node?.disconnect_peer(peer.deviceId)
            }
            this.gcState = nextGc
            this.settings = nextSettings
        })
        this._pendingRejoin = null
        this._justJoinedGroup = false

        if (this.node) await this.stop()
        this._selfDevice = null
        this.endpointId = ''
        this.relayUrl = ''
        this._setStatus('disabled')
        await this._gcLocalBlobs()
    }

    _relayHintForPeer(peer) {
        if (!peer) return null
        return this.peerRelayHints.get(peer.deviceId) || peer.relayUrl || null
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch (Protocol v9)
    // -------------------------------------------------------------------------

    async _handleIncomingStream(peerId, headerJson, body, responder) {
        let msg
        try {
            msg = JSON.parse(headerJson)
        } catch {
            await responder.reply(JSON.stringify({ ok: false, error: 'Malformed JSON' }), null)
            return
        }

        if (msg.v !== PROTOCOL_VERSION) {
            const incomingV = msg.v || msg.protocolVersion || 1
            const errMsg = incomingV < PROTOCOL_VERSION
                ? `Needs update to sync v${PROTOCOL_VERSION}`
                : `Protocol v${incomingV} — please update this device`
            this.peerErrors.set(peerId, errMsg)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            const replyErr = incomingV < PROTOCOL_VERSION
                ? `Protocol v${PROTOCOL_VERSION} required (yours is v${incomingV}) — please update this device`
                : `Peer is on protocol v${PROTOCOL_VERSION} (yours is v${incomingV}) — please update peer`
            await responder.reply(JSON.stringify({ ok: false, error: replyErr }), null)
            return
        }

        if (msg.type === 'PAIR_REQUEST') {
            await this._handlePairRequest(peerId, msg, responder)
            return
        }

        const peer = await getPeer(peerId)
        if (!peer) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Untrusted peer' }), null)
            this.node?.disconnect_peer(peerId)
            return
        }

        // Update purely local ephemeral transport hints (NEVER mutate synced CRDT records here!)
        if (typeof msg.relay === 'string' && msg.relay) {
            this.peerRelayHints.set(peerId, msg.relay)
        }
        await setPeerLastSeen(peerId, Date.now())

        switch (msg.type) {
            case 'SYNC_HELLO':
                await this._handleSyncHello(peerId, msg, responder)
                break
            case 'GET_GC_STATE':
                await this._handleGetGcState(peerId, msg, responder)
                break
            case 'SYNC_BUCKETS':
                await this._handleSyncBuckets(msg, responder)
                break
            case 'GET_RECORDS':
                await this._handleGetRecords(msg, responder)
                break
            case 'SYNC_PATCH':
                await this._handleSyncPatch(peerId, msg, responder)
                break
            case 'GET_LOCAL_FILES':
                await this._handleGetLocalFiles(responder)
                break
            case 'GET_BLOB':
                await this._handleGetBlob(peerId, msg, responder)
                break
            case 'WEBRTC_GET_BOOK':
                await this._handleWebRtcGetBook(peerId, msg, responder)
                break
            default:
                await responder.reply(JSON.stringify({ ok: false, error: `Unknown message type: ${msg.type}` }), null)
        }
    }

    async _handlePairRequest(peerId, msg, responder) {
        const actualPeerId = (typeof msg.forDeviceId === 'string' && msg.forDeviceId) ? msg.forDeviceId : peerId
        const session = this.activePairing
        if (!session || Date.now() > session.expiresAt) {
            this.activePairing = null
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                v: PROTOCOL_VERSION,
                ok: false,
                error: 'Pairing code expired — generate a new one on the other device',
            }), null)
            return
        }
        if (!constantTimeEqual(msg.secret || '', session.secret)) {
            await responder.reply(JSON.stringify({
                type: 'PAIR_ACCEPT',
                v: PROTOCOL_VERSION,
                ok: false,
                error: 'Invalid pairing secret',
            }), null)
            return
        }

        this.activePairing = null
        const remoteDev = msg.device || {}
        const peer = await this._recordPairedDevice(actualPeerId, {
            name: remoteDev.name || 'Paired Device',
            color: remoteDev.color || '',
            relayUrl: remoteDev.relayUrl || '',
            isGateway: Boolean(remoteDev.isGateway),
        }, { push: true })
        this.onlinePeers.add(actualPeerId)

        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        await this._withSyncLock(() => this._ensureGroupIdForPairingLocked())
        await responder.reply(JSON.stringify({
            type: 'PAIR_ACCEPT',
            v: PROTOCOL_VERSION,
            ok: true,
            device: this._serializeDeviceWire(selfDev),
            ...this._gcHeaderSummary(),
        }), null)

        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        setTimeout(() => {
            this.syncWithPeer(peerId).catch(err => console.warn('Post-pair sync failed:', err))
        }, 300)
    }

    async _localFileHashes() {
        if (!this.canUploadNow()) return []
        const books = await getAllBookRecords()
        return books.filter(b => b.contentHash && b.hasFile && !b.hiddenLocally).map(b => b.contentHash)
    }

    async _handleGetLocalFiles(responder) {
        const localFileHashes = await this._localFileHashes()
        const files = await computeLocalFilesHash(localFileHashes)
        await responder.reply(JSON.stringify({
            ok: true,
            v: PROTOCOL_VERSION,
            files,
            localFileHashes,
        }), null)
    }

    async _loadPeerCaches() {
        try {
            const allMeta = await getAllPeerMeta()
            for (const [pid, meta] of allMeta.entries()) {
                if (meta.localFilesHash || meta.availableFiles.length > 0) {
                    this.peerLocalFilesHash.set(pid, meta.localFilesHash)
                    this.peerAvailableFiles.set(pid, new Set(meta.availableFiles))
                }
                if (meta.lastRemoteSeq !== null) {
                    this.peerLastRemoteSeq.set(pid, meta.lastRemoteSeq)
                }
            }
        } catch { /* ignore */ }
    }

    async _persistPeerFilesCache(peerId) {
        try {
            const set = this.peerAvailableFiles.get(peerId)
            const availableFiles = set ? Array.from(set) : []
            const localFilesHash = this.peerLocalFilesHash.get(peerId) || ''
            await updatePeerMeta(peerId, { availableFiles, localFilesHash })
        } catch { /* ignore */ }
    }

    async _persistPeerLastRemoteSeq(peerId, seq) {
        try {
            const val = (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) ? Math.floor(seq) : null
            await updatePeerMeta(peerId, { lastRemoteSeq: val })
        } catch { /* ignore */ }
    }

    async _syncPeerLocalFiles(peerId, relayHint, remoteHash) {
        const h = typeof remoteHash === 'string' ? remoteHash : ''
        if (!h) {
            this.peerAvailableFiles.set(peerId, new Set())
            this.peerLocalFilesHash.set(peerId, '')
            await this._persistPeerFilesCache(peerId)
            return
        }
        if (this.peerLocalFilesHash.get(peerId) === h && this.peerAvailableFiles.has(peerId)) {
            return
        }
        if (!this.node) return
        try {
            const resp = await this.node.send_rpc(
                peerId,
                relayHint || null,
                JSON.stringify({ type: 'GET_LOCAL_FILES', v: PROTOCOL_VERSION }),
                null,
            )
            const hdr = JSON.parse(resp.headerJson)
            if (hdr.ok && Array.isArray(hdr.localFileHashes)) {
                this.peerAvailableFiles.set(peerId, new Set(hdr.localFileHashes))
                this.peerLocalFilesHash.set(peerId, typeof hdr.files === 'string' ? hdr.files : h)
                await this._persistPeerFilesCache(peerId)
            }
        } catch (err) {
            console.warn(`Failed to fetch local file list from ${peerId}:`, err?.message || err)
        }
    }

    async _handleSyncHello(peerId, msg, responder) {
        if (typeof msg.files === 'string') {
            const remoteHash = msg.files
            if (remoteHash !== this.peerLocalFilesHash.get(peerId)) {
                const relayHint = msg.relay || null
                this._syncPeerLocalFiles(peerId, relayHint, remoteHash).catch(() => {})
            }
        }

        const remoteGcObj = msg.gc && typeof msg.gc === 'object' ? msg.gc : null
        const remoteGcId = typeof remoteGcObj?.id === 'string' ? remoteGcObj.id : ''
        let gcMatches = false
        let step1Push = []
        let compactedAny = false

        await this._withSyncLock(async () => {
            if (remoteGcId) {
                const curHash = await computeGcStateHash(this.gcState)
                if (remoteGcId === curHash) {
                    gcMatches = true
                    if (this.gcState.groupId) {
                        const remoteGc = decodeGcDataWithMeta(remoteGcObj, this.gcState)
                        const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                        if (merged.changed) {
                            this.gcState = merged.state
                            await saveGcState(encodeGcState(this.gcState))
                        }
                        const comp = await this._runCompactionLocked()
                        step1Push = comp.step1Written
                        compactedAny = comp.deletedCount > 0
                    }
                }
            }
        })

        const [localFileHashes, rootHash, seq, localGcHash] = await Promise.all([
            this._localFileHashes(),
            getSyncRootHash(),
            getLatestSyncSeq(),
            computeGcStateHash(this.gcState),
        ])
        const files = await computeLocalFilesHash(localFileHashes)
        const sameGen = Boolean(gcMatches && this.gcState.groupId)
        const gcData = (gcMatches && localGcHash === remoteGcId) ? encodeGcData(this.gcState) : {}
        const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

        let deltaRecords = null
        if (sameGen && typeof msg.since === 'number' && Number.isFinite(msg.since) && msg.since >= 0 && msg.since < seq) {
            const { records, overflow } = await getSyncRecordsSinceSeq(msg.since, RECORD_BATCH_SIZE)
            if (!overflow && records.length > 0) {
                deltaRecords = records.map(stripSeq)
            }
        }

        await responder.reply(JSON.stringify({
            type: 'SYNC_HELLO_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            ...(relay ? { relay } : {}),
            root: rootHash,
            files,
            seq,
            gc: { id: localGcHash, ...gcData },
            ...(deltaRecords ? { deltaRecords } : {}),
        }), null)

        if (compactedAny) {
            this._gcLocalBlobs().catch(() => {})
            this.callbacks.onLibraryChanged?.()
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (step1Push.length > 0) {
            this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
        }
    }

    async _handleGetGcState(peerId, msg, responder) {
        const remoteGc = msg.gcState ? normalizeGcState(msg.gcState) : null
        let triggerCatchUp = false
        let step1Push = []
        let compactedAny = false

        await this._withSyncLock(async () => {
            if (remoteGc && remoteGc.groupId) {
                if (this.gcState.groupId && this.gcState.groupId === remoteGc.groupId) {
                    const gcmp = genCompare(this.gcState, remoteGc)
                    if (gcmp === 0) {
                        const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                        if (merged.changed) {
                            this.gcState = merged.state
                            await saveGcState(encodeGcState(this.gcState))
                        }
                        const comp = await this._runCompactionLocked()
                        step1Push = comp.step1Written
                        compactedAny = comp.deletedCount > 0
                    } else if (gcmp < 0) {
                        triggerCatchUp = true
                    }
                } else if (!this.gcState.groupId) {
                    triggerCatchUp = true
                }
            }
        })

        const [rootHash, seq, localGcHash] = await Promise.all([
            getSyncRootHash(),
            getLatestSyncSeq(),
            computeGcStateHash(this.gcState),
        ])

        const sameGen = Boolean(
            remoteGc
            && this.gcState.groupId
            && remoteGc.groupId === this.gcState.groupId
            && genCompare(this.gcState, remoteGc) === 0,
        )

        let deltaRecords = null
        if (sameGen && typeof msg.since === 'number' && Number.isFinite(msg.since) && msg.since >= 0 && msg.since < seq) {
            const { records, overflow } = await getSyncRecordsSinceSeq(msg.since, RECORD_BATCH_SIZE)
            if (!overflow && records.length > 0) {
                deltaRecords = records.map(stripSeq)
            }
        }

        await responder.reply(JSON.stringify({
            type: 'GET_GC_STATE_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            root: rootHash,
            seq,
            gc: { id: localGcHash },
            gcState: encodeGcState(this.gcState),
            ...(deltaRecords ? { deltaRecords } : {}),
        }), null)

        if (compactedAny) {
            this._gcLocalBlobs().catch(() => {})
            this.callbacks.onLibraryChanged?.()
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (step1Push.length > 0) {
            this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
        }
        if (triggerCatchUp && !this._pendingRejoin) {
            setTimeout(() => {
                this.syncWithPeer(peerId).catch(() => {})
            }, 100)
        }
    }

    async _handleSyncBuckets(msg, responder) {
        const peerBuckets = Array.isArray(msg.bucketHashes) ? msg.bucketHashes : []
        const { bucketHashes } = await getSyncRootAndBuckets()
        const diffBuckets = {}
        for (let i = 0; i < bucketHashes.length; i++) {
            const peerH = typeof peerBuckets[i] === 'string' ? peerBuckets[i] : ''
            if (bucketHashes[i] !== peerH) {
                diffBuckets[i] = await getSyncBucketEntries(i)
            }
        }
        await responder.reply(JSON.stringify({
            type: 'SYNC_BUCKETS_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            diffBuckets,
        }), null)
    }

    async _handleGetRecords(msg, responder) {
        const keys = Array.isArray(msg.keys) ? msg.keys.slice(0, RECORD_BATCH_SIZE) : []
        const records = []
        for (const k of keys) {
            if (typeof k !== 'string') continue
            const rec = await getSyncRecord(k)
            if (rec) records.push(stripSeq(rec))
        }
        await responder.reply(JSON.stringify({
            type: 'GET_RECORDS_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            records,
        }), null)
    }

    async _handleSyncPatch(peerId, msg, responder) {
        if (this._pendingRejoin) {
            await responder.reply(JSON.stringify({
                ok: false,
                v: PROTOCOL_VERSION,
                genMismatch: true,
                ...this._gcHeaderSummary(),
                error: 'Peer is awaiting reconciliation',
            }), null)
            return
        }
        const remoteGroupId = typeof msg.groupId === 'string' ? msg.groupId.trim() : ''
        const remoteGen = { gen: Number(msg.gen) || 1, genId: typeof msg.genId === 'string' ? msg.genId : '' }
        if (this.gcState.groupId && remoteGroupId) {
            if (remoteGroupId !== this.gcState.groupId || genCompare(this.gcState, remoteGen) !== 0) {
                await responder.reply(JSON.stringify({
                    ok: false,
                    v: PROTOCOL_VERSION,
                    genMismatch: true,
                    ...this._gcHeaderSummary(),
                    error: 'Sync generation mismatch',
                }), null)
                if (remoteGroupId === this.gcState.groupId && genCompare(this.gcState, remoteGen) < 0) {
                    setTimeout(() => { this.syncWithPeer(peerId).catch(() => {}) }, 100)
                }
                return
            }
        }
        const records = Array.isArray(msg.records) ? msg.records : []
        await this._applyIncomingRecords(peerId, records, {
            onPersisted: () => responder.reply(JSON.stringify({ ok: true, v: PROTOCOL_VERSION }), null),
        })
    }

    // -------------------------------------------------------------------------
    // Unified Content-Addressed Binary Blob Handler (`GET_BLOB`)
    // -------------------------------------------------------------------------

    async _handleGetBlob(peerId, msg, responder) {
        const kind = msg.kind
        const hash = msg.hash
        if (!kind || !hash) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Missing kind or hash' }), null)
            return
        }

        if (kind === 'cover') {
            const blob = await getCoverBlob(hash)
            if (!blob) {
                await responder.reply(JSON.stringify({ ok: false, error: 'Cover not found' }), null)
                return
            }
            const bytes = new Uint8Array(await blob.arrayBuffer())
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                kind: 'cover',
                hash,
                mimeType: blob.type || 'image/webp',
            }), bytes)
            return
        }

        if (kind === 'font') {
            const blob = await getFontBlob(hash)
            if (!blob) {
                await responder.reply(JSON.stringify({ ok: false, error: 'Font blob not found' }), null)
                return
            }
            const bytes = new Uint8Array(await blob.arrayBuffer())
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                kind: 'font',
                hash,
                blobSize: bytes.byteLength,
            }), bytes)
            return
        }

        if (kind === 'book') {
            await this._handleGetBookBlob(peerId, msg, responder)
            return
        }

        await responder.reply(JSON.stringify({ ok: false, error: `Unknown blob kind: ${kind}` }), null)
    }

    async _handleGetBookBlob(peerId, msg, responder) {
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const contentHash = msg.hash
        const book = await getBook(contentHash)
        const fileBlob = book ? await getBookFile(contentHash) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }
        const transportLabel = this._activeTransport === 'gateway' ? 'Gateway' : 'Iroh'
        this._preparingUploads++
        let transferId = null
        try {
            if (this.uploadMode === 'manual') {
                const allowed = await this._requestUploadApproval(peerId, book, fileBlob.size, transportLabel)
                if (!allowed) {
                    await responder.reply(JSON.stringify({ ok: false, error: 'Upload declined on remote device' }), null)
                    return
                }
                this._approvedUploads.set(`${peerId}:${contentHash}`, Date.now() + 60_000)
            }
            const peer = await getPeer(peerId)
            transferId = ++this._transferSeq
            this.activeUploads++
            this.activeTransfers.set(transferId, {
                id: transferId,
                direction: 'upload',
                transport: transportLabel,
                title: book.title || book.fileName || 'Book',
                peerName: peer?.name || 'Peer',
                received: 0,
                total: book.fileSize || fileBlob.size || 0,
            })
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
            const buf = await fileBlob.arrayBuffer()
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
                v: PROTOCOL_VERSION,
                kind: 'book',
                hash: book.contentHash,
                fileName: book.fileName || 'book.epub',
                fileSize: bytes.byteLength,
                offset,
                mimeType: book.mimeType || fileBlob.type || '',
            }), slice, (sent, _total) => {
                const cur = this.activeTransfers.get(transferId)
                if (cur) {
                    cur.received = offset + sent
                    cur.total = bytes.byteLength
                    this._emitTransfers(false)
                }
            })
        } finally {
            this._preparingUploads = Math.max(0, this._preparingUploads - 1)
            if (transferId != null) {
                this.activeTransfers.delete(transferId)
                this.activeUploads = Math.max(0, this.activeUploads - 1)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)
            }
            this._maybeStopIfIdle().catch(() => {})
        }
    }

    // -------------------------------------------------------------------------
    // WebRTC Book Transfer
    // -------------------------------------------------------------------------

    get webrtcEnabled() {
        try {
            return localStorage.getItem('foliate-sync-webrtc') !== 'false'
        } catch {
            return true
        }
    }

    setWebRtcEnabled(enabled) {
        try {
            localStorage.setItem('foliate-sync-webrtc', enabled ? 'true' : 'false')
        } catch {}
    }

    _waitForIceGathering(pc, timeoutMs = 3000) {
        if (pc.iceGatheringState === 'complete') return Promise.resolve()
        return new Promise(resolve => {
            let done = false
            const finish = () => {
                if (done) return
                done = true
                clearTimeout(timer)
                pc.removeEventListener('icegatheringstatechange', onState)
                pc.removeEventListener('icecandidate', onCand)
                resolve()
            }
            const onState = () => {
                if (pc.iceGatheringState === 'complete') finish()
            }
            const onCand = e => {
                if (!e.candidate) finish()
            }
            const timer = setTimeout(finish, timeoutMs)
            pc.addEventListener('icegatheringstatechange', onState)
            pc.addEventListener('icecandidate', onCand)
        })
    }

    getIceServers() {
        const localRaw = (this.settings.stunServers || '').trim()
        const raw = localRaw || (this.sharedStunServers || '').trim()
        if (!raw) {
            return [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun.cloudflare.com:3478' },
            ]
        }
        if (raw.toLowerCase() === 'none') return []
        return raw
            .split(/[\s,]+/)
            .map(s => s.trim())
            .filter(Boolean)
            .map(urls => ({ urls }))
    }

    async _handleWebRtcGetBook(peerId, msg, responder) {
        if (this._activeTransport === 'gateway' || !this.webrtcEnabled || typeof RTCPeerConnection === 'undefined' || !msg?.sdp) {
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: 'WebRTC unavailable' }), null)
            return
        }
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const book = await getBook(msg.contentHash)
        const fileBlob = book ? await getBookFile(msg.contentHash) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }
        this._preparingUploads++
        let preparingHeld = true
        const releasePreparing = () => {
            if (!preparingHeld) return
            preparingHeld = false
            this._preparingUploads = Math.max(0, this._preparingUploads - 1)
        }
        if (this.uploadMode === 'manual') {
            let allowed = false
            try {
                allowed = await this._requestUploadApproval(peerId, book, fileBlob.size, 'WebRTC')
                if (!allowed) {
                    await responder.reply(JSON.stringify({ ok: false, error: 'Upload declined on remote device' }), null)
                }
            } finally {
                if (!allowed) {
                    releasePreparing()
                    this._maybeStopIfIdle().catch(() => {})
                }
            }
            if (!allowed) return
            this._approvedUploads.set(`${peerId}:${book.contentHash}`, Date.now() + 60_000)
        }

        let peer, bytes, offset, slice
        try {
            peer = await getPeer(peerId)
            const buf = await fileBlob.arrayBuffer()
            bytes = new Uint8Array(buf)
            const reqOffset = Number(msg.offset) || 0
            offset = reqOffset > 0 && reqOffset <= bytes.byteLength ? reqOffset : 0
            slice = offset > 0 ? bytes.subarray(offset) : bytes
        } catch (err) {
            releasePreparing()
            this._maybeStopIfIdle().catch(() => {})
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: String(err?.message || err) }), null)
            return
        }

        const pc = new RTCPeerConnection({ iceServers: this.getIceServers() })
        let finished = false
        let transferId = null
        const cleanup = () => {
            if (finished) return
            finished = true
            clearTimeout(idleTimer)
            releasePreparing()
            if (transferId != null) {
                this.activeTransfers.delete(transferId)
                this.activeUploads = Math.max(0, this.activeUploads - 1)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)
                transferId = null
            }
            try { pc.close() } catch {}
            this._maybeStopIfIdle().catch(() => {})
        }
        const idleTimer = setTimeout(cleanup, 15000)

        pc.ondatachannel = ev => {
            const dc = ev.channel
            dc.binaryType = 'arraybuffer'
            dc.bufferedAmountLowThreshold = 256 * 1024
            const sendAll = async () => {
                clearTimeout(idleTimer)
                transferId = ++this._transferSeq
                this.activeUploads++
                this.activeTransfers.set(transferId, {
                    id: transferId,
                    direction: 'upload',
                    transport: 'WebRTC',
                    title: book.title || book.fileName || 'Book',
                    peerName: peer?.name || 'Peer',
                    received: offset,
                    total: bytes.byteLength,
                })
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)

                const CHUNK = 16 * 1024
                const HIGH_WATER = 256 * 1024
                try {
                    for (let pos = 0; pos < slice.byteLength; pos += CHUNK) {
                        if (finished || dc.readyState !== 'open') break
                        if (dc.bufferedAmount > HIGH_WATER) {
                            await new Promise(resolve => {
                                const onLow = () => {
                                    dc.removeEventListener('bufferedamountlow', onLow)
                                    dc.removeEventListener('close', onLow)
                                    resolve()
                                }
                                dc.addEventListener('bufferedamountlow', onLow)
                                dc.addEventListener('close', onLow)
                            })
                        }
                        if (finished || dc.readyState !== 'open') break
                        const end = Math.min(pos + CHUNK, slice.byteLength)
                        dc.send(slice.subarray(pos, end))
                        const cur = this.activeTransfers.get(transferId)
                        if (cur) {
                            cur.received = offset + end
                            this._emitTransfers(false)
                        }
                    }
                    while (!finished && dc.readyState === 'open' && dc.bufferedAmount > 0) {
                        await new Promise(r => setTimeout(r, 25))
                    }
                } catch {}
                try { dc.close() } catch {}
                cleanup()
            }
            if (dc.readyState === 'open') sendAll()
            else dc.onopen = sendAll
            dc.onclose = cleanup
            dc.onerror = cleanup
        }
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') cleanup()
        }

        try {
            await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp })
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            await this._waitForIceGathering(pc, 3000)
            await responder.reply(JSON.stringify({
                ok: true,
                v: PROTOCOL_VERSION,
                contentHash: book.contentHash,
                fileName: book.fileName || 'book.epub',
                fileSize: bytes.byteLength,
                offset,
                mimeType: book.mimeType || fileBlob.type || '',
                sdp: pc.localDescription?.sdp || answer.sdp,
            }), null)
        } catch (err) {
            cleanup()
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: String(err?.message || err) }), null)
        }
    }

    async _downloadBookViaWebRTC(peer, contentHash, reqOffset, onProgress) {
        if (this._activeTransport === 'gateway' || !this.webrtcEnabled || typeof RTCPeerConnection === 'undefined') return null
        const pc = new RTCPeerConnection({ iceServers: this.getIceServers() })
        const dc = pc.createDataChannel('book', { ordered: true })
        dc.binaryType = 'arraybuffer'

        try {
            const offer = await pc.createOffer()
            await pc.setLocalDescription(offer)
            await this._waitForIceGathering(pc, 3000)
            const offerSdp = pc.localDescription?.sdp || offer.sdp

            const rawResp = await this.node.send_rpc(
                peer.deviceId,
                this._relayHintForPeer(peer),
                JSON.stringify({
                    type: 'WEBRTC_GET_BOOK',
                    v: PROTOCOL_VERSION,
                    contentHash,
                    offset: reqOffset,
                    sdp: offerSdp,
                }),
                null,
            )
            const header = JSON.parse(rawResp.headerJson)
            if (!header.ok) {
                try { pc.close() } catch {}
                if (header.fallback || /Unknown message type/i.test(header.error || '')) return null
                return { headerJson: rawResp.headerJson, body: new Uint8Array(0), complete: true }
            }
            if (!header.sdp) {
                try { pc.close() } catch {}
                return null
            }

            const expectedBytes = Math.max(0, (Number(header.fileSize) || 0) - (Number(header.offset) || 0))
            await pc.setRemoteDescription({ type: 'answer', sdp: header.sdp })

            const body = await new Promise((resolve, reject) => {
                const chunks = []
                let received = 0
                let settled = false
                const finish = (err, data) => {
                    if (settled) return
                    settled = true
                    clearTimeout(connectTimer)
                    try { dc.close() } catch {}
                    try { pc.close() } catch {}
                    if (err) reject(err)
                    else resolve(data)
                }
                const assemble = () => {
                    const out = new Uint8Array(received)
                    let pos = 0
                    for (const c of chunks) {
                        out.set(c, pos)
                        pos += c.byteLength
                    }
                    return out
                }
                const connectTimer = setTimeout(() => {
                    finish(new Error(`WebRTC connect timeout (ice=${pc.iceConnectionState}, conn=${pc.connectionState})`))
                }, 7000)

                dc.onopen = () => {
                    clearTimeout(connectTimer)
                    if (expectedBytes === 0) finish(null, new Uint8Array(0))
                }
                dc.onmessage = ev => {
                    clearTimeout(connectTimer)
                    const arr = ev.data instanceof ArrayBuffer
                        ? new Uint8Array(ev.data)
                        : new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
                    chunks.push(arr)
                    received += arr.byteLength
                    onProgress?.(received, expectedBytes)
                    if (expectedBytes > 0 && received >= expectedBytes) {
                        finish(null, assemble())
                    }
                }
                dc.onclose = () => {
                    if (expectedBytes > 0 && received >= expectedBytes) {
                        finish(null, assemble())
                    } else if (received > 0) {
                        finish(null, { partial: true, data: assemble() })
                    } else {
                        finish(new Error('WebRTC channel closed before transfer'))
                    }
                }
                dc.onerror = () => finish(new Error('WebRTC channel error'))
                pc.onconnectionstatechange = () => {
                    if (pc.connectionState === 'failed') finish(new Error('WebRTC connection failed'))
                }
            })

            if (body && body.partial) {
                return {
                    headerJson: rawResp.headerJson,
                    body: body.data,
                    complete: false,
                    error: 'WebRTC transfer interrupted (partial progress saved)',
                }
            }
            return { headerJson: rawResp.headerJson, body, complete: true }
        } catch (err) {
            try { pc.close() } catch {}
            console.info('[Sync] WebRTC download unavailable, falling back to Iroh:', err?.message || err)
            return null
        }
    }

    // -------------------------------------------------------------------------
    // Outgoing Sync (1-RTT Hello -> 64-Bucket Merkle Diff -> Chunked Transfer)
    // -------------------------------------------------------------------------

    _targetPeersForBroadcast(peers) {
        const online = peers.filter(p => this.isPeerConnected(p.deviceId))
        const onlineGateways = online.filter(p => p.isGateway)
        return onlineGateways.length > 0 ? onlineGateways : online
    }

    async syncAllPeers({ onlyOffline = false } = {}) {
        if (!this.node) return
        const peers = await getAllPeers(this.endpointId)
        if (!peers.length) return

        const gateways = peers.filter(p => p.isGateway)
        const regularPeers = peers.filter(p => !p.isGateway)

        if (gateways.length > 0) {
            const gatewaysToTry = gateways.filter(p => !onlyOffline || !this.isPeerConnected(p.deviceId))
            if (gatewaysToTry.length > 0) {
                await Promise.allSettled(gatewaysToTry.map(p => this.syncWithPeer(p.deviceId)))
            }
            if (this._activeTransport === 'gateway' || gateways.some(p => this.isPeerConnected(p.deviceId))) return
        }

        if (this._activeTransport === 'gateway') return

        const othersToTry = regularPeers.filter(p => !onlyOffline || !this.isPeerConnected(p.deviceId))
        if (othersToTry.length > 0) {
            await Promise.allSettled(othersToTry.map(p => this.syncWithPeer(p.deviceId)))
        }
    }

    async syncWithPeer(peerId, { _isFollowUp = false } = {}) {
        if (!this.node || this.syncingPeers.has(peerId) || this._pendingRejoin) return false
        const peer = await getPeer(peerId)
        if (!peer) return false

        const seqAtStart = this._localChangeSeq
        this.syncingPeers.add(peerId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        let triggerFollowUp = false

        try {
            this.peerErrors.delete(peerId)
            const relayHint = this._relayHintForPeer(peer)
            const localGcAtStart = this.gcState
            const localGcData = encodeGcData(localGcAtStart)
            const [localFileHashes, initialRootHash, initialSeq, localGcHash] = await Promise.all([
                this._localFileHashes(),
                getSyncRootHash(),
                getLatestSyncSeq(),
                computeGcStateHash(localGcAtStart),
            ])
            let rootHash = initialRootHash
            let seq = initialSeq
            const files = await computeLocalFilesHash(localFileHashes)
            const since = this.peerLastRemoteSeq.has(peerId)
                ? this.peerLastRemoteSeq.get(peerId)
                : null
            const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')

            // 1. 1-RTT SYNC_HELLO (gc.id hashes static header; {base,floor,seen} folded into gc)
            const helloResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    ...(relay ? { relay } : {}),
                    root: rootHash,
                    files,
                    gc: { id: localGcHash, ...localGcData },
                    ...(since !== null ? { since } : {}),
                }),
                null,
            )
            const helloAck = JSON.parse(helloResp.headerJson)
            if (!helloAck.ok) {
                const rawErr = helloAck.error || 'SYNC_HELLO rejected'
                this.peerErrors.set(peerId, rawErr)
                throw new Error(rawErr)
            }
            this.peerErrors.delete(peerId)

            // Update ephemeral local connection hint & lastSeenAt (never touches syncRecords!)
            if (typeof helloAck.relay === 'string' && helloAck.relay) {
                this.peerRelayHints.set(peerId, helloAck.relay)
            }
            await setPeerLastSeen(peerId, Date.now())

            let remoteRootHash = typeof helloAck.root === 'string' ? helloAck.root : ''
            let remoteSeq = typeof helloAck.seq === 'number' ? helloAck.seq : null
            let remoteDeltaRecords = Array.isArray(helloAck.deltaRecords) ? helloAck.deltaRecords : null
            let remoteGc = null

            const ackGcObj = helloAck.gc && typeof helloAck.gc === 'object' ? helloAck.gc : null
            if (typeof ackGcObj?.id === 'string' && ackGcObj.id && ackGcObj.id === localGcHash) {
                remoteGc = decodeGcDataWithMeta(ackGcObj, localGcAtStart)
            } else {
                const gcResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'GET_GC_STATE',
                        v: PROTOCOL_VERSION,
                        gcState: encodeGcState(this.gcState),
                        ...(since !== null ? { since } : {}),
                    }),
                    null,
                )
                const gcAck = JSON.parse(gcResp.headerJson)
                if (!gcAck.ok) throw new Error(gcAck.error || 'GET_GC_STATE failed')
                remoteGc = gcAck.gcState ? normalizeGcState(gcAck.gcState) : null
                if (typeof gcAck.root === 'string' && gcAck.root) {
                    remoteRootHash = gcAck.root
                }
                if (typeof gcAck.seq === 'number') {
                    remoteSeq = gcAck.seq
                }
                if (Array.isArray(gcAck.deltaRecords) && gcAck.deltaRecords.length > 0) {
                    remoteDeltaRecords = gcAck.deltaRecords
                }
            }

            // Check generation / group alignment BEFORE exchanging or merging any records
            if (remoteGc && remoteGc.groupId) {
                if (!this.gcState.groupId) {
                    const prevGid = this.settings?.lastGroupId || ''
                    const prevGen = {
                        gen: this.settings?.lastGroupGen || 1,
                        genId: this.settings?.lastGroupGenId || '',
                    }
                    const isStaleRejoin = Boolean(
                        prevGid && prevGid === remoteGc.groupId && genCompare(prevGen, remoteGc) <= 0,
                    )
                    this._justJoinedGroup = false
                    await this._catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin })
                    return true
                }
                if (this.gcState.groupId === remoteGc.groupId) {
                    const gcmp = genCompare(this.gcState, remoteGc)
                    if (gcmp < 0) {
                        await this._catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin: true })
                        return true
                    }
                    if (gcmp > 0) {
                        // Peer is behind our generation; wait for it to catch up from us
                        return true
                    }
                }
            } else if (this.gcState.groupId && (!remoteGc || !remoteGc.groupId)) {
                // Brand-new peer has not adopted our groupId yet; let it run reconciliation first
                return true
            }

            // Same generation: merge remote gcState & run local compaction
            let step1Push = []
            let compactedAny = false
            if (remoteGc && remoteGc.groupId && this.gcState.groupId === remoteGc.groupId) {
                await this._withSyncLock(async () => {
                    const merged = mergeGcStateSameGen(this.gcState, remoteGc, this.endpointId)
                    if (merged.changed) {
                        this.gcState = merged.state
                        await saveGcState(encodeGcState(this.gcState))
                    }
                    const comp = await this._runCompactionLocked()
                    step1Push = comp.step1Written
                    compactedAny = comp.deletedCount > 0
                })
                if (compactedAny || step1Push.length > 0) {
                    ;[rootHash, seq] = await Promise.all([getSyncRootHash(), getLatestSyncSeq()])
                }
            }

            if (remoteSeq !== null) {
                this.peerLastRemoteSeq.set(peerId, remoteSeq)
                await this._persistPeerLastRemoteSeq(peerId, remoteSeq)
            }
            if (Array.isArray(remoteDeltaRecords) && remoteDeltaRecords.length > 0) {
                await this._applyIncomingRecords(peerId, remoteDeltaRecords)
                ;[rootHash, seq] = await Promise.all([getSyncRootHash(), getLatestSyncSeq()])
            }
            if (typeof helloAck.files === 'string') {
                await this._syncPeerLocalFiles(peerId, relayHint, helloAck.files)
            }

            // Fast path: identical rootHash -> FULL CONVERGENCE in 1 RTT!
            if (remoteRootHash && remoteRootHash === rootHash) {
                if (remoteGc && remoteGc.groupId && this.gcState.groupId === remoteGc.groupId) {
                    await this._withSyncLock(async () => {
                        const adv = advanceSelfSeenFromPeer(this.gcState, this.endpointId, peerId, remoteGc)
                        const nextSettings = (this.settings && seq > (this.settings.lastSyncedSeq || 0))
                            ? { ...this.settings, lastSyncedSeq: seq }
                            : undefined
                        if (adv.changed || nextSettings) {
                            if (adv.changed) this.gcState = adv.state
                            await saveSyncMetadata({
                                gcState: adv.changed ? encodeGcState(this.gcState) : undefined,
                                syncSettings: nextSettings,
                            })
                            if (nextSettings) this.settings = nextSettings
                        }
                        const comp = await this._runCompactionLocked()
                        if (comp.step1Written.length > 0) step1Push.push(...comp.step1Written)
                        if (comp.deletedCount > 0) compactedAny = true
                    })
                }
                if (compactedAny) {
                    this._gcLocalBlobs().catch(() => {})
                    this.callbacks.onLibraryChanged?.()
                    this.callbacks.onThemesOrFontsChanged?.()
                }
                if (step1Push.length > 0) {
                    this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
                }
                this._markPeerAckedUpTo(peerId, seqAtStart)
                this._fetchMissingAssetsFromPeer(peerId).catch(() => {})
                return true
            }

            // 2. 64-Bucket Merkle diff (SYNC_BUCKETS)
            const { bucketHashes } = await getSyncRootAndBuckets()
            const bucketsResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'SYNC_BUCKETS',
                    v: PROTOCOL_VERSION,
                    bucketHashes,
                }),
                null,
            )
            const bucketsAck = JSON.parse(bucketsResp.headerJson)
            if (!bucketsAck.ok) throw new Error(bucketsAck.error || 'SYNC_BUCKETS failed')

            const peerCompactedFloor = remoteGc ? computeCompactedFloor(remoteGc, peerId) : {}
            const diffBuckets = bucketsAck.diffBuckets || {}
            const wantKeys = []
            const ourDiffCandidates = [] // [key, peerHasKey]
            const pushRecords = []
            const localCompactedDeletes = []

            for (const [idxStr, peerKeyMap] of Object.entries(diffBuckets)) {
                const idx = Number(idxStr)
                if (!Number.isInteger(idx) || idx < 0 || idx >= bucketHashes.length) continue
                const ourKeyMap = await getSyncBucketEntries(idx)
                const peerMap = peerKeyMap && typeof peerKeyMap === 'object' ? peerKeyMap : {}
                const allKeys = new Set([...Object.keys(ourKeyMap), ...Object.keys(peerMap)])
                for (const k of allKeys) {
                    const ourH = ourKeyMap[k]
                    const peerH = peerMap[k]
                    if (ourH === peerH) continue
                    if (peerH) wantKeys.push(k)
                    if (ourH) ourDiffCandidates.push([k, Boolean(peerH)])
                }
            }

            if (ourDiffCandidates.length > 0) {
                const ourRecMap = await getSyncRecordsByKeys(ourDiffCandidates.map(([k]) => k))
                for (const [k, peerHasKey] of ourDiffCandidates) {
                    const rec = ourRecMap.get(k)
                    if (!rec) continue
                    if (!peerHasKey && isHlcAtOrBelowFloor(rec.hlc, peerCompactedFloor)) {
                        localCompactedDeletes.push(k)
                    } else {
                        pushRecords.push(stripSeq(rec))
                    }
                }
            }

            // Drop any orphan auxiliary keys (e.g. offline reading position) for books whose meta was just compacted away
            const compactedBooks = new Set()
            for (const k of localCompactedDeletes) {
                const p = parseSyncKey(k)
                if (p?.kind === 'book' && p.field === 'meta') compactedBooks.add(p.contentHash)
            }
            if (compactedBooks.size > 0) {
                for (let i = pushRecords.length - 1; i >= 0; i--) {
                    const ch = bookContentHashFromKey(pushRecords[i].key)
                    if (ch && compactedBooks.has(ch)) {
                        localCompactedDeletes.push(pushRecords[i].key)
                        pushRecords.splice(i, 1)
                    }
                }
            }

            if (localCompactedDeletes.length > 0) {
                await this._withSyncLock(async () => {
                    const orphanPlan = await this._planOrphanedLocalCleanupLocked(localCompactedDeletes)
                    await deleteSyncRecordsBatch(localCompactedDeletes, {
                        deleteLocalBooks: orphanPlan.deleteLocalBooks,
                        deletePeerMetaIds: orphanPlan.deletePeerMetaIds,
                    })
                })
                compactedAny = true
            }

            // 3. Pull missing/differing records from peer in bounded chunks, then apply atomically
            const pulledRecords = []
            for (let i = 0; i < wantKeys.length; i += RECORD_BATCH_SIZE) {
                const chunk = wantKeys.slice(i, i + RECORD_BATCH_SIZE)
                const getResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'GET_RECORDS',
                        v: PROTOCOL_VERSION,
                        keys: chunk,
                    }),
                    null,
                )
                const getAck = JSON.parse(getResp.headerJson)
                if (!getAck.ok) throw new Error(getAck.error || 'GET_RECORDS failed')
                if (Array.isArray(getAck.records) && getAck.records.length > 0) {
                    pulledRecords.push(...getAck.records)
                }
            }
            if (pulledRecords.length > 0) {
                await this._applyIncomingRecords(peerId, pulledRecords)
            }

            // 4. Push our differing records to peer in bounded chunks
            for (let i = 0; i < pushRecords.length; i += RECORD_BATCH_SIZE) {
                const chunk = pushRecords.slice(i, i + RECORD_BATCH_SIZE)
                const patchResp = await this.node.send_rpc(
                    peerId,
                    relayHint,
                    JSON.stringify({
                        type: 'SYNC_PATCH',
                        v: PROTOCOL_VERSION,
                        ...this._gcHeaderSummary(),
                        records: chunk,
                    }),
                    null,
                )
                const patchAck = JSON.parse(patchResp.headerJson)
                if (!patchAck.ok) {
                    if (patchAck.genMismatch) break
                    throw new Error(patchAck.error || 'SYNC_PATCH failed')
                }
            }

            if (compactedAny) {
                this._gcLocalBlobs().catch(() => {})
                this.callbacks.onLibraryChanged?.()
                this.callbacks.onThemesOrFontsChanged?.()
            }
            if (step1Push.length > 0) {
                this._pushRecordsToOnlinePeers(step1Push).catch(() => {})
            }

            // Follow-up 1-RTT SYNC_HELLO to confirm rootHash match and advance seenMatrix
            if (!_isFollowUp && (pulledRecords.length > 0 || pushRecords.length > 0 || localCompactedDeletes.length > 0)) {
                triggerFollowUp = true
            }

            this._markPeerAckedUpTo(peerId, seqAtStart)
            this._fetchMissingAssetsFromPeer(peerId).catch(() => {})
            return true
        } catch (err) {
            if (!this.peerErrors.has(peerId)) {
                console.debug(`Sync with ${peer.name} skipped/failed:`, err)
            } else {
                console.warn(`Sync with ${peer.name} rejected:`, err?.message || err)
            }
            return false
        } finally {
            this.syncingPeers.delete(peerId)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            if (triggerFollowUp && !this._pendingRejoin) {
                this.syncWithPeer(peerId, { _isFollowUp: true }).catch(() => {})
            }
        }
    }

    // -------------------------------------------------------------------------
    // Generation Snapshot Catch-Up & Interactive Rejoin Reconciliation
    // -------------------------------------------------------------------------

    async _fetchFullSnapshotFromPeer(peerId, relayHint) {
        const bucketsResp = await this.node.send_rpc(
            peerId,
            relayHint,
            JSON.stringify({
                type: 'SYNC_BUCKETS',
                v: PROTOCOL_VERSION,
                bucketHashes: new Array(64).fill(''),
            }),
            null,
        )
        const bucketsAck = JSON.parse(bucketsResp.headerJson)
        if (!bucketsAck.ok) throw new Error(bucketsAck.error || 'Snapshot SYNC_BUCKETS failed')

        const allKeys = []
        for (const keyMap of Object.values(bucketsAck.diffBuckets || {})) {
            if (keyMap && typeof keyMap === 'object') {
                allKeys.push(...Object.keys(keyMap))
            }
        }
        const records = []
        for (let i = 0; i < allKeys.length; i += RECORD_BATCH_SIZE) {
            const chunk = allKeys.slice(i, i + RECORD_BATCH_SIZE)
            const getResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'GET_RECORDS',
                    v: PROTOCOL_VERSION,
                    keys: chunk,
                }),
                null,
            )
            const getAck = JSON.parse(getResp.headerJson)
            if (!getAck.ok) throw new Error(getAck.error || 'Snapshot GET_RECORDS failed')
            if (Array.isArray(getAck.records)) {
                records.push(...getAck.records)
            }
        }
        return records
    }

    async _catchUpOrReconcileFromPeer(peerId, relayHint, remoteGc, { isStaleRejoin = false } = {}) {
        const remoteRecords = await this._fetchFullSnapshotFromPeer(peerId, relayHint)

        // Extract live (non-deleted) books from remote snapshot
        const remoteDeleted = new Set()
        const remoteMeta = new Map()
        for (const r of remoteRecords) {
            const p = parseSyncKey(r.key)
            if (!p || p.kind !== 'book') continue
            if (p.field === 'delete') {
                const prop = Number(r.value?.proposedAt) || 0
                const canc = Number(r.value?.cancelledAt) || 0
                if (r.value?.purged || (prop > 0 && prop > canc)) {
                    remoteDeleted.add(p.contentHash)
                }
            } else if (p.field === 'meta') {
                remoteMeta.set(p.contentHash, normalizeBookMetaValue(r.value))
            }
        }
        const remoteBooks = new Map()
        for (const [ch, meta] of remoteMeta.entries()) {
            if (!remoteDeleted.has(ch)) remoteBooks.set(ch, meta)
        }

        const localBooksAll = await getAllBookRecords()
        const localLiveBooks = localBooksAll.filter(b => b?.contentHash && !b.hiddenLocally && !isBookGloballyDeleted(b))
        const localMetaMap = await getSyncRecordsByKeys(localLiveBooks.map(b => Keys.bookMeta(b.contentHash)))
        const localHashSet = new Set(localLiveBooks.map(b => b.contentHash))

        const remoteOnlyBooks = []
        for (const [ch, meta] of remoteBooks.entries()) {
            if (!localHashSet.has(ch)) {
                remoteOnlyBooks.push({
                    contentHash: ch,
                    title: meta.title || 'Untitled',
                    author: meta.author || '',
                })
            }
        }

        const lastSyncedSeq = this.settings?.lastSyncedSeq || 0
        const localOnlyBooks = []
        for (const b of localLiveBooks) {
            if (remoteBooks.has(b.contentHash)) continue
            const metaRec = localMetaMap.get(Keys.bookMeta(b.contentHash))
            const wasPreviouslySynced = Boolean(
                isStaleRejoin && (
                    (b.syncedGroupId === remoteGc.groupId && (b.syncedGen || 0) <= remoteGc.gen)
                    || (metaRec && lastSyncedSeq > 0 && (metaRec.seq || 0) <= lastSyncedSeq)
                ),
            )
            localOnlyBooks.push({
                contentHash: b.contentHash,
                bookId: b.id,
                title: b.title || 'Untitled',
                author: b.author || '',
                hasFile: Boolean(b.hasFile),
                previouslySynced: wasPreviouslySynced,
                defaultKeep: !wasPreviouslySynced,
            })
        }

        const session = {
            peerId,
            remoteGc,
            remoteRecords,
            remoteBooks,
            remoteOnlyBooks,
            localOnlyBooks,
            isStaleRejoin,
            fromGen: this.gcState.groupId ? (this.gcState.gen || 1) : (this.settings?.lastGroupGen || 0),
        }

        // Silent fast path: no local-only books to decide on, or brand-new device pairing into an empty group
        if (localOnlyBooks.length === 0) {
            await this._commitReconciliation(session, [])
            return
        }
        if (!isStaleRejoin && remoteBooks.size === 0) {
            await this._commitReconciliation(session, localOnlyBooks.map(b => b.contentHash))
            return
        }

        this._pendingRejoin = session
        if (this.callbacks.onRejoinReconcile) {
            this.callbacks.onRejoinReconcile({
                isStaleRejoin,
                fromGen: session.fromGen,
                toGen: remoteGc.gen,
                remoteOnlyBooks,
                localOnlyBooks,
            })
        } else {
            // Fallback if no UI handler is attached: apply default selections
            const defaults = localOnlyBooks.filter(b => b.defaultKeep).map(b => b.contentHash)
            await this.resolveRejoinReconciliation(defaults)
        }
    }

    async resolveRejoinReconciliation(keepContentHashes = []) {
        const session = this._pendingRejoin
        this._pendingRejoin = null
        if (!session) return
        await this._commitReconciliation(session, keepContentHashes)
    }

    async _commitReconciliation(session, keepContentHashes = []) {
        const { peerId, remoteGc, remoteRecords, remoteBooks, localOnlyBooks, isStaleRejoin } = session
        const keepSet = new Set(keepContentHashes || [])
        const survivingBookHashes = new Set([...remoteBooks.keys(), ...keepSet])

        await this._withSyncLock(async () => {
            const now = Date.now()
            const myId = this.endpointId || 'local'
            const lastSyncedSeq = this.settings?.lastSyncedSeq || 0
            let lastLocal = this.settings?.lastLocalHlc || null

            const tickLocal = keyHlc => {
                const h = hlcTickMonotonic(lastLocal, keyHlc, myId, now)
                lastLocal = hlcMax(lastLocal, h)
                return h
            }

            // 1. Capture genuine offline edits before replacing syncRecords (streamed via cursor)
            const peerCompactedFloor = computeCompactedFloor(remoteGc, peerId)
            const stashedRecords = []
            await forEachSyncRecord(r => {
                if (isStaleRejoin) {
                    if (isHlcAtOrBelowFloor(r.hlc, peerCompactedFloor)) return
                    if (lastSyncedSeq > 0) {
                        if ((r.seq || 0) <= lastSyncedSeq) return
                    } else {
                        // After removeSelf(), only keep records authored by this device's new/local identity
                        const node = r.hlc?.node || ''
                        if (node !== myId && node !== 'local') return
                    }
                }
                const p = parseSyncKey(r.key)
                if (!p) return
                if (p.kind === 'position' || p.kind === 'bookmark') {
                    if (survivingBookHashes.has(p.contentHash)) stashedRecords.push(r)
                } else if (p.kind === 'book' && p.field === 'completed') {
                    if (survivingBookHashes.has(p.contentHash)) stashedRecords.push(r)
                } else if (p.kind === 'theme' || p.kind === 'font') {
                    if (!r.value?.deleted) stashedRecords.push(r)
                } else if (p.kind === 'settings' && p.deviceId === myId) {
                    stashedRecords.push(r)
                }
            })

            // 2. Delete unchecked local-only books locally (never pushed -> zero resurrection)
            for (const item of localOnlyBooks) {
                if (!keepSet.has(item.contentHash)) {
                    await deleteLocalBook(item.contentHash)
                }
            }

            // 3. Build authoritative record map starting from remote snapshot
            const finalMap = new Map()
            for (const r of remoteRecords) {
                if (r?.key && r?.hlc) finalMap.set(r.key, stripSeq(r))
            }

            // Ensure our own device records exist in the new generation
            const selfMemberKey = Keys.devMember(myId)
            if (!finalMap.has(selfMemberKey) || !finalMap.get(selfMemberKey).value?.active) {
                finalMap.set(selfMemberKey, {
                    key: selfMemberKey,
                    hlc: tickLocal(finalMap.get(selfMemberKey)?.hlc),
                    value: { active: true },
                })
            }
            const selfProfileKey = Keys.devProfile(myId)
            if (!finalMap.has(selfProfileKey)) {
                finalMap.set(selfProfileKey, {
                    key: selfProfileKey,
                    hlc: tickLocal(null),
                    value: {
                        name: this.settings?.deviceName || guessDefaultDeviceName(),
                        color: this.settings?.deviceColor || '',
                        isGateway: false,
                    },
                })
            }
            const selfRelayKey = Keys.devRelay(myId)
            const effectiveRelay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')
            if (!finalMap.has(selfRelayKey)) {
                finalMap.set(selfRelayKey, {
                    key: selfRelayKey,
                    hlc: tickLocal(null),
                    value: { relayUrl: effectiveRelay },
                })
            }

            // 4. Add checked local-only books with fresh monotonic HLCs in the new generation
            for (const item of localOnlyBooks) {
                if (!keepSet.has(item.contentHash)) continue
                const book = await getBook(item.contentHash)
                if (!book) continue
                const ch = book.contentHash
                finalMap.set(Keys.bookMeta(ch), {
                    key: Keys.bookMeta(ch),
                    hlc: tickLocal(book.metaHlc),
                    value: normalizeBookMetaValue(book),
                })
                if (book.completed) {
                    finalMap.set(Keys.bookCompleted(ch), {
                        key: Keys.bookCompleted(ch),
                        hlc: tickLocal(book.completedHlc),
                        value: { completed: true },
                    })
                }
                if (book.coverHash) {
                    finalMap.set(Keys.bookCover(ch), {
                        key: Keys.bookCover(ch),
                        hlc: tickLocal(book.coverHlc),
                        value: { coverHash: book.coverHash },
                    })
                }
                const positions = await getPositionsForBook(ch)
                for (const pos of positions) {
                    if (!pos?.cfi || !pos?.deviceId) continue
                    const pk = Keys.position(ch, pos.deviceId)
                    finalMap.set(pk, {
                        key: pk,
                        hlc: tickLocal(pos.hlc),
                        value: normalizePositionValue(pos),
                    })
                }
                const allBms = await getAllBookmarks()
                for (const bm of allBms) {
                    if (bm?.contentHash === ch && bm.cfi && !bm.deleted) {
                        const bk = Keys.bookmark(ch, bm.cfi)
                        finalMap.set(bk, {
                            key: bk,
                            hlc: tickLocal(bm.hlc),
                            value: normalizeBookmarkValue(bm),
                        })
                    }
                }
            }

            // 5. Re-merge stashed offline edits (re-stamped with monotonic HLC if needed)
            for (const st of stashedRecords) {
                const existing = finalMap.get(st.key) || null
                const candidate = {
                    key: st.key,
                    hlc: isStaleRejoin ? tickLocal(existing?.hlc || st.hlc) : (existing ? st.hlc : tickLocal(st.hlc)),
                    value: st.value,
                }
                const { record, changed } = mergeSyncRecord(existing, candidate)
                if (changed && record) {
                    finalMap.set(record.key, record)
                }
            }

            // 6. Compute dropped localBooks/peerMeta, adopted gcState, and updated settings
            //    so syncRecords + gcState + syncSettings + orphan cleanups commit atomically.
            const finalList = Array.from(finalMap.values())
            const [existingLocalBookHashes, existingPeerMetaIds] = await Promise.all([
                getAllLocalBookHashes(),
                getAllPeerMetaIds(),
            ])
            const deleteLocalBooks = existingLocalBookHashes.filter(ch => !finalMap.has(Keys.bookMeta(ch)))
            const deletePeerMetaIds = existingPeerMetaIds.filter(devId => devId !== myId && !finalMap.has(Keys.devMember(devId)))

            let nextGc = normalizeGcState({
                groupId: remoteGc.groupId,
                gen: remoteGc.gen,
                genId: remoteGc.genId,
                seenMatrix: remoteGc.seenMatrix,
                gcFloor: remoteGc.gcFloor,
            })
            nextGc = advanceSelfSeenFromPeer(nextGc, myId, peerId, remoteGc).state
            for (const rec of finalList) {
                if (rec.hlc?.node === myId) {
                    nextGc = recordSelfLocalWrite(nextGc, myId, rec.hlc).state
                }
            }

            let committedSettings = null
            const { written } = await replaceSyncRecordsBatch(finalList, {
                deleteLocalBooks,
                deletePeerMetaIds,
                clearPeerLastRemoteSeqIds: [peerId],
                gcState: encodeGcState(nextGc),
                syncSettings: newSeq => {
                    committedSettings = {
                        ...this.settings,
                        lastLocalHlc: lastLocal,
                        lastGroupId: remoteGc.groupId,
                        lastGroupGen: remoteGc.gen,
                        lastGroupGenId: remoteGc.genId,
                        lastSyncedSeq: newSeq,
                    }
                    return committedSettings
                },
            })

            this.gcState = nextGc
            if (committedSettings) this.settings = committedSettings
            this.peerLastRemoteSeq.delete(peerId)

            // 7. Reconcile local side effects for all snapshot records
            await this._reconcileLocalEffectsLocked(written, { sourcePeerId: peerId })

            // Stamp surviving books with the new group/gen provenance
            const postBooks = await getAllBookRecords()
            const stampUpdates = []
            for (const b of postBooks) {
                if (!b.hiddenLocally) {
                    if (b.syncedGroupId !== remoteGc.groupId || b.syncedGen !== remoteGc.gen) {
                        stampUpdates.push([b.contentHash, {
                            syncedGroupId: remoteGc.groupId,
                            syncedGen: remoteGc.gen,
                        }])
                    }
                }
            }
            if (stampUpdates.length > 0) {
                await putSyncRecordsBatch([], { localBookUpdates: stampUpdates })
            }
        })

        await this._gcLocalBlobs()
        this.callbacks.onLibraryChanged?.()
        this.callbacks.onThemesOrFontsChanged?.()
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        // Follow up with a normal sync to push kept local books & fetch missing covers/fonts
        this.syncWithPeer(peerId).catch(() => {})
    }

    // -------------------------------------------------------------------------
    // Content-Addressed Asset Fetching (Covers & Fonts)
    // -------------------------------------------------------------------------

    async _fetchMissingAssetsFromPeer(peerId) {
        if (!this.node || !peerId) return
        const [books, fonts] = await Promise.all([
            getAllBookRecords(),
            getAllFontRecords(),
        ])
        const missingCovers = new Set()
        for (const b of books) {
            if (!b?.contentHash || b.hiddenLocally || !b.coverHash) continue
            if (!(await hasCoverBlob(b.coverHash))) {
                missingCovers.add(b.coverHash)
            }
        }
        for (const coverHash of missingCovers) {
            this._fetchCoverBlobFromPeer(peerId, coverHash).catch(() => {})
        }

        const missingFonts = new Set()
        for (const f of fonts) {
            if (f && !f.deleted && f.blobHash && !(await hasFontBlob(f.blobHash))) {
                missingFonts.add(f.blobHash)
            }
        }
        for (const blobHash of missingFonts) {
            this._fetchFontBlobFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _fetchCoverBlobFromPeer(peerId, coverHash) {
        if (!this.node || !coverHash) return
        if (await hasCoverBlob(coverHash)) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            this._relayHintForPeer(peer),
            JSON.stringify({ type: 'GET_BLOB', v: PROTOCOL_VERSION, kind: 'cover', hash: coverHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const actualHash = await sha256Hex(resp.body)
        if (actualHash !== coverHash) {
            console.warn(`Cover blob hash mismatch for ${coverHash} (got ${actualHash})`)
            return
        }
        const mimeType = header.mimeType || 'image/webp'
        await saveCoverBlob(coverHash, new Blob([resp.body], { type: mimeType }), mimeType)
        this.callbacks.onLibraryChanged?.()
    }

    async _fetchFontBlobFromPeer(peerId, blobHash) {
        if (!this.node || !blobHash) return
        if (await hasFontBlob(blobHash)) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            this._relayHintForPeer(peer),
            JSON.stringify({ type: 'GET_BLOB', v: PROTOCOL_VERSION, kind: 'font', hash: blobHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const actualHash = await sha256Hex(resp.body)
        if (actualHash !== blobHash) {
            console.warn(`Font blob hash mismatch for ${blobHash} (got ${actualHash})`)
            return
        }
        const mimeType = isFontBundleBytes(resp.body) ? FONT_BUNDLE_MIME : detectFontMime(resp.body)
        await saveFontBlob(blobHash, new Blob([resp.body], { type: mimeType }), mimeType)
        this.callbacks.onThemesOrFontsChanged?.()
    }

    // -------------------------------------------------------------------------
    // Incremental Live Pushes (`SYNC_PATCH`)
    // -------------------------------------------------------------------------

    _reloadUnsyncedStateFromStorage() {
        const wasUnsynced = this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0
        this._unsyncedSeq.clear()
        this._peerAckedSeq.clear()
        this._loadUnsyncedState()
        const isUnsynced = this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0
        if (wasUnsynced !== isUnsynced) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    _loadUnsyncedState() {
        try {
            if (typeof localStorage === 'undefined') return
            const raw = localStorage.getItem('foliate-sync-unsynced-v1')
            if (!raw) return
            const data = JSON.parse(raw)
            if (!data || typeof data !== 'object') return
            if (Number.isFinite(data.seq) && data.seq > this._localChangeSeq) {
                this._localChangeSeq = data.seq
            }
            if (Array.isArray(data.unsynced)) {
                for (const entry of data.unsynced) {
                    if (Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1])) {
                        this._unsyncedSeq.set(entry[0], entry[1])
                        if (entry[1] > this._localChangeSeq) this._localChangeSeq = entry[1]
                    }
                }
            }
            if (Array.isArray(data.acked)) {
                for (const peerEntry of data.acked) {
                    if (!Array.isArray(peerEntry) || typeof peerEntry[0] !== 'string' || !Array.isArray(peerEntry[1])) continue
                    const map = new Map()
                    for (const kv of peerEntry[1]) {
                        if (Array.isArray(kv) && typeof kv[0] === 'string' && Number.isFinite(kv[1])) {
                            map.set(kv[0], kv[1])
                        }
                    }
                    if (map.size > 0) this._peerAckedSeq.set(peerEntry[0], map)
                }
            }
        } catch { /* ignore malformed storage */ }
    }

    _saveUnsyncedState() {
        try {
            if (typeof localStorage === 'undefined') return
            if (this._unsyncedSeq.size === 0) {
                localStorage.removeItem('foliate-sync-unsynced-v1')
                return
            }
            const acked = []
            for (const [pid, map] of this._peerAckedSeq.entries()) {
                if (map.size > 0) acked.push([pid, Array.from(map.entries())])
            }
            localStorage.setItem('foliate-sync-unsynced-v1', JSON.stringify({
                seq: this._localChangeSeq,
                unsynced: Array.from(this._unsyncedSeq.entries()),
                acked,
            }))
        } catch { /* ignore storage errors */ }
    }

    _markUnsynced(entityKey) {
        const wasUnsynced = this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0
        this._unsyncedSeq.set(entityKey, ++this._localChangeSeq)
        this._saveUnsyncedState()
        if (!wasUnsynced) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
    }

    _recordPeerAck(peerId, entityKey, seq) {
        let map = this._peerAckedSeq.get(peerId)
        if (!map) {
            map = new Map()
            this._peerAckedSeq.set(peerId, map)
        }
        if ((map.get(entityKey) || 0) < seq) {
            map.set(entityKey, seq)
            this._saveUnsyncedState()
        }
    }

    _markPeerAckedUpTo(peerId, maxSeq) {
        for (const [k, seq] of this._unsyncedSeq.entries()) {
            if (seq <= maxSeq) this._recordPeerAck(peerId, k, seq)
        }
        this._checkAnyPeerHasAllUnsynced()
    }

    _checkAnyPeerHasAllUnsynced() {
        if (this._unsyncedSeq.size === 0) return true
        for (const ackedMap of this._peerAckedSeq.values()) {
            let hasAll = true
            for (const [k, seq] of this._unsyncedSeq.entries()) {
                if ((ackedMap.get(k) || 0) < seq) { hasAll = false; break }
            }
            if (hasAll) {
                this._unsyncedSeq.clear()
                this._peerAckedSeq.clear()
                this._saveUnsyncedState()
                return true
            }
        }
        return false
    }

    async _pushRecordsToOnlinePeers(records, entityKey = null, { includePeerId = null } = {}) {
        if (!this.node || !Array.isArray(records) || records.length === 0) return []
        const seq = entityKey ? (this._unsyncedSeq.get(entityKey) || this._localChangeSeq) : null
        const peers = await getAllPeers(this.endpointId)
        const targets = [...this._targetPeersForBroadcast(peers)]
        if (includePeerId && !targets.some(p => p.deviceId === includePeerId)) {
            const extra = peers.find(p => p.deviceId === includePeerId)
            if (extra) targets.push(extra)
        }
        if (!targets.length) return []

        const deliveredSet = new Set()
        for (let i = 0; i < records.length; i += RECORD_BATCH_SIZE) {
            const chunk = records.slice(i, i + RECORD_BATCH_SIZE)
            const payload = JSON.stringify({
                type: 'SYNC_PATCH',
                v: PROTOCOL_VERSION,
                ...this._gcHeaderSummary(),
                records: chunk,
            })
            const results = await Promise.allSettled(targets.map(peer =>
                this.node.send_rpc(peer.deviceId, this._relayHintForPeer(peer), payload, null)
                    .then(() => peer.deviceId),
            ))
            for (const r of results) {
                if (r.status === 'fulfilled') deliveredSet.add(r.value)
            }
        }

        const deliveredPeerIds = Array.from(deliveredSet)
        if (entityKey && deliveredPeerIds.length > 0) {
            for (const pid of deliveredPeerIds) this._recordPeerAck(pid, entityKey, seq)
            if (this._checkAnyPeerHasAllUnsynced()) {
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }
        return deliveredPeerIds
    }

    async saveLocalPosition(position, { immediate = false } = {}) {
        if (!position?.contentHash) return
        const contentHash = position.contentHash
        const devId = position.deviceId || this.endpointId || 'local'
        const key = `pos:${contentHash}`
        this._markUnsynced(key)

        await this._putLocalRecords([{
            key: Keys.position(contentHash, devId),
            hlc: position.hlc,
            value: normalizePositionValue(position),
        }], { push: immediate && Boolean(this.node), entityKey: key })

        const existing = this.positionPushTimers.get(contentHash)
        if (existing) clearTimeout(existing)
        if (immediate) {
            this.positionPushTimers.delete(contentHash)
        } else if (this.node) {
            const timer = setTimeout(() => {
                this.positionPushTimers.delete(contentHash)
                this._pushLatestPosition(contentHash).catch(() => {})
            }, PROGRESS_DEBOUNCE_MS)
            this.positionPushTimers.set(contentHash, timer)
        }
    }

    async _pushLatestPosition(contentHash) {
        if (!this.node || !contentHash) return
        const devId = this.endpointId || 'local'
        const rec = await getSyncRecord(Keys.position(contentHash, devId))
        if (!rec) return
        await this._pushRecordsToOnlinePeers([stripSeq(rec)], `pos:${contentHash}`)
    }

    async saveImportedBook({ contentHash, meta, metaHlc, coverHash, coverHlc, cancelDeleteState, localPatch }) {
        const entries = [{
            key: Keys.bookMeta(contentHash),
            ...(metaHlc ? { hlc: metaHlc } : {}),
            value: normalizeBookMetaValue(meta),
        }]
        if (coverHash) {
            entries.push({
                key: Keys.bookCover(contentHash),
                ...(coverHlc ? { hlc: coverHlc } : {}),
                value: { coverHash },
            })
        }
        if (cancelDeleteState) {
            entries.push({
                key: Keys.bookDelete(contentHash),
                value: {
                    proposedBy: cancelDeleteState.proposedBy || '',
                    proposedAt: cancelDeleteState.proposedAt || 0,
                    cancelledAt: cancelDeleteState.cancelledAt || Date.now(),
                },
            })
        }
        await this._putLocalRecords(entries, { push: Boolean(this.node), entityKey: `book:${contentHash}` })
        if (localPatch) {
            await updateLocalBook(contentHash, localPatch)
        }
        return getBook(contentHash)
    }

    async setBookCompleted(contentHash, completed) {
        if (!contentHash) return
        await this._putLocalRecords([{
            key: Keys.bookCompleted(contentHash),
            value: { completed: Boolean(completed) },
        }], { push: Boolean(this.node), entityKey: `book:${contentHash}` })
    }

    async setBookCover(contentHash, coverHash) {
        if (!contentHash) return
        await this._putLocalRecords([{
            key: Keys.bookCover(contentHash),
            value: { coverHash: coverHash || null },
        }], { push: Boolean(this.node), entityKey: `book:${contentHash}` })
    }

    async saveLocalBookmark(bm) {
        if (!bm?.contentHash || !bm?.cfi) return
        await this._putLocalRecords([{
            key: Keys.bookmark(bm.contentHash, bm.cfi),
            ...(bm.hlc ? { hlc: bm.hlc } : {}),
            value: normalizeBookmarkValue(bm),
        }], { push: Boolean(this.node), entityKey: `bm:${bm.contentHash}:${bm.cfi}` })
    }

    flushPendingPushes() {
        for (const [contentHash, timer] of this.positionPushTimers.entries()) {
            clearTimeout(timer)
            this.positionPushTimers.delete(contentHash)
            this._pushLatestPosition(contentHash).catch(() => {})
        }
        if (this.settingsPushTimer) {
            clearTimeout(this.settingsPushTimer)
            this.settingsPushTimer = null
            getSettings().then(s => this._saveAndPushLocalSettings(s)).catch(() => {})
        }
    }

    async broadcastAvailableFiles() {
        if (!this.node) return
        const [localFileHashes, rootHash] = await Promise.all([
            this._localFileHashes(),
            getSyncRootHash(),
        ])
        const files = await computeLocalFilesHash(localFileHashes)
        const relay = this._activeTransport === 'gateway' ? '' : (this.relayUrl || '')
        const peers = await getAllPeers(this.endpointId)
        for (const peer of this._targetPeersForBroadcast(peers)) {
            this.node.send_rpc(
                peer.deviceId,
                this._relayHintForPeer(peer),
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    ...(relay ? { relay } : {}),
                    root: rootHash,
                    files,
                }),
                null,
            ).catch(() => {})
        }
    }

    isBookAvailableOnAnyPeer(contentHash) {
        if (!contentHash) return false
        for (const hashes of this.peerAvailableFiles.values()) {
            if (hashes.has(contentHash)) return true
        }
        return false
    }

    async undeleteBook(book) {
        if (!book?.contentHash) return
        const ch = book.contentHash
        const ds = normalizeDeleteState(book.deleteState)
        await updateLocalBook(ch, { hiddenLocally: false })
        if (ds && ds.proposedAt > ds.cancelledAt) {
            await this._putLocalRecords([{
                key: Keys.bookDelete(ch),
                value: {
                    proposedBy: ds.proposedBy,
                    proposedAt: ds.proposedAt,
                    cancelledAt: Math.max(Date.now(), ds.proposedAt + 1),
                },
            }], { push: true, entityKey: `book:${ch}` })
        }
        this.broadcastAvailableFiles().catch(() => {})
    }

    async findPeersWithBook(contentHash) {
        const peers = await getAllPeers(this.endpointId)
        return peers.map(p => ({
            ...p,
            online: this.isPeerConnected(p.deviceId),
            hasBook: this.peerAvailableFiles.get(p.deviceId)?.has(contentHash) || false,
        }))
    }

    async downloadBookFromPeer(contentHash, { onProgress } = {}) {
        if (!this.node) throw new Error('Sync is not active')
        const candidates = await this.findPeersWithBook(contentHash)
        const ordered = [
            ...candidates.filter(p => p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => p.isGateway && !p.online),
            ...candidates.filter(p => !p.isGateway && p.online && p.hasBook),
            ...candidates.filter(p => !p.isGateway && p.online && !p.hasBook),
            ...candidates.filter(p => !p.isGateway && !p.online),
        ]
        if (!ordered.length) throw new Error('No paired devices available')

        let lastErr = null
        let reachedAnyPeer = false
        let declinedByPeer = null
        let uploadsDisabledByPeer = null
        const localBook = await getBook(contentHash)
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
                    const makeProgress = transport => (received, total) => {
                        const cur = this.activeTransfers.get(transferId)
                        const absReceived = reqOffset + received
                        const absTotal = total > 0 ? reqOffset + total : (cur?.total || 0)
                        if (cur) {
                            cur.transport = transport
                            cur.received = absReceived
                            if (absTotal > 0) cur.total = absTotal
                            this._emitTransfers(false)
                        }
                        onProgress?.(absReceived, absTotal, transport, peer.name || 'Peer')
                    }
                    let resp = await this._downloadBookViaWebRTC(peer, contentHash, reqOffset, makeProgress('WebRTC'))
                    if (!resp) {
                        resp = await this.node.download_blob(
                            peer.deviceId,
                            this._relayHintForPeer(peer),
                            JSON.stringify({
                                type: 'GET_BLOB',
                                v: PROTOCOL_VERSION,
                                kind: 'book',
                                hash: contentHash,
                                offset: reqOffset,
                            }),
                            makeProgress(this._activeTransport === 'gateway' ? 'Gateway' : 'Iroh'),
                        )
                    }
                    reachedAnyPeer = true
                    const header = JSON.parse(resp.headerJson)
                    if (!header.ok) {
                        const errText = String(header.error || '')
                        if (/declined/i.test(errText)) {
                            declinedByPeer = peer.name || 'Peer'
                            lastErr = new Error(`Upload was declined on ${declinedByPeer}`)
                        } else if (/uploads disabled/i.test(errText)) {
                            uploadsDisabledByPeer = peer.name || 'Peer'
                            lastErr = new Error(`Uploads are disabled on ${uploadsDisabledByPeer}`)
                        } else {
                            lastErr = new Error(`${peer.name} doesn't have this book downloaded`)
                        }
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
                        if (combined.byteLength > 0) this.partialDownloads.set(contentHash, combined)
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
                    const book = await getBook(contentHash)
                    if (!book) throw new Error('Book record disappeared')
                    await saveBookFile(contentHash, file)
                    await updateLocalBook(contentHash, {
                        hasFile: true,
                        hiddenLocally: false,
                    })
                    this.callbacks.onLibraryChanged?.()
                    this.broadcastAvailableFiles().catch(() => {})
                    return contentHash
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
            if (declinedByPeer) {
                throw new Error(`Upload was declined on ${declinedByPeer}.`)
            }
            if (uploadsDisabledByPeer) {
                throw new Error(`Uploads are disabled on ${uploadsDisabledByPeer}.`)
            }
            throw new Error('None of your currently online devices have this book file downloaded. Open the app on a device that has the book and try again.')
        }
        throw lastErr || new Error('Could not reach any paired device. Open the app on a device that has this book and try again.')
    }

    // -------------------------------------------------------------------------
    // Delete Proposals (Tombstone-Based, Zero Distributed GC)
    // -------------------------------------------------------------------------

    async resolveDeleteProposals(selectedKeys) {
        const selected = new Set(selectedKeys)
        const proposals = Array.from(this._pendingProposals.values())
        this._pendingProposals.clear()

        const ackEntries = []
        for (const p of proposals) {
            const book = await getBook(p.contentHash)
            if (!book) continue
            const dismissed = { ...(book.dismissedDeleteProposals || {}), [p.key]: Date.now() }
            if (selected.has(p.key)) {
                await deleteBookFile(p.contentHash)
                await updateLocalBook(p.contentHash, {
                    hasFile: false,
                    hiddenLocally: true,
                    dismissedDeleteProposals: dismissed,
                })
                if (this.endpointId) {
                    ackEntries.push({
                        key: Keys.bookDelAck(p.contentHash, this.endpointId),
                        value: { proposalKey: p.key, acked: true },
                    })
                }
            } else {
                await updateLocalBook(p.contentHash, { dismissedDeleteProposals: dismissed })
            }
        }
        if (ackEntries.length > 0) {
            await this._putLocalRecords(ackEntries, { push: true })
        }
        this.callbacks.onLibraryChanged?.()
        this.broadcastAvailableFiles().catch(() => {})
        this._gcLocalBlobs().catch(() => {})
    }

    async proposeDeleteOnAllDevices(book) {
        const now = Date.now()
        const proposer = this.endpointId || 'local'
        const ch = book.contentHash
        const prevCancelled = book.deleteState?.cancelledAt || 0
        const prevProposed = book.deleteState?.proposedAt || 0
        const proposedAt = Math.max(now, prevCancelled + 1, prevProposed + 1)
        const pKey = `${proposer}:${proposedAt}`

        await deleteBookFile(ch)
        await updateLocalBook(ch, {
            hasFile: false,
            hiddenLocally: true,
            dismissedDeleteProposals: { ...(book.dismissedDeleteProposals || {}), [pKey]: now },
        })
        await this._putLocalRecords([
            {
                key: Keys.bookDelete(ch),
                value: { proposedBy: proposer, proposedAt, cancelledAt: prevCancelled },
            },
            {
                key: Keys.bookDelAck(ch, proposer),
                value: { proposalKey: pKey, acked: true },
            },
        ], { push: true, entityKey: `book:${ch}` })
        this.broadcastAvailableFiles().catch(() => {})
        this._gcLocalBlobs().catch(() => {})
    }

    async removeBookLocally(book) {
        const ch = book.contentHash
        const peers = await getAllPeers(this.endpointId)
        const hasPeers = this.isEnabled && peers.length > 0

        if (!hasPeers) {
            await deleteBookCompletely(ch)
            this._gcLocalBlobs().catch(() => {})
            return 'deleted'
        }

        if (book.hasFile) {
            const anyPeerHasFile = peers.some(p =>
                this.peerAvailableFiles.get(p.deviceId)?.has(ch))
            await deleteBookFile(ch)
            if (anyPeerHasFile) {
                await updateLocalBook(ch, { hasFile: false })
                this.broadcastAvailableFiles().catch(() => {})
                return 'offloaded'
            }
            await updateLocalBook(ch, { hasFile: false, hiddenLocally: true })
            this.broadcastAvailableFiles().catch(() => {})
            this._gcLocalBlobs().catch(() => {})
            return 'removed-local'
        } else {
            await updateLocalBook(ch, { hiddenLocally: true })
            this._gcLocalBlobs().catch(() => {})
            return 'hidden-local'
        }
    }
}
