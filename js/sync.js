import {
    getAllBookRecords,
    getBook,
    getBookByContentHash,
    saveBook,
    updateBookProgress,
    deleteBook,
    deleteBookRecordOnly,
    getBookFile,
    saveBookFile,
    deleteBookFile,
    getAllPositions,
    getPositionsForBook,
    getPosition,
    savePosition,
    deletePosition,
    rekeyBookPositionsAndBookmarks,
    getAllBookmarks,
    getBookmarksForBook,
    getBookmark,
    saveBookmark,
    getAllDeviceRecords,
    getAllPeers,
    getDeviceRecord,
    getPeer,
    saveDevice,
    deleteDevice,
    getAllThemeRecords,
    getThemeRecord,
    saveThemeRecord,
    getAllFontRecords,
    getFontRecord,
    saveFontRecord,
    getFontBlob,
    hasFontBlob,
    saveFontBlob,
    getAllDeviceSettings,
    getDeviceSettingsRecord,
    saveDeviceSettingsRecord,
    getRawReaderSettings,
    saveSettings,
    getSyncSettings,
    saveSyncSettings,
    getGroupConfig,
    saveGroupConfig,
} from './db.js'
import {
    PROTOCOL_VERSION,
    sha256Hex,
    hlcCompare,
    hlcTick,
    isDeviceActive,
    mergeDeviceRecord,
    serializeDeviceForSync,
    normalizeDeleteState,
    isBookGloballyDeleted,
    deleteProposalKey,
    areAllDevicesDeleteAcked,
    canPurgeDeletedBook,
    mergeRemoteBookMeta,
    serializeBookMetaForSync,
    mergePositionRecord,
    serializePositionForSync,
    reconcileBookActivePosition,
    mergeBookmarkRecord,
    serializeBookmarkForSync,
    mergeThemeRecord,
    serializeThemeForSync,
    mergeFontRecord,
    serializeFontForSync,
    extractSyncableReaderSettings,
    mergeDeviceSettingsRecord,
    serializeDeviceSettingsForSync,
    mergeGroupConfig,
    serializeGroupConfigForSync,
    computeLocalFilesHash,
    computeStateHashes,
} from './sync-model.js'
import { GatewayNode, importEd25519Key } from './gw-transport.js'

const PAIRING_PREFIX = 'reader-pair:v2:'
const PAIRING_TTL_MS = 5 * 60 * 1000
const RECONNECT_INTERVAL_MS = 60 * 60 * 1000
const PROGRESS_DEBOUNCE_MS = 3_000
const SETTINGS_DEBOUNCE_MS = 2_000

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
        if (trimmed.startsWith('reader-pair:v1:')) {
            throw new Error('This is a v1 sync code — please update the other device to sync v2')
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
        throw new Error('Incomplete sync code')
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
    sharedStunServers = ''
    sharedGatewayUrl = ''
    _selfDevice = null
    node = null
    status = 'disabled' // disabled | starting | online | offline | error | paused-mobile
    lastError = ''
    endpointId = ''
    relayUrl = ''
    onlinePeers = new Set()
    peerErrors = new Map() // deviceId -> protocol/auth error string
    peerAvailableFiles = new Map() // deviceId -> Set<contentHash>
    peerLocalFilesHash = new Map() // deviceId -> localFilesHash string
    peerLastRemoteSeq = new Map() // deviceId -> last seq received from peer
    _localSeq = 0
    _changeLogBaseSeq = 0
    _changeLog = new Map() // entityKey -> { seq: number, kind: string, record: object }
    activePairing = null // { secret, expiresAt, code }
    syncingPeers = new Set()
    activeDownloads = 0
    activeUploads = 0
    activeTransfers = new Map()
    partialDownloads = new Map() // contentHash -> Uint8Array
    _transferSeq = 0
    _lastTransferEmit = 0
    positionPushTimers = new Map() // contentHash -> timeoutId
    settingsPushTimer = null
    reconnectTimer = null
    callbacks = {}
    _pendingProposals = new Map() // key -> proposal
    _localChangeSeq = 0
    _unsyncedSeq = new Map() // entityKey -> latest local change seq
    _peerAckedSeq = new Map() // peerId -> Map<entityKey, seq>
    _patchQueue = Promise.resolve()

    constructor(callbacks = {}) {
        this.callbacks = callbacks
    }

    _withPatchLock(fn) {
        const run = this._patchQueue.then(fn, fn)
        this._patchQueue = run.catch(() => {})
        return run
    }

    async init() {
        this.settings = await getSyncSettings()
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
        if (!this.settings.syncMode) {
            this.settings.syncMode = this.settings.enabled ? 'on' : 'off'
            dirty = true
        }
        if (!this.settings.gwSyncMode) {
            this.settings.gwSyncMode = 'off'
            dirty = true
        }
        if (typeof this.settings.gatewayUrl !== 'string') {
            this.settings.gatewayUrl = ''
            dirty = true
        }
        if (!this.settings.uploadMode) {
            this.settings.uploadMode = 'wifi'
            dirty = true
        }
        if (dirty) await saveSyncSettings(this.settings)

        // Restore cached peer local-file lists & seq cursors so reloads skip GET_LOCAL_FILES / full reconcile
        this._loadPeerCaches()

        // Migrate any legacy inline customFonts into `fonts` + `fontBlobs` stores
        await this.migrateLegacyFontsIfNeeded()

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

    async migrateLegacyFontsIfNeeded() {
        const raw = await getRawReaderSettings()
        if (!raw || raw._fontsMigrated) return
        const legacyFonts = Array.isArray(raw.customFonts) ? raw.customFonts : []
        const now = Date.now()
        for (const f of legacyFonts) {
            if (!f?.id) continue
            const payload = f.dataUrl || f.css
            if (!payload) continue
            const kind = f.dataUrl ? 'file' : 'css'
            const bytes = TEXT_ENCODER.encode(payload)
            const blobHash = await sha256Hex(bytes)
            await saveFontBlob(blobHash, payload)
            const existing = await getFontRecord(f.id)
            if (!existing) {
                await saveFontRecord({
                    id: f.id,
                    name: f.name || 'Custom Font',
                    kind,
                    blobHash,
                    blobSize: bytes.byteLength,
                    hlc: { wall: now, counter: 0, node: this.endpointId || 'local' },
                    deleted: false,
                })
            }
        }
        await saveSettings({ ...raw, _fontsMigrated: true })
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
        return this.settings?.syncMode || (this.settings?.enabled ? 'on' : 'off')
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
            if (!this.canSyncNow() && !this.activePairing && this.activeDownloads === 0 && this.activeUploads === 0) {
                await this.stop()
                if (this.syncMode === 'manual' || this.gwSyncMode === 'manual') {
                    this._setStatus('manual')
                }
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

    getStatusSnapshot() {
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
            onlineCount: this.onlinePeers.size,
            syncing: this.syncingPeers.size > 0,
            downloading: this.activeDownloads > 0,
            uploading: this.activeUploads > 0,
            hasUnsyncedLocal: this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0,
        }
    }

    async setEnabled(enabled) {
        await this.setSyncMode(enabled ? 'on' : 'off')
    }

    async setSyncMode(mode) {
        const normalized = (mode === 'manual' || mode === 'wifi' || mode === 'on') ? mode : 'off'
        const nextGwMode = normalized !== 'off' ? 'off' : this.gwSyncMode
        this.settings = {
            ...this.settings,
            syncMode: normalized,
            gwSyncMode: nextGwMode,
            enabled: normalized !== 'off' || nextGwMode !== 'off',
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
            enabled: nextP2pMode !== 'off' || normalized !== 'off',
        }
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

    async _ensureSelfDeviceRecord({ reactivate = false } = {}) {
        if (!this.endpointId) return null
        const now = Date.now()
        let selfDev = await getDeviceRecord(this.endpointId)
        if (!selfDev) {
            selfDev = {
                deviceId: this.endpointId,
                addedAt: now,
                removedAt: 0,
                name: this.settings.deviceName || guessDefaultDeviceName(),
                color: this.settings.deviceColor || '',
                profileHlc: { wall: now, counter: 0, node: this.endpointId },
                relayUrl: this.relayUrl || '',
                relayUpdatedAt: this.relayUrl ? now : 0,
                isGateway: false,
                lastSeenAt: now,
            }
            await saveDevice(selfDev)
        } else {
            let dirty = false
            if (reactivate && !isDeviceActive(selfDev)) {
                selfDev = { ...selfDev, addedAt: Math.max(now, (selfDev.removedAt || 0) + 1) }
                dirty = true
            }
            if (this.relayUrl && this.relayUrl !== selfDev.relayUrl) {
                selfDev = {
                    ...selfDev,
                    relayUrl: this.relayUrl,
                    relayUpdatedAt: Math.max(now, (selfDev.relayUpdatedAt || 0) + 1),
                }
                dirty = true
            }
            if (dirty) await saveDevice(selfDev)
        }
        this._selfDevice = selfDev
        if (selfDev.name !== this.settings.deviceName || (selfDev.color || '') !== (this.settings.deviceColor || '')) {
            this.settings = { ...this.settings, deviceName: selfDev.name, deviceColor: selfDev.color || '' }
            await saveSyncSettings(this.settings)
        }
        return selfDev
    }

    /**
     * Edit ANY device's name and/or color (self or any paired peer).
     * Touches ONLY 1 DeviceRecord (0 books touched!) and propagates via SYNC_PATCH.
     */
    async updateDeviceProfile(targetDeviceId, { name, color }) {
        if (!targetDeviceId) return null
        const existing = await getDeviceRecord(targetDeviceId)
        if (!existing) return null
        const now = Date.now()
        const nextName = name !== undefined ? (name.trim() || existing.name || 'Device') : existing.name
        const nextColor = color !== undefined ? color.trim() : (existing.color || '')
        if (nextName === existing.name && nextColor === (existing.color || '')) return existing

        const next = {
            ...existing,
            name: nextName,
            color: nextColor,
            profileHlc: hlcTick(existing.profileHlc, this.endpointId || 'local', now),
        }
        await saveDevice(next)

        if (targetDeviceId === this.endpointId) {
            this._selfDevice = next
            this.settings = { ...this.settings, deviceName: next.name, deviceColor: next.color }
            await saveSyncSettings(this.settings)
        }

        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this.callbacks.onLibraryChanged?.()
        this._markUnsynced(`dev:${targetDeviceId}`)
        await this._pushPatchToOnlinePeers({ devices: [serializeDeviceForSync(next)] }, `dev:${targetDeviceId}`)
        return next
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
                    ...(deviceColor !== undefined ? { deviceColor: deviceColor.trim() } : {}),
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
    // Synced Themes, Fonts & Per-Device Settings API
    // -------------------------------------------------------------------------

    async saveAndSyncTheme(themeObj) {
        if (!themeObj?.id) return null
        const existing = await getThemeRecord(themeObj.id)
        const now = Date.now()
        const rec = {
            id: themeObj.id,
            name: themeObj.name || 'Custom',
            bg: themeObj.bg || '#f4ecd8',
            fg: themeObj.fg || '#3b2f2f',
            pageMuted: themeObj.pageMuted || '#6e5c4f',
            menuBg: themeObj.menuBg || themeObj.bg || '#f8f2e2',
            menuFg: themeObj.menuFg || themeObj.fg || '#3b2f2f',
            menuMuted: themeObj.menuMuted || '#6e5c4f',
            menuActive: themeObj.menuActive || '#eae1cc',
            accent: themeObj.accent || '#2e7d32',
            accentMenu: themeObj.accentMenu || themeObj.accent || '#2e7d32',
            ok: themeObj.ok || '#dfe9cf',
            okText: themeObj.okText || '#1b5e20',
            error: themeObj.error || '#f5d5cf',
            errorText: themeObj.errorText || '#991b1b',
            syncConnected: themeObj.syncConnected || themeObj.okText || '#2e9e4f',
            syncOnline: themeObj.syncOnline || themeObj.menuMuted || '#b5a695',
            syncOffline: themeObj.syncOffline || themeObj.errorText || '#e04f4f',
            hlc: hlcTick(existing?.hlc, this.endpointId || 'local', now),
            deleted: false,
        }
        await saveThemeRecord(rec)
        this._markUnsynced(`theme:${rec.id}`)
        this._pushPatchToOnlinePeers({ themes: [serializeThemeForSync(rec)] }, `theme:${rec.id}`).catch(() => {})
        return rec
    }

    async deleteAndSyncTheme(themeId) {
        if (!themeId) return
        const existing = await getThemeRecord(themeId)
        if (!existing) return
        const rec = {
            ...existing,
            hlc: hlcTick(existing.hlc, this.endpointId || 'local', Date.now()),
            deleted: true,
        }
        await saveThemeRecord(rec)
        this._markUnsynced(`theme:${rec.id}`)
        this._pushPatchToOnlinePeers({ themes: [serializeThemeForSync(rec)] }, `theme:${rec.id}`).catch(() => {})
    }

    async saveAndSyncFont({ id, name, kind, payload }) {
        if (!payload) return null
        const bytes = TEXT_ENCODER.encode(payload)
        const blobHash = await sha256Hex(bytes)
        await saveFontBlob(blobHash, payload)

        // Replace any existing active font with the same name by marking it deleted
        const all = await getAllFontRecords()
        const now = Date.now()
        const changedFonts = []
        for (const existing of all) {
            if (!existing.deleted && existing.name === name && existing.id !== id) {
                const del = {
                    ...existing,
                    hlc: hlcTick(existing.hlc, this.endpointId || 'local', now),
                    deleted: true,
                }
                await saveFontRecord(del)
                changedFonts.push(serializeFontForSync(del))
            }
        }

        const prev = id ? await getFontRecord(id) : null
        const rec = {
            id: id || Date.now().toString(36),
            name: name || 'Custom Font',
            kind: kind === 'css' ? 'css' : 'file',
            blobHash,
            blobSize: bytes.byteLength,
            hlc: hlcTick(prev?.hlc, this.endpointId || 'local', now),
            deleted: false,
        }
        await saveFontRecord(rec)
        changedFonts.push(serializeFontForSync(rec))
        this._markUnsynced(`font:${rec.id}`)
        this._pushPatchToOnlinePeers({ fonts: changedFonts }, `font:${rec.id}`).catch(() => {})
        return rec
    }

    async deleteAndSyncFont(fontId) {
        if (!fontId) return
        const existing = await getFontRecord(fontId)
        if (!existing) return
        const rec = {
            ...existing,
            hlc: hlcTick(existing.hlc, this.endpointId || 'local', Date.now()),
            deleted: true,
        }
        await saveFontRecord(rec)
        this._markUnsynced(`font:${rec.id}`)
        this._pushPatchToOnlinePeers({ fonts: [serializeFontForSync(rec)] }, `font:${rec.id}`).catch(() => {})
    }

    /**
     * Snapshot this device's reader settings to `deviceSettings[self]` (debounced)
     * so other devices / gateway store it for future inspection without auto-applying.
     */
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
        const existing = await getDeviceSettingsRecord(this.endpointId)
        const syncable = extractSyncableReaderSettings(readerSettings)
        const rec = {
            deviceId: this.endpointId,
            settings: syncable,
            hlc: hlcTick(existing?.hlc, this.endpointId, Date.now()),
        }
        await saveDeviceSettingsRecord(rec)
        this._markUnsynced(`settings:${this.endpointId}`)
        await this._pushPatchToOnlinePeers(
            { deviceSettings: [serializeDeviceSettingsForSync(rec)] },
            `settings:${this.endpointId}`,
        )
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

                await this._ensureSelfDeviceRecord()
                await this.ensureLocalBooksIndexed()

                node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                    this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                        console.warn('Incoming gateway sync stream error:', err)
                    })
                })
                node.set_on_peer_status((peerId, online) => {
                    if (online) this.onlinePeers.add(peerId)
                    else this.onlinePeers.delete(peerId)
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                })

                const connected = await node.wait_online(10_000)
                this.relayUrl = ''
                await this._ensureSelfDeviceRecord()
                this._setStatus(connected ? 'online' : 'offline')

                const rawSettings = await getRawReaderSettings()
                if (rawSettings) {
                    const existingDs = await getDeviceSettingsRecord(this.endpointId)
                    if (!existingDs) {
                        await saveDeviceSettingsRecord({
                            deviceId: this.endpointId,
                            settings: extractSyncableReaderSettings(rawSettings),
                            hlc: { wall: Date.now(), counter: 0, node: this.endpointId },
                        })
                    }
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

            await this._ensureSelfDeviceRecord()
            await this.ensureLocalBooksIndexed()

            node.set_on_incoming_stream((peerId, headerJson, body, responder) => {
                this._handleIncomingStream(peerId, headerJson, body, responder).catch(err => {
                    console.warn('Incoming sync stream error:', err)
                })
            })
            node.set_on_peer_status((peerId, online) => {
                if (online) this.onlinePeers.add(peerId)
                else this.onlinePeers.delete(peerId)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            })

            // Wait for relay connection (bounded timeout so UI doesn't stall offline)
            const relay = await Promise.race([
                node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 10_000)),
            ])
            this.relayUrl = relay || node.relay_url() || this.settings.relayUrl || ''
            await this._ensureSelfDeviceRecord()
            this._setStatus(this.relayUrl ? 'online' : 'offline')

            // Ensure initial deviceSettings snapshot exists for this device
            const rawSettings = await getRawReaderSettings()
            if (rawSettings) {
                const existingDs = await getDeviceSettingsRecord(this.endpointId)
                if (!existingDs) {
                    await saveDeviceSettingsRecord({
                        deviceId: this.endpointId,
                        settings: extractSyncableReaderSettings(rawSettings),
                        hlc: { wall: Date.now(), counter: 0, node: this.endpointId },
                    })
                }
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

    /**
     * Ensure every existing book has SHA-256 `contentHash`, `coverHash`, HLCs,
     * and any legacy 'local' position is rekeyed to `this.endpointId`.
     */
    async ensureLocalBooksIndexed() {
        const books = await getAllBookRecords()
        const now = Date.now()
        let updatedAny = false

        for (const book of books) {
            const updates = {}
            let dirty = false
            const oldHash = book.contentHash || book.id

            if (!book.contentHash) {
                const fileBlob = await getBookFile(book.id)
                if (fileBlob) {
                    try {
                        const buf = await fileBlob.arrayBuffer()
                        const hash = await sha256Hex(buf)
                        updates.contentHash = hash
                        updates.fileSize = fileBlob.size
                        updates.mimeType = fileBlob.type || ''
                        updates.hasFile = true
                        await rekeyBookPositionsAndBookmarks(oldHash, hash)
                        dirty = true
                    } catch (err) {
                        console.warn('Could not hash book:', book.title, err)
                    }
                }
            }

            const contentHash = updates.contentHash || book.contentHash || book.id

            if (book.coverDataUrl && !book.coverHash) {
                const compressed = await compressCoverForSync(book.coverDataUrl)
                if (compressed) {
                    updates.coverHash = compressed.hash
                    updates.coverDataHash = compressed.hash
                    updates.coverHlc = book.coverHlc || { wall: book.addedAt || now, counter: 0, node: this.endpointId || 'local' }
                    dirty = true
                }
            }

            if (!book.metaHlc) {
                updates.metaHlc = { wall: book.addedAt || now, counter: 0, node: this.endpointId || 'local' }
                dirty = true
            }
            if (!book.completedHlc) {
                updates.completedHlc = book.completed
                    ? { wall: book.lastOpenedAt || now, counter: 0, node: this.endpointId || 'local' }
                    : { wall: 0, counter: 0, node: '' }
                dirty = true
            }
            if (!book.coverHlc) {
                updates.coverHlc = { wall: 0, counter: 0, node: '' }
                dirty = true
            }

            if (this.endpointId) {
                // Rekey legacy 'local' position to our real endpointId
                const legacyPos = await getPosition(contentHash, 'local')
                if (legacyPos) {
                    const existingSelf = await getPosition(contentHash, this.endpointId)
                    if (!existingSelf) {
                        await savePosition({
                            ...legacyPos,
                            deviceId: this.endpointId,
                            hlc: legacyPos.hlc ? { ...legacyPos.hlc, node: this.endpointId } : { wall: legacyPos.readAt || now, counter: 0, node: this.endpointId },
                        })
                    }
                    await deletePosition(contentHash, 'local')
                    if (book.activeSource?.type === 'local' && book.activeSource.deviceId === 'local') {
                        updates.activeSource = { ...book.activeSource, deviceId: this.endpointId }
                        dirty = true
                    }
                } else if (book.lastCfi && book.activeSource?.type !== 'synced') {
                    const allPos = await getPositionsForBook(contentHash)
                    if (allPos.length === 0) {
                        const ts = book.lastOpenedAt || book.addedAt || now
                        const hlc = { wall: ts, counter: 0, node: this.endpointId }
                        await savePosition({
                            contentHash,
                            deviceId: this.endpointId,
                            cfi: book.lastCfi,
                            fraction: book.progressFraction || 0,
                            chapter: book.lastChapter || '',
                            locationLabel: book.locationLabel || '',
                            readAt: ts,
                            hlc,
                        })
                        updates.activeHlc = hlc
                        updates.activeSource = { type: 'local', deviceId: this.endpointId, updatedAt: ts }
                        dirty = true
                    }
                }
            }

            if (dirty) {
                await updateBookProgress(book.id, updates)
                updatedAny = true
            }
        }

        // Deduplicate any books sharing the same contentHash (e.g. from legacy migration)
        const refreshed = await getAllBookRecords()
        const byHash = new Map()
        for (const b of refreshed) {
            if (!b.contentHash) continue
            let list = byHash.get(b.contentHash)
            if (!list) { list = []; byHash.set(b.contentHash, list) }
            list.push(b)
        }
        for (const [, dups] of byHash) {
            if (dups.length <= 1) continue
            dups.sort((a, b) => {
                const scoreA = (a.hasFile ? 4 : 0) + (a.id === a.contentHash ? 2 : 0) + (!a.hiddenLocally ? 1 : 0)
                const scoreB = (b.hasFile ? 4 : 0) + (b.id === b.contentHash ? 2 : 0) + (!b.hiddenLocally ? 1 : 0)
                return scoreB - scoreA
            })
            let keeper = dups[0]
            for (let i = 1; i < dups.length; i++) {
                const dup = dups[i]
                const merged = mergeRemoteBookMeta(keeper, serializeBookMetaForSync(dup), {
                    myDeviceId: this.endpointId,
                    now,
                })
                if (merged.book) keeper = merged.book
                if (!keeper.hasFile && dup.hasFile) {
                    const blob = await getBookFile(dup.id)
                    if (blob) {
                        await saveBookFile(keeper.id, blob)
                        keeper.hasFile = true
                    }
                }
                if (!keeper.coverDataUrl && dup.coverDataUrl) {
                    keeper.coverDataUrl = dup.coverDataUrl
                    keeper.coverDataHash = dup.coverDataHash ?? dup.coverHash ?? null
                }
                await deleteBookFile(dup.id)
                await deleteBookRecordOnly(dup.id)
            }
            await saveBook(keeper)
            updatedAny = true
        }

        if (updatedAny) this.callbacks.onLibraryChanged?.()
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

    async prepareNewBookMetadata(file, coverDataUrl) {
        const buf = await file.arrayBuffer()
        const contentHash = await sha256Hex(buf)
        let coverHash = null
        let coverHlc = { wall: 0, counter: 0, node: '' }
        const now = Date.now()
        if (coverDataUrl) {
            const compressed = await compressCoverForSync(coverDataUrl)
            if (compressed) {
                coverHash = compressed.hash
                coverHlc = { wall: now, counter: 0, node: this.endpointId || 'local' }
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
    // Pairing (v2)
    // -------------------------------------------------------------------------

    async startPairingSession() {
        if (!this.isEnabled) {
            throw new Error('Enable P2P Sync or GW Sync first to show a pairing code')
        }
        if (!this.node) {
            await this.start()
        }
        if (!this.node) throw new Error(this.lastError || 'Sync node could not start')
        if (!this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) {
                await this._ensureSelfDeviceRecord({ reactivate: true })
                this._setStatus('online')
            }
        }
        await this._ensureSelfDeviceRecord({ reactivate: true })

        const secret = randomSecretBase64Url(16)
        const expiresAt = Date.now() + PAIRING_TTL_MS
        const localGw = (this.settings.gatewayUrl || '').trim()
        const sharedGw = (this.sharedGatewayUrl || '').trim()
        const payload = {
            v: PROTOCOL_VERSION,
            id: this.endpointId,
            r: this.relayUrl || '',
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

    async pairWithCode(rawCode, { confirmRelaySwitch } = {}) {
        const ticket = parsePairingCode(rawCode)

        // If the pairing code carries a custom (non-n0) relay URL:
        // - If this device has no custom relay set, adopt it automatically before
        //   starting the node so the new device never contacts n0.
        // - If this device already has a different custom relay set, ask whether
        //   to switch to the new relay URL.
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
                if (this.node) {
                    await this.stop()
                }
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            }
        }

        if (ticket.gatewayUrl) {
            if (ticket.gatewayShared) {
                if (!this.sharedGatewayUrl) {
                    const existing = await getGroupConfig().catch(() => null)
                    const rec = {
                        stunServers: typeof existing?.stunServers === 'string' ? existing.stunServers.trim() : this.sharedStunServers,
                        gatewayUrl: ticket.gatewayUrl,
                        hlc: existing?.hlc || { wall: 0, counter: 0, node: '' },
                    }
                    await saveGroupConfig(rec)
                    this.sharedGatewayUrl = ticket.gatewayUrl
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

        if (!this.relayUrl) {
            const relay = await Promise.race([
                this.node.wait_online(),
                new Promise(resolve => setTimeout(() => resolve(null), 8_000)),
            ])
            this.relayUrl = relay || this.node.relay_url() || this.settings.relayUrl || ''
            if (this.relayUrl) {
                await this._ensureSelfDeviceRecord({ reactivate: true })
                this._setStatus('online')
            }
        }
        await this._ensureSelfDeviceRecord({ reactivate: true })

        // In GW Sync mode, if the pairing code is for another device (not the gateway itself):
        // - If we are already paired with the gateway, ask the gateway to pair with the code (PAIR_WITH_CODE).
        // - If we are NOT paired with the gateway yet, send PAIR_REQUEST with targetId so the gateway
        //   forwards our pairing request to that paired device (which verifies the 128-bit secret).
        if (this._activeTransport === 'gateway') {
            const gwId = this.node.gateway_endpoint_id?.() || ''
            if (gwId && ticket.endpointId !== gwId) {
                const knownGw = await getDeviceRecord(gwId)
                const isPairedWithGw = Boolean(knownGw && (knownGw.removedAt || 0) <= (knownGw.addedAt || 0))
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
                    const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
                    gwResp = await this.node.send_rpc(
                        gwId,
                        null,
                        JSON.stringify({
                            type: 'PAIR_REQUEST',
                            v: PROTOCOL_VERSION,
                            targetId: ticket.endpointId,
                            secret: ticket.secret,
                            device: serializeDeviceForSync(selfDev),
                        }),
                        null,
                    )
                }
                const gwHeader = JSON.parse(gwResp.headerJson)
                if (!gwHeader.ok) {
                    throw new Error(gwHeader.error || 'Gateway pairing failed')
                }
                const now = Date.now()
                if (gwHeader.gateway?.deviceId) {
                    const g = gwHeader.gateway
                    const existingGw = await getDeviceRecord(g.deviceId)
                    const gwRemovedAt = existingGw?.removedAt || 0
                    const gwRelay = g.relayUrl || ''
                    await saveDevice({
                        deviceId: g.deviceId,
                        name: g.name || 'Gateway',
                        color: g.color || '',
                        relayUrl: gwRelay,
                        addedAt: Math.max(now, g.addedAt || 0, existingGw?.addedAt || 0, gwRemovedAt + 1),
                        removedAt: gwRemovedAt,
                        lastSeenAt: now,
                        profileHlc: g.profileHlc || { wall: now, counter: 0, node: g.deviceId },
                        relayUpdatedAt: gwRelay ? Math.max(g.relayUpdatedAt || 0, existingGw?.relayUpdatedAt || 0, now) : 0,
                        isGateway: true,
                    })
                }
                const remoteDev = gwHeader.device || {}
                const peerDeviceId = remoteDev.deviceId || ticket.endpointId
                const existingPeer = await getDeviceRecord(peerDeviceId)
                const peerRemovedAt = existingPeer?.removedAt || 0
                const peerRelay = remoteDev.relayUrl || ticket.relayUrl || ''
                const peer = {
                    deviceId: peerDeviceId,
                    name: remoteDev.name || ticket.deviceName || 'Paired Device',
                    color: remoteDev.color || ticket.deviceColor || '',
                    relayUrl: peerRelay,
                    addedAt: Math.max(now, remoteDev.addedAt || 0, existingPeer?.addedAt || 0, peerRemovedAt + 1),
                    removedAt: peerRemovedAt,
                    lastSeenAt: now,
                    profileHlc: remoteDev.profileHlc || { wall: now, counter: 0, node: ticket.endpointId },
                    relayUpdatedAt: peerRelay ? Math.max(remoteDev.relayUpdatedAt || 0, existingPeer?.relayUpdatedAt || 0, now) : 0,
                    isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
                }
                await saveDevice(peer)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this.syncWithPeer(gwId).catch(() => {})
                return peer
            }
        }

        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        const resp = await this.node.send_rpc(
            ticket.endpointId,
            ticket.relayUrl || null,
            JSON.stringify({
                type: 'PAIR_REQUEST',
                v: PROTOCOL_VERSION,
                secret: ticket.secret,
                device: serializeDeviceForSync(selfDev),
            }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok) {
            throw new Error(header.error || 'Pairing rejected')
        }

        const now = Date.now()
        const remoteDev = header.device || {}
        const existingPeer = await getDeviceRecord(ticket.endpointId)
        const peerRemovedAt = existingPeer?.removedAt || 0
        const peerRelay = remoteDev.relayUrl || ticket.relayUrl || ''
        const peer = {
            deviceId: ticket.endpointId,
            addedAt: Math.max(now, remoteDev.addedAt || 0, existingPeer?.addedAt || 0, peerRemovedAt + 1),
            removedAt: peerRemovedAt,
            name: remoteDev.name || ticket.deviceName || 'Paired Device',
            color: remoteDev.color || ticket.deviceColor || '',
            profileHlc: remoteDev.profileHlc || { wall: now, counter: 0, node: ticket.endpointId },
            relayUrl: peerRelay,
            relayUpdatedAt: peerRelay ? Math.max(remoteDev.relayUpdatedAt || 0, existingPeer?.relayUpdatedAt || 0, now) : 0,
            isGateway: Boolean(remoteDev.isGateway || ticket.isGateway),
            lastSeenAt: now,
        }
        await saveDevice(peer)
        this.onlinePeers.add(peer.deviceId)
        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        // Broadcast updated device roster to all other online peers
        this._broadcastDevices().catch(() => {})

        // Immediately sync with the newly paired device
        this.syncWithPeer(peer.deviceId).catch(err => console.warn('Initial sync failed:', err))
        return peer
    }

    async removePeer(deviceId) {
        const existing = await getDeviceRecord(deviceId)
        const now = Date.now()
        const updated = {
            deviceId,
            addedAt: existing?.addedAt || 0,
            removedAt: Math.max(now, (existing?.addedAt || 0) + 1),
            name: existing?.name || 'Removed Device',
            color: existing?.color || '',
            profileHlc: existing?.profileHlc || { wall: 0, counter: 0, node: '' },
            relayUrl: existing?.relayUrl || '',
            relayUpdatedAt: existing?.relayUpdatedAt || 0,
            isGateway: Boolean(existing?.isGateway),
            lastSeenAt: existing?.lastSeenAt || 0,
        }
        await saveDevice(updated)
        this.onlinePeers.delete(deviceId)
        this.peerErrors.delete(deviceId)
        this.peerAvailableFiles.delete(deviceId)
        this.node?.disconnect_peer(deviceId)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._broadcastDevices([updated]).catch(() => {})
        await this.purgeFullyAckedDeletions()
    }

    async removeSelf() {
        const peers = await getAllPeers(this.endpointId)
        const now = Date.now()
        if (this.node && this.endpointId && peers.length > 0) {
            const selfDev = await this._ensureSelfDeviceRecord()
            const tombstone = serializeDeviceForSync({
                ...selfDev,
                removedAt: Math.max(now, (selfDev.addedAt || 0) + 1),
            })
            await Promise.allSettled(
                peers.map(peer => this.node.send_rpc(
                    peer.deviceId,
                    peer.relayUrl || null,
                    JSON.stringify({
                        type: 'SYNC_PATCH',
                        v: PROTOCOL_VERSION,
                        devices: [tombstone],
                    }),
                    null,
                )),
            )
        }
        // Remove all local device records (do NOT write removedAt tombstones for
        // other peers — if this device later re-pairs with the group, local peer
        // tombstones would gossip and unpair those other devices from the group!).
        for (const peer of peers) {
            await deleteDevice(peer.deviceId)
            this.onlinePeers.delete(peer.deviceId)
            this.peerAvailableFiles.delete(peer.deviceId)
            this.peerLocalFilesHash.delete(peer.deviceId)
            this.peerLastRemoteSeq.delete(peer.deviceId)
            this.node?.disconnect_peer(peer.deviceId)
        }
        this._savePeerCaches()

        const oldEndpointId = this.endpointId || this.settings?.endpointId || ''
        if (oldEndpointId) {
            await deleteDevice(oldEndpointId)
        }
        if (this.node) {
            await this.stop()
        }
        this.settings = {
            ...this.settings,
            enabled: false,
            syncMode: 'off',
            gwSyncMode: 'off',
            secretKey: null,
            endpointId: '',
        }
        await saveSyncSettings(this.settings)
        this._selfDevice = null
        this.endpointId = ''
        this.relayUrl = ''
        this._setStatus('disabled')
        await this.purgeFullyAckedDeletions()
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch (v2)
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
            await responder.reply(JSON.stringify({
                ok: false,
                error: replyErr,
            }), null)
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

        // Update only connection metadata (lastSeenAt & relayUrl) — NEVER blindly overwrite peer.name!
        await this._withPatchLock(async () => {
            const fresh = await getPeer(peerId)
            if (!fresh) return
            const now = Date.now()
            const peerPatch = { ...fresh, lastSeenAt: now }
            if (msg.relayUrl && msg.relayUrl !== fresh.relayUrl) {
                peerPatch.relayUrl = msg.relayUrl
                peerPatch.relayUpdatedAt = Math.max(now, (fresh.relayUpdatedAt || 0) + 1)
            }
            if (msg.isGateway && !fresh.isGateway) peerPatch.isGateway = true
            await saveDevice(peerPatch)
        })

        switch (msg.type) {
            case 'SYNC_HELLO':
                await this._handleSyncHello(peerId, msg, responder)
                break
            case 'SYNC_RECONCILE':
                await this._handleSyncReconcile(peerId, msg, responder)
                break
            case 'SYNC_PATCH':
                await this._handleSyncPatch(peerId, msg, responder)
                break
            case 'GET_LOCAL_FILES':
                await this._handleGetLocalFiles(responder)
                break
            case 'GET_COVER':
                await this._handleGetCover(msg, responder)
                break
            case 'GET_FONT':
                await this._handleGetFont(msg, responder)
                break
            case 'GET_BOOK':
                await this._handleGetBook(peerId, msg, responder)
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
        const now = Date.now()
        const remoteDev = msg.device || {}
        const existingPeer = await getDeviceRecord(actualPeerId)
        const peerRemovedAt = existingPeer?.removedAt || 0
        const peerRelay = remoteDev.relayUrl || ''
        const peer = {
            deviceId: actualPeerId,
            addedAt: Math.max(now, remoteDev.addedAt || 0, existingPeer?.addedAt || 0, peerRemovedAt + 1),
            removedAt: peerRemovedAt,
            name: remoteDev.name || 'Paired Device',
            color: remoteDev.color || '',
            profileHlc: remoteDev.profileHlc || { wall: now, counter: 0, node: actualPeerId },
            relayUrl: peerRelay,
            relayUpdatedAt: peerRelay ? Math.max(remoteDev.relayUpdatedAt || 0, existingPeer?.relayUpdatedAt || 0, now) : 0,
            isGateway: Boolean(remoteDev.isGateway),
            lastSeenAt: now,
        }
        await saveDevice(peer)
        this.onlinePeers.add(actualPeerId)

        const selfDev = await this._ensureSelfDeviceRecord({ reactivate: true })
        await responder.reply(JSON.stringify({
            type: 'PAIR_ACCEPT',
            v: PROTOCOL_VERSION,
            ok: true,
            device: serializeDeviceForSync(selfDev),
        }), null)

        this.callbacks.onPeerPaired?.(peer)
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())

        this._broadcastDevices().catch(() => {})
        setTimeout(() => {
            this.syncWithPeer(peerId).catch(err => console.warn('Post-pair sync failed:', err))
        }, 300)
    }

    async _localFileHashes() {
        if (!this.canUploadNow()) return []
        const books = await getAllBookRecords()
        return books.filter(b => b.contentHash && b.hasFile && !b.hiddenLocally).map(b => b.contentHash)
    }

    async _loadFullSyncSnapshot() {
        const [devices, books, positions, bookmarks, themes, fonts, deviceSettings, groupConfig] = await Promise.all([
            getAllDeviceRecords(),
            getAllBookRecords(),
            getAllPositions(),
            getAllBookmarks(),
            getAllThemeRecords(),
            getAllFontRecords(),
            getAllDeviceSettings(),
            getGroupConfig(),
        ])
        const hashes = await computeStateHashes({
            devices, books, positions, bookmarks, themes, fonts, deviceSettings, groupConfig,
        })
        return { devices, books, positions, bookmarks, themes, fonts, deviceSettings, groupConfig, ...hashes }
    }

    async _handleGetLocalFiles(responder) {
        const localFileHashes = await this._localFileHashes()
        const localFilesHash = await computeLocalFilesHash(localFileHashes)
        await responder.reply(JSON.stringify({
            ok: true,
            v: PROTOCOL_VERSION,
            localFilesHash,
            localFileHashes,
        }), null)
    }

    _loadPeerCaches() {
        try {
            const raw = localStorage.getItem('foliate-sync-peer-cache')
            if (!raw) return
            const parsed = JSON.parse(raw)
            if (parsed?.files && typeof parsed.files === 'object') {
                for (const [pid, entry] of Object.entries(parsed.files)) {
                    if (entry && typeof entry.hash === 'string' && Array.isArray(entry.list)) {
                        this.peerLocalFilesHash.set(pid, entry.hash)
                        this.peerAvailableFiles.set(pid, new Set(entry.list))
                    }
                }
            }
            if (parsed?.seqs && typeof parsed.seqs === 'object') {
                for (const [pid, seq] of Object.entries(parsed.seqs)) {
                    if (typeof seq === 'number' && Number.isFinite(seq)) {
                        this.peerLastRemoteSeq.set(pid, seq)
                    }
                }
            }
        } catch { /* ignore */ }
    }

    _savePeerCaches() {
        try {
            const files = {}
            for (const [pid, hash] of this.peerLocalFilesHash.entries()) {
                const set = this.peerAvailableFiles.get(pid)
                files[pid] = { hash, list: set ? Array.from(set) : [] }
            }
            const seqs = {}
            for (const [pid, seq] of this.peerLastRemoteSeq.entries()) {
                seqs[pid] = seq
            }
            localStorage.setItem('foliate-sync-peer-cache', JSON.stringify({ files, seqs }))
        } catch { /* ignore */ }
    }

    async _syncPeerLocalFiles(peerId, relayHint, remoteHash) {
        const h = typeof remoteHash === 'string' ? remoteHash : ''
        if (!h) {
            this.peerAvailableFiles.set(peerId, new Set())
            this.peerLocalFilesHash.set(peerId, '')
            this._savePeerCaches()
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
                this.peerLocalFilesHash.set(peerId, typeof hdr.localFilesHash === 'string' ? hdr.localFilesHash : h)
                this._savePeerCaches()
            }
        } catch (err) {
            console.warn(`Failed to fetch local file list from ${peerId}:`, err?.message || err)
        }
    }

    _recordChangeLog(patch) {
        if (!patch || typeof patch !== 'object') return
        const entries = []
        if (Array.isArray(patch.devices)) {
            for (const r of patch.devices) if (r?.deviceId) entries.push([`dev:${r.deviceId}`, 'devices', r])
        }
        if (Array.isArray(patch.books)) {
            for (const r of patch.books) if (r?.contentHash) entries.push([`book:${r.contentHash}`, 'books', r])
        }
        if (Array.isArray(patch.positions)) {
            for (const r of patch.positions) if (r?.contentHash && r?.deviceId) entries.push([`pos:${r.contentHash}:${r.deviceId}`, 'positions', r])
        }
        if (Array.isArray(patch.bookmarks)) {
            for (const r of patch.bookmarks) if (r?.contentHash && r?.cfi) entries.push([`bm:${r.contentHash}:${r.cfi}`, 'bookmarks', r])
        }
        if (Array.isArray(patch.themes)) {
            for (const r of patch.themes) if (r?.id) entries.push([`theme:${r.id}`, 'themes', r])
        }
        if (Array.isArray(patch.fonts)) {
            for (const r of patch.fonts) if (r?.id) entries.push([`font:${r.id}`, 'fonts', r])
        }
        if (Array.isArray(patch.deviceSettings)) {
            for (const r of patch.deviceSettings) if (r?.deviceId) entries.push([`settings:${r.deviceId}`, 'deviceSettings', r])
        }
        if (patch.groupConfig) {
            entries.push(['groupConfig', 'groupConfig', patch.groupConfig])
        }
        if (!entries.length) return

        this._localSeq += 1
        const seq = this._localSeq
        for (const [key, kind, record] of entries) {
            // Re-insert so Map iteration order stays sorted by seq (oldest first)
            this._changeLog.delete(key)
            this._changeLog.set(key, { seq, kind, record })
        }
        while (this._changeLog.size > 500) {
            const oldestKey = this._changeLog.keys().next().value
            const dropped = this._changeLog.get(oldestKey)
            this._changeLog.delete(oldestKey)
            if (dropped && dropped.seq > this._changeLogBaseSeq) {
                this._changeLogBaseSeq = dropped.seq
            }
        }
    }

    _buildDeltaPatchSince(sinceSeq) {
        if (typeof sinceSeq !== 'number' || !Number.isFinite(sinceSeq)) return null
        if (sinceSeq < this._changeLogBaseSeq || sinceSeq >= this._localSeq) return null
        const merged = {
            devices: [],
            books: [],
            positions: [],
            bookmarks: [],
            themes: [],
            fonts: [],
            deviceSettings: [],
            groupConfig: null,
        }
        let count = 0
        for (const entry of this._changeLog.values()) {
            if (entry.seq <= sinceSeq) continue
            if (entry.kind === 'groupConfig') merged.groupConfig = entry.record
            else merged[entry.kind].push(entry.record)
            count += 1
        }
        if (count === 0) return null
        return {
            ...(merged.devices.length ? { devices: merged.devices } : {}),
            ...(merged.books.length ? { books: merged.books } : {}),
            ...(merged.positions.length ? { positions: merged.positions } : {}),
            ...(merged.bookmarks.length ? { bookmarks: merged.bookmarks } : {}),
            ...(merged.themes.length ? { themes: merged.themes } : {}),
            ...(merged.fonts.length ? { fonts: merged.fonts } : {}),
            ...(merged.deviceSettings.length ? { deviceSettings: merged.deviceSettings } : {}),
            ...(merged.groupConfig ? { groupConfig: merged.groupConfig } : {}),
        }
    }

    async _handleSyncHello(peerId, msg, responder) {
        if (typeof msg.localFilesHash === 'string') {
            const remoteHash = msg.localFilesHash
            if (remoteHash !== this.peerLocalFilesHash.get(peerId)) {
                const relayHint = msg.relayUrl || null
                this._syncPeerLocalFiles(peerId, relayHint, remoteHash).catch(() => {})
            }
        }
        const [localFileHashes, snap] = await Promise.all([
            this._localFileHashes(),
            this._loadFullSyncSnapshot(),
        ])
        const localFilesHash = await computeLocalFilesHash(localFileHashes)
        const deltaPatch = this._buildDeltaPatchSince(msg.sinceSeq)
        await responder.reply(JSON.stringify({
            type: 'SYNC_HELLO_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            relayUrl: this.relayUrl || '',
            isGateway: false,
            rootHash: snap.rootHash,
            hashes: snap.hashes,
            localFilesHash,
            seq: this._localSeq,
            ...(deltaPatch ? { deltaPatch } : {}),
        }), null)

        const booksMatched = (msg.rootHash && msg.rootHash === snap.rootHash)
            || (msg.hashes?.books && msg.hashes.books === snap.hashes.books)
        if (booksMatched) {
            this._recordPeerConvergedBooks(peerId)
                .then(() => this.purgeFullyAckedDeletions({ sourcePeerId: peerId }))
                .catch(() => {})
        }
    }

    async _handleSyncReconcile(peerId, msg, responder) {
        // Apply any incoming small collections first (devices, themes, fonts)
        const incomingSmallPatch = {
            devices: Array.isArray(msg.devices) ? msg.devices : [],
            themes: Array.isArray(msg.themes) ? msg.themes : [],
            fonts: Array.isArray(msg.fonts) ? msg.fonts : [],
            ...(msg.groupConfig && typeof msg.groupConfig === 'object' ? { groupConfig: msg.groupConfig } : {}),
        }
        if (incomingSmallPatch.devices.length || incomingSmallPatch.themes.length || incomingSmallPatch.fonts.length || incomingSmallPatch.groupConfig) {
            await this._applyIncomingPatch(peerId, incomingSmallPatch)
        }

        const snap = await this._loadFullSyncSnapshot()
        const replyPatch = {}
        const needBooks = []
        const needSettings = []

        if (Array.isArray(msg.devices)) {
            replyPatch.devices = snap.devices.map(serializeDeviceForSync)
        }
        if (Array.isArray(msg.themes)) {
            replyPatch.themes = snap.themes.map(serializeThemeForSync)
        }
        if (Array.isArray(msg.fonts)) {
            replyPatch.fonts = snap.fonts.map(serializeFontForSync)
        }
        if ('groupConfig' in msg && snap.groupConfig) {
            replyPatch.groupConfig = serializeGroupConfigForSync(snap.groupConfig)
        }

        // Compare per-device settings HLCs
        if (msg.settingsHlcs && typeof msg.settingsHlcs === 'object') {
            const ourByDev = new Map(snap.deviceSettings.map(s => [s.deviceId, s]))
            const allIds = new Set([...ourByDev.keys(), ...Object.keys(msg.settingsHlcs)])
            const toSend = []
            for (const devId of allIds) {
                const ours = ourByDev.get(devId)
                const peerHlc = msg.settingsHlcs[devId]
                const cmp = hlcCompare(ours?.hlc, peerHlc)
                if (ours && (!peerHlc || cmp > 0)) {
                    toSend.push(serializeDeviceSettingsForSync(ours))
                } else if (peerHlc && (!ours || cmp < 0)) {
                    needSettings.push(devId)
                }
            }
            if (toSend.length) replyPatch.deviceSettings = toSend
        }

        // Compare per-book hashes
        const matchedBookHashes = []
        if (msg.bookHashes && typeof msg.bookHashes === 'object') {
            const ourBookByHash = new Map(snap.books.filter(b => b.contentHash).map(b => [b.contentHash, b]))
            const posByBook = new Map()
            for (const p of snap.positions) {
                let list = posByBook.get(p.contentHash)
                if (!list) { list = []; posByBook.set(p.contentHash, list) }
                list.push(p)
            }
            const bmByBook = new Map()
            for (const bm of snap.bookmarks) {
                let list = bmByBook.get(bm.contentHash)
                if (!list) { list = []; bmByBook.set(bm.contentHash, list) }
                list.push(bm)
            }

            const allHashes = new Set([...Object.keys(snap.perBookHashes), ...Object.keys(msg.bookHashes)])
            const booksToSend = []
            const posToSend = []
            const bmToSend = []
            for (const ch of allHashes) {
                const ourH = snap.perBookHashes[ch]
                const peerH = msg.bookHashes[ch]
                if (ourH === peerH) {
                    if (ourH) matchedBookHashes.push(ch)
                    continue
                }
                if (peerH) needBooks.push(ch)
                if (ourH) {
                    const b = ourBookByHash.get(ch)
                    if (b) booksToSend.push(serializeBookMetaForSync(b))
                    for (const p of posByBook.get(ch) || []) posToSend.push(serializePositionForSync(p))
                    for (const bm of bmByBook.get(ch) || []) bmToSend.push(serializeBookmarkForSync(bm))
                }
            }
            if (booksToSend.length) replyPatch.books = booksToSend
            if (posToSend.length) replyPatch.positions = posToSend
            if (bmToSend.length) replyPatch.bookmarks = bmToSend
        }

        const sentBooks = Array.isArray(replyPatch.books) ? replyPatch.books : []

        await responder.reply(JSON.stringify({
            type: 'SYNC_RECONCILE_ACK',
            v: PROTOCOL_VERSION,
            ok: true,
            patch: replyPatch,
            needBooks,
            needSettings,
        }), null)

        if (sentBooks.length > 0) {
            await this._recordFullAckDeliveredToPeer(peerId, sentBooks)
        }
        if (matchedBookHashes.length > 0) {
            await this._recordPeerConvergedBooks(peerId, matchedBookHashes)
        }
        if (sentBooks.length > 0 || matchedBookHashes.length > 0) {
            this.purgeFullyAckedDeletions({ sourcePeerId: peerId }).catch(() => {})
        }
    }

    async _handleSyncPatch(peerId, msg, responder) {
        await this._applyIncomingPatch(peerId, msg, {
            onPersisted: () => responder.reply(JSON.stringify({ ok: true, v: PROTOCOL_VERSION }), null),
        })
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
            v: PROTOCOL_VERSION,
            contentHash: book.contentHash,
            mimeType: compressed.mimeType,
            coverHash: book.coverHash || compressed.hash,
            coverHlc: book.coverHlc || { wall: book.addedAt || Date.now(), counter: 0, node: this.endpointId || '' },
        }), compressed.bytes)
    }

    async _handleGetFont(msg, responder) {
        const blobHash = msg.blobHash
        if (!blobHash) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Missing blobHash' }), null)
            return
        }
        const payload = await getFontBlob(blobHash)
        if (!payload) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Font blob not found' }), null)
            return
        }
        const bytes = TEXT_ENCODER.encode(payload)
        await responder.reply(JSON.stringify({
            ok: true,
            v: PROTOCOL_VERSION,
            blobHash,
            blobSize: bytes.byteLength,
        }), bytes)
    }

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

    async setSharedStunServers(stunServers) {
        const value = String(stunServers || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const rec = {
            stunServers: value,
            gatewayUrl: typeof existing?.gatewayUrl === 'string' ? existing.gatewayUrl.trim() : this.sharedGatewayUrl,
            hlc: hlcTick(existing?.hlc, this.endpointId || 'local'),
        }
        await saveGroupConfig(rec)
        this.sharedStunServers = value
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._markUnsynced('groupConfig')
        this._pushPatchToOnlinePeers(
            { groupConfig: serializeGroupConfigForSync(rec) },
            'groupConfig',
        ).catch(() => {})
        return rec
    }

    async setSharedGatewayUrl(gatewayUrl) {
        const value = String(gatewayUrl || '').trim()
        const existing = await getGroupConfig().catch(() => null)
        const rec = {
            stunServers: typeof existing?.stunServers === 'string' ? existing.stunServers.trim() : this.sharedStunServers,
            gatewayUrl: value,
            hlc: hlcTick(existing?.hlc, this.endpointId || 'local'),
        }
        await saveGroupConfig(rec)
        const prevEffective = this.gatewayUrl
        this.sharedGatewayUrl = value
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._markUnsynced('groupConfig')
        this._pushPatchToOnlinePeers(
            { groupConfig: serializeGroupConfigForSync(rec) },
            'groupConfig',
        ).catch(() => {})
        if (this.gwSyncMode !== 'off' && this.gatewayUrl !== prevEffective) {
            await this.stop()
            await this._applyNetworkPolicy()
        }
        return rec
    }

    getIceServers() {
        // Local override takes precedence over the synced shared STUN setting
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
        if (!this.webrtcEnabled || typeof RTCPeerConnection === 'undefined' || !msg?.sdp) {
            await responder.reply(JSON.stringify({ ok: false, fallback: true, error: 'WebRTC unavailable' }), null)
            return
        }
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const book = await getBookByContentHash(msg.contentHash)
        const fileBlob = book ? await getBookFile(book.id) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }

        const peer = await getPeer(peerId)
        const buf = await fileBlob.arrayBuffer()
        const bytes = new Uint8Array(buf)
        const reqOffset = Number(msg.offset) || 0
        const offset = reqOffset > 0 && reqOffset <= bytes.byteLength ? reqOffset : 0
        const slice = offset > 0 ? bytes.subarray(offset) : bytes

        const pc = new RTCPeerConnection({
            iceServers: this.getIceServers(),
        })

        let finished = false
        let transferId = null
        const cleanup = () => {
            if (finished) return
            finished = true
            clearTimeout(idleTimer)
            if (transferId != null) {
                this.activeTransfers.delete(transferId)
                this.activeUploads = Math.max(0, this.activeUploads - 1)
                this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                this._emitTransfers(true)
                transferId = null
            }
            try { pc.close() } catch {}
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
                    // Wait briefly for buffered data to flush before closing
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
        if (!this.webrtcEnabled || typeof RTCPeerConnection === 'undefined') return null
        const pc = new RTCPeerConnection({
            iceServers: this.getIceServers(),
        })
        const dc = pc.createDataChannel('book', { ordered: true })
        dc.binaryType = 'arraybuffer'

        try {
            const offer = await pc.createOffer()
            await pc.setLocalDescription(offer)
            await this._waitForIceGathering(pc, 3000)
            const offerSdp = pc.localDescription?.sdp || offer.sdp

            const rawResp = await this.node.send_rpc(
                peer.deviceId,
                peer.relayUrl || null,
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

    async _handleGetBook(peerId, msg, responder) {
        if (!this.canUploadNow()) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Uploads disabled on this device' }), null)
            return
        }
        const book = await getBookByContentHash(msg.contentHash)
        const fileBlob = book ? await getBookFile(book.id) : null
        if (!book || !book.hasFile || !fileBlob) {
            await responder.reply(JSON.stringify({ ok: false, error: 'Not downloaded on remote device' }), null)
            return
        }
        const peer = await getPeer(peerId)
        const transferId = ++this._transferSeq
        this.activeUploads++
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'upload',
            transport: 'Iroh',
            title: book.title || book.fileName || 'Book',
            peerName: peer?.name || 'Peer',
            received: 0,
            total: book.fileSize || fileBlob.size || 0,
        })
        this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        this._emitTransfers(true)
        try {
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
                contentHash: book.contentHash,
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
            this.activeTransfers.delete(transferId)
            this.activeUploads = Math.max(0, this.activeUploads - 1)
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            this._emitTransfers(true)
        }
    }

    // -------------------------------------------------------------------------
    // Outgoing Sync (1-RTT Hello + Targeted Reconcile)
    // -------------------------------------------------------------------------

    _targetPeersForBroadcast(peers) {
        const online = peers.filter(p => this.onlinePeers.has(p.deviceId))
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
            const gatewaysToTry = gateways.filter(p => !onlyOffline || !this.onlinePeers.has(p.deviceId))
            if (gatewaysToTry.length > 0) {
                await Promise.allSettled(gatewaysToTry.map(p => this.syncWithPeer(p.deviceId)))
            }
            if (this._activeTransport === 'gateway' || gateways.some(p => this.onlinePeers.has(p.deviceId))) return
        }

        if (this._activeTransport === 'gateway') return

        const othersToTry = regularPeers.filter(p => !onlyOffline || !this.onlinePeers.has(p.deviceId))
        if (othersToTry.length > 0) {
            await Promise.allSettled(othersToTry.map(p => this.syncWithPeer(p.deviceId)))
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
            this.peerErrors.delete(peerId)
            const relayHint = peer.relayUrl || null
            const [localFileHashes, initialSnap] = await Promise.all([
                this._localFileHashes(),
                this._loadFullSyncSnapshot(),
            ])
            let snap = initialSnap
            const localFilesHash = await computeLocalFilesHash(localFileHashes)
            const sinceSeq = this.peerLastRemoteSeq.has(peerId)
                ? this.peerLastRemoteSeq.get(peerId)
                : null

            // 1. 1-RTT SYNC_HELLO
            const helloResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    relayUrl: this.relayUrl || '',
                    isGateway: false,
                    rootHash: snap.rootHash,
                    hashes: snap.hashes,
                    localFilesHash,
                    ...(sinceSeq !== null ? { sinceSeq } : {}),
                }),
                null,
            )
            const helloAck = JSON.parse(helloResp.headerJson)
            if (!helloAck.ok) {
                const rawErr = helloAck.error || 'SYNC_HELLO rejected'
                const friendly = rawErr.includes('Unknown message type: SYNC_HELLO')
                    ? `Needs update to sync v${PROTOCOL_VERSION}`
                    : rawErr
                this.peerErrors.set(peerId, friendly)
                throw new Error(friendly)
            }
            this.peerErrors.delete(peerId)

            if (typeof helloAck.seq === 'number') {
                this.peerLastRemoteSeq.set(peerId, helloAck.seq)
                this._savePeerCaches()
            }
            if (helloAck.deltaPatch && typeof helloAck.deltaPatch === 'object') {
                await this._applyIncomingPatch(peerId, helloAck.deltaPatch)
                snap = await this._loadFullSyncSnapshot()
            }
            if (typeof helloAck.localFilesHash === 'string') {
                await this._syncPeerLocalFiles(peerId, relayHint, helloAck.localFilesHash)
            }
            await this._withPatchLock(async () => {
                const now = Date.now()
                const freshPeer = await getDeviceRecord(peerId) || peer
                await saveDevice({
                    ...freshPeer,
                    ...(helloAck.relayUrl && helloAck.relayUrl !== freshPeer.relayUrl
                        ? {
                            relayUrl: helloAck.relayUrl,
                            relayUpdatedAt: Math.max(now, (freshPeer.relayUpdatedAt || 0) + 1),
                        }
                        : {}),
                    isGateway: Boolean(helloAck.isGateway || freshPeer.isGateway),
                    lastSeenAt: now,
                })
            })

            // Fast path: root hashes match -> DONE in 1 RTT!
            if (helloAck.rootHash && helloAck.rootHash === snap.rootHash) {
                await this._recordPeerConvergedBooks(peerId)
                await this.purgeFullyAckedDeletions({ sourcePeerId: peerId })
                this._markPeerAckedUpTo(peerId, seqAtStart)
                this._fetchMissingAssetsFromPeer(peerId).catch(() => {})
                return true
            }

            // 2. Targeted SYNC_RECONCILE for only the collections whose hash differs
            const ph = helloAck.hashes || {}
            if (ph.books && ph.books === snap.hashes.books) {
                await this._recordPeerConvergedBooks(peerId)
            }
            const reconcileReq = { type: 'SYNC_RECONCILE', v: PROTOCOL_VERSION }
            if (snap.hashes.devices !== ph.devices) {
                reconcileReq.devices = snap.devices.map(serializeDeviceForSync)
            }
            if (snap.hashes.themes !== ph.themes) {
                reconcileReq.themes = snap.themes.map(serializeThemeForSync)
            }
            if (snap.hashes.fonts !== ph.fonts) {
                reconcileReq.fonts = snap.fonts.map(serializeFontForSync)
            }
            if (snap.hashes.groupConfig !== ph.groupConfig) {
                reconcileReq.groupConfig = snap.groupConfig ? serializeGroupConfigForSync(snap.groupConfig) : null
            }
            if (snap.hashes.settings !== ph.settings) {
                const settingsHlcs = {}
                for (const s of snap.deviceSettings) settingsHlcs[s.deviceId] = s.hlc
                reconcileReq.settingsHlcs = settingsHlcs
            }
            if (snap.hashes.books !== ph.books) {
                reconcileReq.bookHashes = snap.perBookHashes
            }

            const recResp = await this.node.send_rpc(
                peerId,
                relayHint,
                JSON.stringify(reconcileReq),
                null,
            )
            const recAck = JSON.parse(recResp.headerJson)
            if (!recAck.ok) throw new Error(recAck.error || 'SYNC_RECONCILE failed')

            // 3. Apply incoming entities from peer (defer purge until after step 4 push)
            if (recAck.patch) {
                await this._applyIncomingPatch(peerId, recAck.patch, { deferPurge: true })
            }

            // 4. Send back ONLY the exact books/settings peer asked for
            const needBooks = Array.isArray(recAck.needBooks) ? recAck.needBooks : []
            const needSettings = Array.isArray(recAck.needSettings) ? recAck.needSettings : []
            if (needBooks.length > 0 || needSettings.length > 0) {
                const pushPatch = { type: 'SYNC_PATCH', v: PROTOCOL_VERSION }
                if (needBooks.length > 0) {
                    const booksToSend = []
                    const posToSend = []
                    const bmToSend = []
                    for (const ch of needBooks) {
                        const b = await getBookByContentHash(ch)
                        if (b) booksToSend.push(serializeBookMetaForSync(b))
                        const ps = await getPositionsForBook(ch)
                        for (const p of ps) posToSend.push(serializePositionForSync(p))
                        const bms = await getBookmarksForBook(ch, { includeDeleted: true })
                        for (const bm of bms) bmToSend.push(serializeBookmarkForSync(bm))
                    }
                    if (booksToSend.length) pushPatch.books = booksToSend
                    if (posToSend.length) pushPatch.positions = posToSend
                    if (bmToSend.length) pushPatch.bookmarks = bmToSend
                }
                if (needSettings.length > 0) {
                    const dsToSend = []
                    for (const devId of needSettings) {
                        const ds = await getDeviceSettingsRecord(devId)
                        if (ds) dsToSend.push(serializeDeviceSettingsForSync(ds))
                    }
                    if (dsToSend.length) pushPatch.deviceSettings = dsToSend
                }
                if (pushPatch.books || pushPatch.positions || pushPatch.bookmarks || pushPatch.deviceSettings) {
                    await this.node.send_rpc(peerId, relayHint, JSON.stringify(pushPatch), null)
                    if (pushPatch.books?.length) {
                        await this._recordFullAckDeliveredToPeer(peerId, pushPatch.books)
                    }
                }
            }

            await this.purgeFullyAckedDeletions({ sourcePeerId: peerId })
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
        }
    }

    // -------------------------------------------------------------------------
    // Universal Incoming Patch Merger (All 7 Entities)
    // -------------------------------------------------------------------------

    async _applyIncomingPatch(peerId, patch, { deferPurge = false, onPersisted = null } = {}) {
        if (!patch) {
            if (onPersisted) await onPersisted()
            return
        }
        const postActions = await this._withPatchLock(async () => {
            let libraryChanged = false
            let devicesChanged = false
            let themesOrFontsChanged = false
            let selfWasRemoved = false
            const coverHashesToFetch = []
            const fontBlobsToFetch = []
            const newProposals = []
            const ackedBookHashes = []
            const newlyAddedPeers = []
            const touchedPositionBooks = new Set()

            // 1. Devices
            for (const remoteDev of Array.isArray(patch.devices) ? patch.devices : []) {
                if (!remoteDev?.deviceId) continue
                const localDev = await getDeviceRecord(remoteDev.deviceId)
                const wasActive = isDeviceActive(localDev)
                const { record, changed } = mergeDeviceRecord(localDev, remoteDev)
                if (changed && record) {
                    await saveDevice(record)
                    devicesChanged = true
                    const nowActive = isDeviceActive(record)

                    if (record.deviceId === this.endpointId) {
                        this._selfDevice = record
                        this.settings = { ...this.settings, deviceName: record.name, deviceColor: record.color || '' }
                        await saveSyncSettings(this.settings)
                        if (wasActive && !nowActive) {
                            selfWasRemoved = true
                        }
                    } else if (!wasActive && nowActive) {
                        newlyAddedPeers.push({ deviceId: record.deviceId, isGateway: record.isGateway })
                    } else if (wasActive && !nowActive) {
                        this.onlinePeers.delete(record.deviceId)
                        this.peerAvailableFiles.delete(record.deviceId)
                        this.node?.disconnect_peer(record.deviceId)
                    }
                }
            }

            const activeDeviceIds = await this._getActiveDeviceIds()

            // 2. Book metadata
            for (const remoteBook of Array.isArray(patch.books) ? patch.books : []) {
                if (!remoteBook?.contentHash) continue
                const localBook = await getBookByContentHash(remoteBook.contentHash)
                const remoteDs = normalizeDeleteState(remoteBook.deleteState)
                // Never resurrect a book that every active device has already confirmed for purge
                if (
                    !localBook
                    && remoteDs
                    && canPurgeDeletedBook({ deleteState: remoteDs, hiddenLocally: true, hasFile: false }, activeDeviceIds)
                ) {
                    continue
                }
                let res = null
                if (localBook) {
                    // Atomic read-modify-write: re-merge against live `existing` so concurrent local edits are never clobbered
                    await updateBookProgress(localBook.id, existing => {
                        res = mergeRemoteBookMeta(existing, remoteBook, {
                            myDeviceId: this.endpointId,
                            now: Date.now(),
                        })
                        if (res.book && peerId && remoteDs && canPurgeDeletedBook({ ...res.book, deleteState: remoteDs }, activeDeviceIds)) {
                            const delivered = new Set(Array.isArray(res.book.fullAckDeliveredTo) ? res.book.fullAckDeliveredTo : [])
                            if (!delivered.has(peerId)) {
                                delivered.add(peerId)
                                res.book.fullAckDeliveredTo = [...delivered]
                                res.changed = true
                            }
                        }
                        if (!res.changed || !res.book) return null
                        return {
                            title: res.book.title,
                            author: res.book.author,
                            fileName: res.book.fileName,
                            fileSize: res.book.fileSize || existing.fileSize,
                            mimeType: res.book.mimeType || existing.mimeType,
                            metaHlc: res.book.metaHlc,
                            completed: res.book.completed,
                            completedHlc: res.book.completedHlc,
                            coverHash: res.book.coverHash,
                            coverHlc: res.book.coverHlc,
                            coverDataHash: res.book.coverDataHash ?? existing.coverDataHash ?? null,
                            deleteState: res.book.deleteState,
                            hiddenLocally: existing.hiddenLocally || res.book.hiddenLocally,
                            fullAckDeliveredTo: res.book.fullAckDeliveredTo ?? existing.fullAckDeliveredTo,
                        }
                    })
                    if (res?.changed && res?.book) libraryChanged = true
                } else {
                    res = mergeRemoteBookMeta(null, remoteBook, {
                        myDeviceId: this.endpointId,
                        now: Date.now(),
                    })
                    if (res.book && peerId && remoteDs && canPurgeDeletedBook({ ...res.book, deleteState: remoteDs }, activeDeviceIds)) {
                        const delivered = new Set(Array.isArray(res.book.fullAckDeliveredTo) ? res.book.fullAckDeliveredTo : [])
                        if (!delivered.has(peerId)) {
                            delivered.add(peerId)
                            res.book.fullAckDeliveredTo = [...delivered]
                            res.changed = true
                        }
                    }
                    if (res.changed && res.book) {
                        await saveBook(res.book)
                        // Reconcile any positions that arrived out-of-order before book metadata
                        touchedPositionBooks.add(res.book.contentHash)
                        libraryChanged = true
                    }
                }
                if (!res) continue
                if (res.ackAdded && res.book?.contentHash) {
                    ackedBookHashes.push(res.book.contentHash)
                }
                if (res.needsCover) {
                    coverHashesToFetch.push(remoteBook.contentHash)
                }
                if (res.incomingDeleteProposal) {
                    const p = res.incomingDeleteProposal
                    if (!this._pendingProposals.has(p.key)) {
                        const proposer = await getDeviceRecord(p.deviceId)
                        p.deviceName = proposer?.name || 'another device'
                        this._pendingProposals.set(p.key, p)
                        newProposals.push(p)
                    }
                }
            }

            // 3. Positions (ignore orphans for purged/non-existent books)
            for (const remotePos of Array.isArray(patch.positions) ? patch.positions : []) {
                if (!remotePos?.contentHash || !remotePos?.deviceId) continue
                const book = await getBookByContentHash(remotePos.contentHash)
                if (!book) continue
                const localPos = await getPosition(remotePos.contentHash, remotePos.deviceId)
                const { record, changed } = mergePositionRecord(localPos, remotePos)
                if (changed && record) {
                    await savePosition(record)
                    touchedPositionBooks.add(remotePos.contentHash)
                    libraryChanged = true
                }
            }

            // Reconcile active reading position for each book whose positions changed
            const maxPos = this.callbacks.getMaxPositionHistory
                ? this.callbacks.getMaxPositionHistory()
                : undefined
            for (const contentHash of touchedPositionBooks) {
                const book = await getBookByContentHash(contentHash)
                if (!book) continue
                const allPos = await getPositionsForBook(contentHash)
                const rec = reconcileBookActivePosition(book, allPos, {
                    myDeviceId: this.endpointId,
                    now: Date.now(),
                    maxPositionHistory: maxPos,
                })
                if (rec.changed && rec.bookPatch) {
                    await updateBookProgress(book.id, rec.bookPatch)
                    libraryChanged = true
                }
                if (rec.positionChanged && rec.appliedFrom) {
                    const dev = await getDeviceRecord(rec.appliedFrom.deviceId)
                    this.callbacks.onBookPositionSynced?.({
                        bookId: book.id,
                        contentHash: book.contentHash,
                        title: book.title,
                        appliedFrom: {
                            ...rec.appliedFrom,
                            deviceName: dev?.name || 'another device',
                        },
                        displacedPosition: rec.displacedPosition,
                    })
                }
            }

            // 4. Bookmarks (ignore orphans for purged/non-existent books)
            for (const remoteBm of Array.isArray(patch.bookmarks) ? patch.bookmarks : []) {
                if (!remoteBm?.contentHash || !remoteBm?.cfi) continue
                const book = await getBookByContentHash(remoteBm.contentHash)
                if (!book) continue
                const localBm = await getBookmark(remoteBm.contentHash, remoteBm.cfi)
                const { record, changed } = mergeBookmarkRecord(localBm, remoteBm)
                if (changed && record) {
                    await saveBookmark(record)
                    libraryChanged = true
                }
            }

            // 5. Shared Custom Themes
            for (const remoteTheme of Array.isArray(patch.themes) ? patch.themes : []) {
                if (!remoteTheme?.id) continue
                const localTheme = await getThemeRecord(remoteTheme.id)
                const { record, changed } = mergeThemeRecord(localTheme, remoteTheme)
                if (changed && record) {
                    await saveThemeRecord(record)
                    themesOrFontsChanged = true
                }
            }

            // 6. Shared Custom Fonts (metadata + lazy blob fetch)
            for (const remoteFont of Array.isArray(patch.fonts) ? patch.fonts : []) {
                if (!remoteFont?.id) continue
                const localFont = await getFontRecord(remoteFont.id)
                const { record, changed } = mergeFontRecord(localFont, remoteFont)
                if (changed && record) {
                    await saveFontRecord(record)
                    themesOrFontsChanged = true
                }
                const activeFont = record || localFont
                if (activeFont && !activeFont.deleted && activeFont.blobHash) {
                    if (!(await hasFontBlob(activeFont.blobHash))) {
                        fontBlobsToFetch.push(activeFont.blobHash)
                    }
                }
            }

            // 7. Per-Device Reader Settings (stored silently; never auto-applied!)
            for (const remoteDs of Array.isArray(patch.deviceSettings) ? patch.deviceSettings : []) {
                if (!remoteDs?.deviceId) continue
                const localDs = await getDeviceSettingsRecord(remoteDs.deviceId)
                const { record, changed } = mergeDeviceSettingsRecord(localDs, remoteDs)
                if (changed && record) {
                    await saveDeviceSettingsRecord(record)
                }
            }

            // 8. Group Sync Config (e.g. shared STUN servers)
            if (patch.groupConfig && typeof patch.groupConfig === 'object') {
                const localGc = await getGroupConfig()
                const { record, changed } = mergeGroupConfig(localGc, patch.groupConfig)
                if (changed && record) {
                    await saveGroupConfig(record)
                    this.sharedStunServers = record.stunServers || ''
                    const prevGw = this.sharedGatewayUrl
                    this.sharedGatewayUrl = record.gatewayUrl || ''
                    if (this.gwSyncMode !== 'off' && !(this.settings?.gatewayUrl || '').trim() && this.sharedGatewayUrl !== prevGw) {
                        this.stop().then(() => this._applyNetworkPolicy()).catch(() => {})
                    }
                    this.callbacks.onStatusChange?.(this.getStatusSnapshot())
                }
            }

            return {
                libraryChanged,
                devicesChanged,
                themesOrFontsChanged,
                selfWasRemoved,
                coverHashesToFetch,
                fontBlobsToFetch,
                newProposals,
                ackedBookHashes,
                newlyAddedPeers,
            }
        })

        if (onPersisted) await onPersisted()

        const {
            libraryChanged,
            devicesChanged,
            themesOrFontsChanged,
            selfWasRemoved,
            coverHashesToFetch,
            fontBlobsToFetch,
            newProposals,
            ackedBookHashes,
            newlyAddedPeers,
        } = postActions

        if (selfWasRemoved) {
            console.warn('This device was removed from the sync group by another peer; disconnecting peers.')
            const peers = await getAllPeers(this.endpointId)
            for (const p of peers) {
                this.onlinePeers.delete(p.deviceId)
                this.node?.disconnect_peer(p.deviceId)
            }
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            return
        }

        // Follow-up pushes & callbacks
        if (ackedBookHashes.length) {
            const books = []
            for (const ch of ackedBookHashes) {
                const b = await getBookByContentHash(ch)
                if (b) books.push(serializeBookMetaForSync(b))
            }
            if (books.length) {
                await this._pushPatchToOnlinePeers({ books }, null, { includePeerId: peerId }).catch(() => [])
            }
        }

        if (devicesChanged) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
            if (!deferPurge) await this.purgeFullyAckedDeletions({ sourcePeerId: peerId })
            if (newlyAddedPeers.length) {
                const allPeers = await getAllPeers(this.endpointId)
                const hasOnlineGw = allPeers.some(p => p.isGateway && this.onlinePeers.has(p.deviceId))
                for (const item of newlyAddedPeers) {
                    if (item.isGateway || !hasOnlineGw) {
                        this.syncWithPeer(item.deviceId).catch(() => {})
                    }
                }
            }
        }

        if (libraryChanged) {
            if (!deferPurge) await this.purgeFullyAckedDeletions({ sourcePeerId: peerId })
            this.callbacks.onLibraryChanged?.()
        }
        if (themesOrFontsChanged) {
            this.callbacks.onThemesOrFontsChanged?.()
        }
        if (newProposals.length > 0) {
            this.callbacks.onDeleteProposals?.(Array.from(this._pendingProposals.values()))
        }

        for (const contentHash of coverHashesToFetch) {
            this._fetchCoverFromPeer(peerId, contentHash).catch(() => {})
        }
        for (const blobHash of [...new Set(fontBlobsToFetch)]) {
            this._fetchFontFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _fetchMissingAssetsFromPeer(peerId) {
        if (!this.node || !peerId) return
        const [books, fonts] = await Promise.all([
            getAllBookRecords(),
            getAllFontRecords(),
        ])
        for (const b of books) {
            if (!b?.contentHash || b.hiddenLocally || !b.coverHash) continue
            const localCoverHash = b.coverDataUrl ? (b.coverDataHash ?? b.coverHash) : null
            if (!b.coverDataUrl || localCoverHash !== b.coverHash) {
                this._fetchCoverFromPeer(peerId, b.contentHash).catch(() => {})
            }
        }
        const missingFonts = new Set()
        for (const f of fonts) {
            if (f && !f.deleted && f.blobHash && !(await hasFontBlob(f.blobHash))) {
                missingFonts.add(f.blobHash)
            }
        }
        for (const blobHash of missingFonts) {
            this._fetchFontFromPeer(peerId, blobHash).catch(() => {})
        }
    }

    async _fetchCoverFromPeer(peerId, contentHash) {
        if (!this.node) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            peer?.relayUrl || null,
            JSON.stringify({ type: 'GET_COVER', v: PROTOCOL_VERSION, contentHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const dataUrl = await bytesToDataUrl(resp.body, header.mimeType)
        const book = await getBookByContentHash(contentHash)
        if (!book) return
        const fetchedHash = header.coverHash || book.coverHash || null
        const fetchedHlc = header.coverHlc || null
        await updateBookProgress(book.id, existing => {
            const hlcCmp = fetchedHlc ? hlcCompare(fetchedHlc, existing.coverHlc) : 0
            // Ignore stale cover response if the cover was explicitly cleared or replaced with a newer HLC
            if (fetchedHlc && hlcCmp < 0 && existing.coverHash !== fetchedHash) return null
            const patch = {
                coverDataUrl: dataUrl,
                coverDataHash: fetchedHash,
            }
            if (fetchedHlc && hlcCmp > 0) {
                patch.coverHash = fetchedHash
                patch.coverHlc = fetchedHlc
            } else if (!existing.coverHash && fetchedHash && (!fetchedHlc || hlcCmp >= 0)) {
                patch.coverHash = fetchedHash
            }
            return patch
        })
        this.callbacks.onLibraryChanged?.()
    }

    async _fetchFontFromPeer(peerId, blobHash) {
        if (!this.node || !blobHash) return
        if (await hasFontBlob(blobHash)) return
        const peer = await getPeer(peerId)
        const resp = await this.node.send_rpc(
            peerId,
            peer?.relayUrl || null,
            JSON.stringify({ type: 'GET_FONT', v: PROTOCOL_VERSION, blobHash }),
            null,
        )
        const header = JSON.parse(resp.headerJson)
        if (!header.ok || !resp.body || resp.body.length === 0) return

        const actualHash = await sha256Hex(resp.body)
        if (actualHash !== blobHash) {
            console.warn(`Font blob hash mismatch for ${blobHash} (got ${actualHash})`)
            return
        }
        const payload = TEXT_DECODER.decode(resp.body)
        await saveFontBlob(blobHash, payload)
        this.callbacks.onThemesOrFontsChanged?.()
    }

    // -------------------------------------------------------------------------
    // Incremental Live Pushes (`SYNC_PATCH`)
    // -------------------------------------------------------------------------

    _markUnsynced(entityKey) {
        const wasUnsynced = this._unsyncedSeq.size > 0 || this.positionPushTimers.size > 0
        this._unsyncedSeq.set(entityKey, ++this._localChangeSeq)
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
        if ((map.get(entityKey) || 0) < seq) map.set(entityKey, seq)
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
                return true
            }
        }
        return false
    }

    async _pushPatchToOnlinePeers(patchBody, entityKey = null, { includePeerId = null } = {}) {
        this._recordChangeLog(patchBody)
        if (!this.node) return []
        const seq = entityKey ? (this._unsyncedSeq.get(entityKey) || this._localChangeSeq) : null
        const peers = await getAllPeers(this.endpointId)
        const targets = [...this._targetPeersForBroadcast(peers)]
        if (includePeerId && !targets.some(p => p.deviceId === includePeerId)) {
            const extra = peers.find(p => p.deviceId === includePeerId)
            if (extra) targets.push(extra)
        }
        if (!targets.length) return []

        const payload = JSON.stringify({
            type: 'SYNC_PATCH',
            v: PROTOCOL_VERSION,
            ...patchBody,
        })
        const results = await Promise.allSettled(targets.map(peer =>
            this.node.send_rpc(peer.deviceId, peer.relayUrl || null, payload, null)
                .then(() => peer.deviceId),
        ))
        const deliveredPeerIds = []
        let anyAcked = false
        for (const r of results) {
            if (r.status === 'fulfilled') {
                deliveredPeerIds.push(r.value)
                if (entityKey) {
                    this._recordPeerAck(r.value, entityKey, seq)
                    anyAcked = true
                }
            }
        }
        if (anyAcked && this._checkAnyPeerHasAllUnsynced()) {
            this.callbacks.onStatusChange?.(this.getStatusSnapshot())
        }
        return deliveredPeerIds
    }

    async _broadcastDevices(subset = null) {
        const list = subset || await getAllDeviceRecords()
        await this._pushPatchToOnlinePeers({ devices: list.map(serializeDeviceForSync) })
    }

    notifyPositionChanged(contentHash, { immediate = false } = {}) {
        if (!contentHash) return
        const key = `pos:${contentHash}`
        this._markUnsynced(key)
        if (!this.node) return
        const existing = this.positionPushTimers.get(contentHash)
        if (existing) clearTimeout(existing)

        const doPush = async () => {
            const pos = await getPosition(contentHash, this.endpointId)
            if (!pos) return
            await this._pushPatchToOnlinePeers({ positions: [serializePositionForSync(pos)] }, key)
        }

        if (immediate) {
            this.positionPushTimers.delete(contentHash)
            doPush().catch(() => {})
        } else {
            const timer = setTimeout(() => {
                this.positionPushTimers.delete(contentHash)
                doPush().catch(() => {})
            }, PROGRESS_DEBOUNCE_MS)
            this.positionPushTimers.set(contentHash, timer)
        }
    }

    notifyBookMetaChanged(bookId) {
        if (!bookId) return
        const key = `book:${bookId}`
        this._markUnsynced(key)
        if (!this.node) return
        ;(async () => {
            const book = await getBook(bookId)
            if (!book?.contentHash) return
            await this._pushPatchToOnlinePeers({ books: [serializeBookMetaForSync(book)] }, key)
        })().catch(() => {})
    }

    notifyBookmarkChanged(contentHash, cfi) {
        if (!contentHash || !cfi) return
        const key = `bm:${contentHash}:${cfi}`
        this._markUnsynced(key)
        if (!this.node) return
        ;(async () => {
            const bm = await getBookmark(contentHash, cfi)
            if (!bm) return
            await this._pushPatchToOnlinePeers({ bookmarks: [serializeBookmarkForSync(bm)] }, key)
        })().catch(() => {})
    }

    flushPendingPushes() {
        for (const [contentHash, timer] of this.positionPushTimers.entries()) {
            clearTimeout(timer)
            this.positionPushTimers.delete(contentHash)
            this.notifyPositionChanged(contentHash, { immediate: true })
        }
        if (this.settingsPushTimer) {
            clearTimeout(this.settingsPushTimer)
            this.settingsPushTimer = null
            getRawReaderSettings().then(raw => {
                if (raw) return this._saveAndPushLocalSettings(raw)
            }).catch(() => {})
        }
    }

    async broadcastAvailableFiles() {
        if (!this.node) return
        const [localFileHashes, snap] = await Promise.all([
            this._localFileHashes(),
            this._loadFullSyncSnapshot(),
        ])
        const localFilesHash = await computeLocalFilesHash(localFileHashes)
        const peers = await getAllPeers(this.endpointId)
        for (const peer of this._targetPeersForBroadcast(peers)) {
            this.node.send_rpc(
                peer.deviceId,
                peer.relayUrl || null,
                JSON.stringify({
                    type: 'SYNC_HELLO',
                    v: PROTOCOL_VERSION,
                    relayUrl: this.relayUrl || '',
                    isGateway: false,
                    rootHash: snap.rootHash,
                    hashes: snap.hashes,
                    localFilesHash,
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
        if (!book?.id) return
        const ds = normalizeDeleteState(book.deleteState)
        const updates = { hiddenLocally: false, fullAckDeliveredTo: [] }
        if (ds && ds.proposedAt > ds.cancelledAt) {
            updates.deleteState = normalizeDeleteState({
                ...ds,
                cancelledAt: Math.max(Date.now(), ds.proposedAt + 1),
            })
        }
        await updateBookProgress(book.id, updates)
        this.notifyBookMetaChanged(book.id)
        this.broadcastAvailableFiles().catch(() => {})
    }

    async findPeersWithBook(contentHash) {
        const peers = await getAllPeers(this.endpointId)
        return peers.map(p => ({
            ...p,
            online: this.onlinePeers.has(p.deviceId),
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
                            peer.relayUrl || null,
                            JSON.stringify({ type: 'GET_BOOK', v: PROTOCOL_VERSION, contentHash, offset: reqOffset }),
                            makeProgress('Iroh'),
                        )
                    }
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
                    const book = await getBookByContentHash(contentHash)
                    if (!book) throw new Error('Book record disappeared')
                    await saveBookFile(book.id, file)
                    await updateBookProgress(book.id, {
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
    // Safe Delete Proposals (Set-Union Acks)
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
                const ds = normalizeDeleteState(book.deleteState) || {
                    proposedBy: p.deviceId,
                    proposedAt: p.proposedAt,
                    cancelledAt: 0,
                    ackedBy: [],
                    confirmedBy: [],
                }
                const ackedBy = this.endpointId && !ds.ackedBy.includes(this.endpointId)
                    ? [...ds.ackedBy, this.endpointId]
                    : ds.ackedBy
                await deleteBookFile(book.id)
                const updated = await updateBookProgress(book.id, {
                    hasFile: false,
                    coverDataUrl: null,
                    coverDataHash: null,
                    hiddenLocally: true,
                    fullAckDeliveredTo: [],
                    deleteState: normalizeDeleteState({ ...ds, ackedBy }),
                    dismissedDeleteProposals: dismissed,
                })
                if (updated) {
                    await this._pushPatchToOnlinePeers({ books: [serializeBookMetaForSync(updated)] })
                }
            } else {
                await updateBookProgress(book.id, { dismissedDeleteProposals: dismissed })
            }
        }
        await this.purgeFullyAckedDeletions()
        this.callbacks.onLibraryChanged?.()
        this.broadcastAvailableFiles().catch(() => {})
    }

    async _getActiveDeviceIds() {
        const devices = await getAllDeviceRecords()
        const activeDeviceIds = devices.filter(isDeviceActive).map(d => d.deviceId)
        if (this.endpointId && !activeDeviceIds.includes(this.endpointId)) {
            activeDeviceIds.push(this.endpointId)
        }
        return activeDeviceIds
    }

    _isWireBookPurgeReady(wireBook, activeDeviceIds) {
        const ds = normalizeDeleteState(wireBook?.deleteState)
        if (!ds) return false
        return canPurgeDeletedBook({ deleteState: ds, hiddenLocally: true, hasFile: false }, activeDeviceIds)
    }

    async _recordFullAckDeliveredToPeer(peerId, sentWireBooks) {
        if (!peerId || !sentWireBooks?.length) return
        const activeDeviceIds = await this._getActiveDeviceIds()
        for (const wb of sentWireBooks) {
            if (!wb?.contentHash || !this._isWireBookPurgeReady(wb, activeDeviceIds)) continue
            const sentKey = deleteProposalKey(normalizeDeleteState(wb.deleteState))
            const book = await getBookByContentHash(wb.contentHash)
            if (!book || !canPurgeDeletedBook(book, activeDeviceIds)) continue
            if (deleteProposalKey(normalizeDeleteState(book.deleteState)) !== sentKey) continue
            await updateBookProgress(book.id, existing => {
                if (!canPurgeDeletedBook(existing, activeDeviceIds)) return null
                if (deleteProposalKey(normalizeDeleteState(existing.deleteState)) !== sentKey) return null
                const delivered = new Set(Array.isArray(existing.fullAckDeliveredTo) ? existing.fullAckDeliveredTo : [])
                if (delivered.has(peerId)) return null
                delivered.add(peerId)
                return { fullAckDeliveredTo: [...delivered] }
            })
        }
    }

    async _recordPeerConvergedBooks(peerId, contentHashes = null) {
        if (!peerId) return
        const activeDeviceIds = await this._getActiveDeviceIds()
        const books = contentHashes
            ? (await Promise.all(contentHashes.map(ch => getBookByContentHash(ch)))).filter(Boolean)
            : await getAllBookRecords()
        for (const book of books) {
            if (!book || !canPurgeDeletedBook(book, activeDeviceIds)) continue
            const expectedKey = deleteProposalKey(normalizeDeleteState(book.deleteState))
            await updateBookProgress(book.id, existing => {
                if (!canPurgeDeletedBook(existing, activeDeviceIds)) return null
                if (deleteProposalKey(normalizeDeleteState(existing.deleteState)) !== expectedKey) return null
                const delivered = new Set(Array.isArray(existing.fullAckDeliveredTo) ? existing.fullAckDeliveredTo : [])
                if (delivered.has(peerId)) return null
                delivered.add(peerId)
                return { fullAckDeliveredTo: [...delivered] }
            })
        }
    }

    async purgeFullyAckedDeletions({ sourcePeerId = null } = {}) {
        const devices = await getAllDeviceRecords()
        const activeDevices = devices.filter(isDeviceActive)
        const activeDeviceIds = activeDevices.map(d => d.deviceId)
        if (this.endpointId && !activeDeviceIds.includes(this.endpointId)) {
            activeDeviceIds.push(this.endpointId)
        }
        const otherActivePeers = activeDeviceIds.filter(id => id !== this.endpointId)
        const activeGateways = activeDevices
            .filter(d => d.isGateway && d.deviceId !== this.endpointId)
            .map(d => d.deviceId)
        const connectedGwId = this._activeTransport === 'gateway'
            ? (this.node?.gateway_endpoint_id?.() || '')
            : ''
        const requiredDeliveryPeers = connectedGwId && activeGateways.includes(connectedGwId)
            ? [connectedGwId]
            : (activeGateways.length > 0 ? activeGateways : otherActivePeers)

        const books = await getAllBookRecords()
        const booksToPush = []
        const updatedBooks = new Map()

        // Phase 1 -> Phase 2: once every active device has acked deletion, add self to confirmedBy
        for (const book of books) {
            if (!areAllDevicesDeleteAcked(book, activeDeviceIds)) continue
            const ds = normalizeDeleteState(book.deleteState)
            if (!ds) continue
            let current = book
            if (this.endpointId && !ds.confirmedBy.includes(this.endpointId)) {
                const nextDs = normalizeDeleteState({
                    ...ds,
                    confirmedBy: [...ds.confirmedBy, this.endpointId],
                })
                const saved = await updateBookProgress(book.id, { deleteState: nextDs })
                if (saved) {
                    current = saved
                    updatedBooks.set(book.id, saved)
                    booksToPush.push(saved)
                }
            } else if (canPurgeDeletedBook(current, activeDeviceIds) && requiredDeliveryPeers.length > 0) {
                const delivered = new Set(Array.isArray(current.fullAckDeliveredTo) ? current.fullAckDeliveredTo : [])
                if (requiredDeliveryPeers.some(id => !delivered.has(id))) {
                    booksToPush.push(current)
                }
            }
        }

        if (booksToPush.length > 0 && this.node) {
            const serialized = booksToPush.map(serializeBookMetaForSync)
            const deliveredPeers = await this._pushPatchToOnlinePeers(
                { books: serialized },
                null,
                { includePeerId: sourcePeerId },
            ).catch(() => [])
            if (deliveredPeers.length > 0) {
                for (const pid of deliveredPeers) {
                    await this._recordFullAckDeliveredToPeer(pid, serialized)
                }
                for (const book of booksToPush) {
                    const fresh = await getBook(book.id)
                    if (fresh) updatedBooks.set(book.id, fresh)
                }
            }
        }

        // Phase 2 -> Purge: only delete tombstone once confirmed by all active devices
        // AND delivered to required peer(s) so offline peers cannot resurrect it.
        let purged = false
        for (const orig of books) {
            const book = updatedBooks.get(orig.id) || orig
            if (!canPurgeDeletedBook(book, activeDeviceIds)) continue
            const delivered = new Set(Array.isArray(book.fullAckDeliveredTo) ? book.fullAckDeliveredTo : [])
            if (requiredDeliveryPeers.every(id => delivered.has(id))) {
                await deleteBook(book.id)
                purged = true
            }
        }
        if (purged) this.callbacks.onLibraryChanged?.()
    }

    async proposeDeleteOnAllDevices(book) {
        const now = Date.now()
        const proposer = this.endpointId || 'local'
        const prevCancelled = book.deleteState?.cancelledAt || 0
        const prevProposed = book.deleteState?.proposedAt || 0
        const proposedAt = Math.max(now, prevCancelled + 1, prevProposed + 1)
        const ds = normalizeDeleteState({
            proposedBy: proposer,
            proposedAt,
            cancelledAt: prevCancelled,
            ackedBy: [proposer],
            confirmedBy: [],
        })
        const key = deleteProposalKey(ds)
        await deleteBookFile(book.id)
        await updateBookProgress(book.id, {
            hasFile: false,
            coverDataUrl: null,
            coverDataHash: null,
            hiddenLocally: true,
            fullAckDeliveredTo: [],
            deleteState: ds,
            dismissedDeleteProposals: { ...(book.dismissedDeleteProposals || {}), [key]: now },
        })
        this.notifyBookMetaChanged(book.id)
        await this.purgeFullyAckedDeletions()
        this.broadcastAvailableFiles().catch(() => {})
    }

    async removeBookLocally(book) {
        const peers = await getAllPeers(this.endpointId)
        const hasPeers = this.isEnabled && peers.length > 0

        if (!hasPeers) {
            await deleteBook(book.id)
            return 'deleted'
        }

        if (book.hasFile) {
            const anyPeerHasFile = peers.some(p =>
                this.peerAvailableFiles.get(p.deviceId)?.has(book.contentHash))
            await deleteBookFile(book.id)
            if (anyPeerHasFile) {
                await updateBookProgress(book.id, { hasFile: false })
                this.broadcastAvailableFiles().catch(() => {})
                return 'offloaded'
            }
            await updateBookProgress(book.id, { hasFile: false, hiddenLocally: true })
            this.broadcastAvailableFiles().catch(() => {})
            return 'removed-local'
        } else {
            await updateBookProgress(book.id, { hiddenLocally: true })
            return 'hidden-local'
        }
    }
}
