import { makeBook } from '../foliate-js/view.js'
import { Overlayer } from '../foliate-js/overlayer.js'
import { createTOCView } from '../foliate-js/ui/tree.js'
import {
    DEFAULT_SETTINGS,
    getAllBooks,
    getAllBookRecords,
    getBook,
    updateLocalBook,
    deleteBookCompletely,
    getBookFile,
    saveBookFile,
    getPositionsForBook,
    getBookmarksForBook,
    getBookmark,
    getAllDeviceRecords,
    getDeviceRecord,
    getSettings,
    saveSettings,
    getAllPeers,
    getAllCoverBlobHashes,
    getCoverBlob,
    saveCoverBlob,
    getFontBlob,
} from './db.js'
import {
    buildLocalNavigationUpdate,
    isBookGloballyDeleted,
    normalizeDeleteState,
    hlcTick,
    pushPositionHistory,
    FONT_BUNDLE_MIME,
    detectFontMime,
    packFontBundle,
    unpackFontBundle,
} from './sync-model.js'
import {
    SyncManager,
    compressCoverForSync,
    parsePairingCode,
    formatBytes,
    formatRelativeTime,
} from './sync.js'
import {
    renderQrSvg,
    startQrScanner,
} from './qr.js'

const $ = sel => document.querySelector(sel)
const percentFormat = new Intl.NumberFormat('en', { style: 'percent' })
const syncPercentFormatters = [0, 1, 2].map(digits => new Intl.NumberFormat(undefined, {
    style: 'percent',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
}))
function formatSyncPercent(fraction, locationLabel = '') {
    const match = typeof locationLabel === 'string' && locationLabel.match(/\/\s*(\d+)/)
    const total = match ? parseInt(match[1], 10) : 0
    const digits = total > 0 ? (total <= 100 ? 0 : total <= 1000 ? 1 : 2) : 1
    return syncPercentFormatters[digits].format(fraction || 0)
}

function buildRelativeDeltaLabels(entries, baseFraction, locationLabel = '') {
    const match = typeof locationLabel === 'string' && locationLabel.match(/\/\s*(\d+)/)
    const total = match ? parseInt(match[1], 10) : 0
    const EPS = 1e-7
    const result = new Map()

    if (total <= 0) {
        for (const e of entries) {
            const diff = (e.fraction || 0) - (baseFraction || 0)
            if (Math.abs(diff) < EPS) result.set(e.key, 'Same spot')
            else result.set(e.key, diff > 0 ? 'Ahead' : 'Behind')
        }
        return result
    }

    const items = [
        { key: '__cur__', fraction: baseFraction || 0, raw: 0, digits: 0, isCur: true },
        ...entries.map(e => ({
            key: e.key,
            fraction: e.fraction || 0,
            raw: ((e.fraction || 0) - (baseFraction || 0)) * total,
            digits: 0,
            isCur: false,
        })),
    ]

    const formatKey = (raw, digits) => {
        const s = raw.toFixed(digits)
        return Number(s) === 0 ? '0' : s
    }

    for (let d = 0; d < 4; d++) {
        const groups = new Map()
        for (const it of items) {
            const k = formatKey(it.raw, it.isCur ? d : it.digits)
            if (!groups.has(k)) groups.set(k, [])
            groups.get(k).push(it)
        }
        let bumped = false
        for (const group of groups.values()) {
            if (group.length < 2) continue
            const base = group[0].fraction
            const hasDistinct = group.some(it => Math.abs(it.fraction - base) >= EPS)
            if (hasDistinct) {
                for (const it of group) {
                    if (!it.isCur && it.digits <= d) {
                        it.digits = d + 1
                        bumped = true
                    }
                }
            }
        }
        if (!bumped) break
    }

    for (const it of items) {
        if (it.isCur) continue
        if (Math.abs(it.fraction - (baseFraction || 0)) < EPS) {
            result.set(it.key, 'Same spot')
        } else {
            const val = Math.abs(it.raw).toFixed(it.digits)
            result.set(it.key, it.raw > 0 ? `+${val} ahead` : `−${val} behind`)
        }
    }
    return result
}
const IMPORT_VERSION = 3

const DEVICE_POSITION_COLORS = [
    '#3b82f6', // Blue
    '#10b981', // Emerald
    '#f59e0b', // Amber
    '#8b5cf6', // Violet
    '#ec4899', // Pink
    '#06b6d4', // Cyan
    '#ef4444', // Red
    '#84cc16', // Lime
]

function hashDeviceId(deviceId) {
    let h = 2166136261
    const str = String(deviceId || '')
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i)
        h = Math.imul(h, 16777619)
    }
    return h >>> 0
}

function defaultColorForDevice(deviceId) {
    return DEVICE_POSITION_COLORS[hashDeviceId(deviceId) % DEVICE_POSITION_COLORS.length]
}

function getDeviceColorMap(deviceIds, deviceMap = null) {
    const map = new Map()
    const ids = [...new Set(deviceIds || [])].sort()
    const used = new Set()
    for (const id of ids) {
        const explicit = deviceMap?.get(id)?.color
        if (explicit) {
            map.set(id, explicit)
            const paletteIdx = DEVICE_POSITION_COLORS.findIndex(c => c.toLowerCase() === explicit.toLowerCase())
            if (paletteIdx !== -1) used.add(paletteIdx)
        }
    }
    for (const id of ids) {
        if (map.has(id)) continue
        let idx = hashDeviceId(id) % DEVICE_POSITION_COLORS.length
        for (let step = 0; step < DEVICE_POSITION_COLORS.length; step++) {
            const candidate = (idx + step) % DEVICE_POSITION_COLORS.length
            if (!used.has(candidate)) {
                idx = candidate
                break
            }
        }
        used.add(idx)
        map.set(id, DEVICE_POSITION_COLORS[idx])
    }
    return map
}

function extractFirstVisibleLineRange(pageRange, visibleBounds = null) {
    if (!pageRange) return null
    const doc = pageRange.commonAncestorContainer?.ownerDocument || pageRange.commonAncestorContainer
    if (!doc?.createRange || !doc?.createTreeWalker) return null

    const root = pageRange.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? pageRange.commonAncestorContainer.parentNode
        : pageRange.commonAncestorContainer
    if (!root) return null

    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const segments = []
    let node
    while ((node = walker.nextNode())) {
        if (!pageRange.intersectsNode(node)) {
            if (segments.length > 0) break
            continue
        }
        const text = node.nodeValue || ''
        if (!text) continue
        const start = node === pageRange.startContainer ? pageRange.startOffset : 0
        const end = node === pageRange.endContainer ? pageRange.endOffset : text.length
        if (start >= end) continue
        segments.push({ node, start, end, text })
    }
    if (!segments.length) return null

    const probe = doc.createRange()
    const getCharRect = (n, offset) => {
        probe.setStart(n, offset)
        probe.setEnd(n, Math.min(offset + 1, n.nodeValue.length))
        const rects = probe.getClientRects()
        for (const r of rects) {
            if (r.width > 0 || r.height > 0) return r
        }
        return null
    }
    const isInVisiblePage = rect => {
        if (!rect) return false
        if (!visibleBounds) return true
        if (visibleBounds.axis === 'x') {
            const cx = (rect.left + rect.right) / 2
            return cx >= visibleBounds.min - 1 && cx <= visibleBounds.max + 1
        }
        const cy = (rect.top + rect.bottom) / 2
        return cy >= visibleBounds.min - 1 && cy <= visibleBounds.max + 1
    }

    let firstSegIdx = -1
    let firstOffset = -1
    let firstRect = null
    for (let i = 0; i < segments.length; i++) {
        const { node: segNode, start, end, text } = segments[i]
        for (let pos = start; pos < end; pos++) {
            if (/\s/.test(text[pos])) continue
            const r = getCharRect(segNode, pos)
            if (r && isInVisiblePage(r)) {
                firstSegIdx = i
                firstOffset = pos
                firstRect = r
                break
            }
        }
        if (firstSegIdx !== -1) break
    }
    if (firstSegIdx === -1 || !firstRect) return null

    const firstSeg = segments[firstSegIdx]

    const win = doc.defaultView
    const writingMode = win?.getComputedStyle?.(firstSeg.node.parentElement || doc.body)?.writingMode || ''
    const isVertical = writingMode.startsWith('vertical')

    const isSameLine = rect => {
        if (!rect) return true
        if (!isInVisiblePage(rect)) return false
        if (isVertical) {
            const mid = (rect.left + rect.right) / 2
            const tol = Math.max(2, firstRect.width * 0.35)
            return mid >= firstRect.left - tol && mid <= firstRect.right + tol
        }
        const mid = (rect.top + rect.bottom) / 2
        const tol = Math.max(2, firstRect.height * 0.35)
        return mid >= firstRect.top - tol && mid <= firstRect.bottom + tol
    }

    let endNode = firstSeg.node
    let endOffset = firstOffset + 1

    for (let i = firstSegIdx; i < segments.length; i++) {
        const seg = segments[i]
        const segStart = i === firstSegIdx ? firstOffset : seg.start
        const segEnd = seg.end
        if (segStart >= segEnd) continue

        if (i > firstSegIdx) {
            let checkPos = segStart
            while (checkPos < segEnd && /\s/.test(seg.text[checkPos])) checkPos++
            if (checkPos < segEnd) {
                const r = getCharRect(seg.node, checkPos)
                if (r && !isSameLine(r)) break
            }
        }

        let lastNonWs = segEnd - 1
        while (lastNonWs >= segStart && /\s/.test(seg.text[lastNonWs])) lastNonWs--
        if (lastNonWs < segStart) continue

        const lastRect = getCharRect(seg.node, lastNonWs)
        if (!lastRect || isSameLine(lastRect)) {
            endNode = seg.node
            endOffset = lastNonWs + 1
            continue
        }

        let lo = segStart
        let hi = lastNonWs
        let best = i === firstSegIdx ? firstOffset : -1
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            const r = getCharRect(seg.node, mid)
            if (!r || isSameLine(r)) {
                best = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        if (best >= segStart) {
            while (best > segStart && /\s/.test(seg.text[best])) best--
            endNode = seg.node
            endOffset = best + 1
        }
        break
    }

    const lineRange = doc.createRange()
    lineRange.setStart(firstSeg.node, firstOffset)
    lineRange.setEnd(endNode, endOffset)
    return lineRange
}

const THEMES = {
    light: { bg: '#ffffff', fg: '#1a1a1a', pageMuted: '#666666', menuBg: '#f5f5f5', menuMuted: '#666666', menuActive: '#e6e6e6', accent: '#2e7d32', accentMenu: '#2e7d32', ok: '#dcfce7', okText: '#166534', error: '#fee2e2', errorText: '#991b1b', syncConnected: '#22c55e', syncOnline: '#b0b0b0', syncOffline: '#ef4444', link: '#1a73e8', scheme: 'light' },
    sepia: { bg: '#f4ecd8', fg: '#3b2f2f', pageMuted: '#6e5c4f', menuBg: '#f8f2e2', menuMuted: '#6e5c4f', menuActive: '#eae1cc', accent: '#2e7d32', accentMenu: '#2e7d32', ok: '#dfe9cf', okText: '#1b5e20', error: '#f5d5cf', errorText: '#991b1b', syncConnected: '#2e9e4f', syncOnline: '#b5a695', syncOffline: '#e04f4f', link: '#8b4513', scheme: 'light' },
    dark: { bg: '#1e1e1e', fg: '#e4e4e4', pageMuted: '#a0a0a0', menuBg: '#2c2c2c', menuMuted: '#a0a0a0', menuActive: '#404040', accent: '#4caf50', accentMenu: '#4caf50', ok: '#1b3a24', okText: '#86efac', error: '#451a1a', errorText: '#fca5a5', syncConnected: '#4ade80', syncOnline: '#6e6e6e', syncOffline: '#f87171', link: '#8ab4f8', scheme: 'dark' },
    'warm-dark': { bg: '#1d1a16', fg: '#dcd2c0', pageMuted: '#a69984', menuBg: '#2c2721', menuMuted: '#a69984', menuActive: '#3e3830', accent: '#66bb6a', accentMenu: '#66bb6a', ok: '#223824', okText: '#a5d6a7', error: '#421f1c', errorText: '#ef9a9a', syncConnected: '#66bb6a', syncOnline: '#756a5a', syncOffline: '#e57373', link: '#d4a373', scheme: 'dark' },
    amoled: { bg: '#000000', fg: '#e0e0e0', pageMuted: '#8a8a8a', menuBg: '#181818', menuMuted: '#8a8a8a', menuActive: '#303030', accent: '#4caf50', accentMenu: '#4caf50', ok: '#132f1c', okText: '#86efac', error: '#3b1414', errorText: '#fca5a5', syncConnected: '#4ade80', syncOnline: '#5e5e5e', syncOffline: '#f87171', link: '#8ab4f8', scheme: 'dark' },
}

const BUILTIN_THEMES = [
    { id: 'system', label: 'System', cls: 'theme-system' },
    { id: 'light', label: 'Light', cls: 'theme-light' },
    { id: 'sepia', label: 'Sepia', cls: 'theme-sepia' },
    { id: 'dark', label: 'Dark', cls: 'theme-dark' },
    { id: 'warm-dark', label: 'Warm Dark', cls: 'theme-warm-dark' },
    { id: 'amoled', label: 'AMOLED', cls: 'theme-amoled' },
]

const THEME_LABELS = {
    light: 'Light',
    sepia: 'Sepia',
    dark: 'Dark',
    'warm-dark': 'Warm Dark',
    amoled: 'AMOLED',
}

const FONT_FAMILIES = {
    serif: 'Georgia, "Noto Serif", "Times New Roman", serif',
    sans: 'system-ui, -apple-system, Roboto, "Noto Sans", sans-serif',
    mono: '"JetBrains Mono", "Roboto Mono", ui-monospace, monospace',
}

async function extractCoverBlob(book) {
    try {
        const cover = await book.getCover?.()
        if (cover && cover.size > 0 && cover.type?.startsWith('image/')) return cover
    } catch { /* fallback below */ }

    const manifest = book.resources?.manifest
    const loadManifestImage = async item => {
        if (!item?.href || !book.loadBlob) return null
        try {
            const raw = await book.loadBlob(item.href)
            if (raw && raw.size > 0) {
                return new Blob([raw], { type: item.mediaType || 'image/jpeg' })
            }
        } catch { /* ignore */ }
        return null
    }

    // Fallback 1: manifest image item with "cover" in id or href
    if (Array.isArray(manifest)) {
        const coverItem = manifest.find(item =>
            item.mediaType?.startsWith('image/')
            && (/cover/i.test(item.id || '') || /cover/i.test(item.href || ''))
        )
        const blob = await loadManifestImage(coverItem)
        if (blob) return blob
    }

    // Fallback 2: first image on the first page/section
    try {
        const firstSection = book.sections?.[0]
        const doc = await firstSection?.createDocument?.()
        if (doc) {
            const imgEl = doc.querySelector('img[src], image[href], image[*|href]')
            const rawSrc = imgEl?.getAttribute('src')
                || imgEl?.getAttribute('href')
                || imgEl?.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href')
            if (rawSrc && Array.isArray(manifest)) {
                const fileName = rawSrc.split('/').pop().split('?')[0].split('#')[0]
                const matched = manifest.find(item =>
                    item.mediaType?.startsWith('image/')
                    && (item.href === rawSrc || item.href?.endsWith('/' + fileName) || item.href === fileName)
                )
                const blob = await loadManifestImage(matched)
                if (blob) return blob
            }
        }
    } catch { /* ignore */ }

    // Fallback 3: first image in the manifest
    if (Array.isArray(manifest)) {
        const firstImg = manifest.find(item => item.mediaType?.startsWith('image/'))
        const blob = await loadManifestImage(firstImg)
        if (blob) return blob
    }

    return null
}

function formatLanguageMap(x) {
    if (!x) return ''
    if (typeof x === 'string') return x
    const keys = Object.keys(x)
    return x[keys[0]] || ''
}

function formatContributor(contributor) {
    if (!contributor) return ''
    const one = c => (typeof c === 'string' ? c : formatLanguageMap(c?.name))
    return Array.isArray(contributor) ? contributor.map(one).filter(Boolean).join(', ') : one(contributor)
}

const darkModeQuery = window.matchMedia('(prefers-color-scheme: dark)')

function resolveTheme(theme) {
    if (theme === 'system') return darkModeQuery.matches ? 'warm-dark' : 'sepia'
    return THEMES[theme] ? theme : 'sepia'
}

function isDarkHex(hex) {
    const c = (hex || '').replace('#', '')
    if (c.length !== 6) return false
    const r = parseInt(c.slice(0, 2), 16)
    const g = parseInt(c.slice(2, 4), 16)
    const b = parseInt(c.slice(4, 6), 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128
}

function getCustomTheme(settings) {
    if (settings.theme === 'custom-draft') return settings.customDraft || null
    if (settings.theme?.startsWith('custom:')) {
        const id = settings.theme.slice(7)
        return (settings.customThemes || []).find(t => t.id === id) || null
    }
    return null
}

function getThemeColors(settings) {
    const custom = getCustomTheme(settings)
    if (custom) {
        const bg = custom.bg || '#f4ecd8'
        const fg = custom.fg || '#3b2f2f'
        const menuBg = custom.menuBg || bg
        const menuFg = custom.menuFg || fg
        const accent = custom.accent || '#2e7d32'
        const accentMenu = custom.accentMenu || accent
        const dark = isDarkHex(bg)
        const pageMuted = custom.pageMuted || (dark ? '#a0a0a0' : '#666666')
        const menuDark = isDarkHex(menuBg)
        const menuMuted = custom.menuMuted || (menuDark ? '#a0a0a0' : '#666666')
        const menuActive = custom.menuActive || (menuDark ? '#404040' : '#e6e6e6')
        const ok = custom.ok || (dark ? '#1b3a24' : '#dcfce7')
        const okText = custom.okText || (dark ? '#86efac' : '#166534')
        const error = custom.error || (dark ? '#451a1a' : '#fee2e2')
        const errorText = custom.errorText || (dark ? '#fca5a5' : '#991b1b')
        const syncConnected = custom.syncConnected || okText
        const syncOnline = custom.syncOnline || menuMuted
        const syncOffline = custom.syncOffline || errorText
        return { bg, fg, pageMuted, menuBg, menuFg, menuMuted, menuActive, accent, accentMenu, ok, okText, error, errorText, syncConnected, syncOnline, syncOffline, link: accent, scheme: dark ? 'dark' : 'light' }
    }
    const base = THEMES[resolveTheme(settings.theme)] || THEMES.sepia
    return { ...base, menuFg: base.fg }
}

const FALLBACK_SYSTEM_FONTS = [
    'Georgia',
    'Palatino',
    'Bookerly',
    'Charter',
    'Baskerville',
    'Garamond',
    'Times New Roman',
    'Noto Serif',
    'Liberation Serif',
    'Roboto',
    'Inter',
    'Noto Sans',
    'Helvetica',
    'Arial',
    'Verdana',
    'JetBrains Mono',
    'Courier New',
]

function getFontSpec(settings, activeFont = null) {
    let fontFace = ''
    let swFontFace = ''
    let font = FONT_FAMILIES[settings.fontFamily] || FONT_FAMILIES.serif
    if (settings.fontFamily === 'custom') {
        if (activeFont?.kind === 'css' && activeFont.readerFontFace && settings.customFontName?.trim()) {
            const safeName = settings.customFontName.trim().replace(/["\\]/g, '')
            fontFace = activeFont.readerFontFace
            swFontFace = activeFont.swFontFace || activeFont.readerFontFace
            font = `"${safeName}", serif`
        } else if (activeFont?.kind === 'file' && activeFont.readerFontFace) {
            fontFace = activeFont.readerFontFace
            swFontFace = activeFont.swFontFace || activeFont.readerFontFace
            font = '"ReaderCustomFont", serif'
        } else if (settings.customFontName?.trim()) {
            const safeName = settings.customFontName.trim().replace(/["\\]/g, '')
            font = `"${safeName}", serif`
        }
    }
    return { fontFace, swFontFace, font }
}

function getReaderCSS(settings, activeFont = null) {
    const t = getThemeColors(settings)
    const { fontFace, font } = getFontSpec(settings, activeFont)
    const darkImgCSS = t.scheme === 'dark'
        ? (settings.darkImages === 'invert-dim'
            ? 'img, svg, canvas { filter: invert(1) hue-rotate(180deg) brightness(0.75) !important; } svg img, svg svg { filter: none !important; }'
            : settings.darkImages === 'invert'
                ? 'img, svg, canvas { filter: invert(1) hue-rotate(180deg) !important; } svg img, svg svg { filter: none !important; }'
                : settings.darkImages === 'dim'
                    ? 'img, svg, canvas { filter: brightness(0.75) !important; } svg img, svg svg { filter: none !important; }'
                    : '')
        : ''
    return `
        @namespace epub "http://www.idpf.org/2007/ops";
        ${fontFace}
        html {
            color-scheme: ${t.scheme};
            background: ${t.bg} !important;
            color: ${t.fg} !important;
            font-size: ${settings.fontSize}px !important;
            font-family: ${font} !important;
            font-weight: ${settings.fontWeight || 400} !important;
        }
        body {
            background: transparent !important;
            color: ${t.fg} !important;
            font-family: ${font} !important;
            font-weight: ${settings.fontWeight || 400} !important;
            line-height: ${settings.lineHeight} !important;
        }
        a:link { color: ${t.link} !important; }
        p, li, blockquote, dd {
            line-height: ${settings.lineHeight} !important;
            letter-spacing: ${settings.letterSpacing || 0}em !important;
            text-align: ${settings.justify ? 'justify' : 'start'};
            -webkit-hyphens: ${settings.hyphenate ? 'auto' : 'manual'};
            hyphens: ${settings.hyphenate ? 'auto' : 'manual'};
        }
        p {
            margin-block-end: ${settings.paragraphSpacing ?? 0.5}em !important;
        }
        ${darkImgCSS}
        pre { white-space: pre-wrap !important; }
        aside[epub|type~="endnote"],
        aside[epub|type~="footnote"],
        aside[epub|type~="note"],
        aside[epub|type~="rearnote"] {
            display: none;
        }
    `
}

class FoliatePWA {
    settings = null
    currentBookId = null
    currentCfi = null
    currentChapter = ''
    currentFraction = 0
    currentBookmarks = []
    view = null
    tocView = null
    availableCoverHashes = new Set()
    coverHashesLoaded = false
    coverObjectUrlMap = new Map()
    _activeFontCache = { blobHash: null, kind: null, readerFontFace: '', swFontFace: '', objectUrls: [] }
    toolbarsVisible = true
    contextBook = null
    lastDrawerTab = 'toc'
    drawerScrollTops = {}
    drawerOpenedByHover = false
    drawerOpenedAt = 0
    sync = null
    activeDeviceAnnotations = new Map()
    lastSavedCfi = null
    isRestoringLocation = false
    isProgrammaticNavigation = false
    suppressRelocateUntil = 0
    lastRestoredPosition = null
    stopQrScan = null
    pairingCountdownTimer = null
    downloadBookTarget = null
    isDownloadingBook = false
    storagePersisted = false
    storagePromptedThisSession = false
    wakeLock = null
    wakeLockRequesting = false
    wakeLockTimer = null
    fullscreenRequested = false
    lockedReaderHeight = 0
    lockedReaderWidth = 0

    async init() {
        this.settings = await getSettings()
        await this.resolveActiveCustomFont()
        this.applyThemeUI()
        document.fonts?.ready?.then(() => this.updateAppBarLayout())
        this.storagePersisted = await this.checkStoragePersisted()
        this.sync = new SyncManager({
            onStatusChange: status => this.onSyncStatusChange(status),
            onTransfersChange: () => {
                if ($('#sync-dialog')?.open) this.renderSyncTransfers()
            },
            onLibraryChanged: () => this.onSyncLibraryChanged(),
            onThemesOrFontsChanged: () => this.onSyncThemesOrFontsChanged(),
            onBookPositionSynced: info => this.onBookPositionSynced(info),
            onDeleteProposals: proposals => this.openDeleteProposalsDialog(proposals),
            onUploadRequestsChange: requests => this.renderUploadRequestsDialog(requests),
            onRejoinReconcile: info => this.openRejoinReconcileDialog(info),
            onPeerPaired: peer => this.onPeerPaired(peer),
            getMaxPositionHistory: () => this.settings?.maxPositionHistory,
        })
        this.bindEvents()
        this.registerServiceWorker()
        this.handleLaunchQueue()
        await this.renderLibrary()
        await this.syncFromHash()
        this.sync.init().catch(err => {
            console.warn('Sync init failed:', err)
            this.showToast(`Sync failed to start: ${err?.message || err}`)
        })
    }

    parseHash() {
        const normalizePanel = raw => {
            if (!raw) return null
            const p = decodeURIComponent(raw).toLowerCase()
            if (p === 'contents') return 'toc'
            if (['toc', 'bookmarks', 'positions', 'search', 'settings', 'about', 'sync'].includes(p)) return p
            return null
        }
        const bookMatch = location.hash.match(/^#\/book\/([^/?#]+)(?:\/([^/?#]+))?/)
        if (bookMatch) {
            return { bookId: decodeURIComponent(bookMatch[1]), panel: normalizePanel(bookMatch[2]) }
        }
        const rootMatch = location.hash.match(/^#\/([^/?#]+)/)
        if (rootMatch) {
            return { bookId: null, panel: normalizePanel(rootMatch[1]) }
        }
        return { bookId: null, panel: null }
    }

    getBookIdFromHash() {
        return this.parseHash().bookId
    }

    setHashPanel(panel) {
        const bookId = this.currentBookId
        const target = bookId
            ? (panel ? `#/book/${encodeURIComponent(bookId)}/${panel}` : `#/book/${encodeURIComponent(bookId)}`)
            : (panel ? `#/${panel}` : '')
        if (location.hash === target) return
        history.replaceState(null, '', target || (location.pathname + location.search))
    }

    async syncFromHash() {
        const { bookId: id, panel } = this.parseHash()
        if (id) {
            if (this.currentBookId !== id) {
                const record = await getBook(id)
                if (record) {
                    await this.openBook(id, { updateHash: false })
                } else {
                    history.replaceState(null, '', location.pathname + location.search)
                    return
                }
            }
        } else if (this.currentBookId) {
            await this.closeReader({ updateHash: false })
        }

        const aboutDialog = $('#about-dialog')
        const syncDialog = $('#sync-dialog')
        if (panel && ['toc', 'bookmarks', 'positions', 'search'].includes(panel) && this.currentBookId) {
            if (aboutDialog?.open) aboutDialog.close()
            if (syncDialog?.open) syncDialog.close()
            this.openDrawer(panel, { updateHash: false })
        } else if (panel === 'settings') {
            if (aboutDialog?.open) aboutDialog.close()
            if (syncDialog?.open) syncDialog.close()
            this.openSheet({ updateHash: false })
        } else if (panel === 'about') {
            this.closeModals({ updateHash: false })
            if (syncDialog?.open) syncDialog.close()
            this.openAboutDialog({ updateHash: false })
        } else if (panel === 'sync') {
            this.closeModals({ updateHash: false })
            if (aboutDialog?.open) aboutDialog.close()
            this.openSyncDialog({ updateHash: false })
        } else {
            this.closeModals({ updateHash: false })
            if (aboutDialog?.open) aboutDialog.close()
            if (syncDialog?.open) syncDialog.close()
        }
    }

    registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return
        const hadController = Boolean(navigator.serviceWorker.controller)
        let reloading = false
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!hadController || reloading) return
            reloading = true
            window.location.reload()
        })
        navigator.serviceWorker.register('./sw.js').catch(err =>
            console.warn('Service worker registration failed:', err))
    }

    async checkStoragePersisted() {
        if (!navigator.storage?.persist) return false
        try {
            if (navigator.permissions?.query) {
                const perm = await navigator.permissions.query({ name: 'persistent-storage' })
                if (perm.state !== 'granted') return false
            }
        } catch { /* fallback to storage.persisted() */ }
        try {
            return Boolean(await navigator.storage.persisted?.())
        } catch {
            return false
        }
    }

    requestPersistentStorage() {
        if (!navigator.storage?.persist) return Promise.resolve(false)
        try {
            return navigator.storage.persist().then(Boolean).catch(err => {
                console.warn('Persistent storage request failed:', err)
                return false
            })
        } catch (err) {
            console.warn('Persistent storage request failed:', err)
            return Promise.resolve(false)
        }
    }

    handleLaunchQueue() {
        if ('launchQueue' in window) {
            window.launchQueue.setConsumer(async launchParams => {
                if (!launchParams.files?.length) return
                for (const handle of launchParams.files) {
                    const file = await handle.getFile()
                    await this.importFile(file, true)
                }
            })
        }
    }

    dismissToast() {
        const el = $('#toast')
        el.classList.remove('show', 'has-action')
        clearTimeout(this._toastTimer)
        clearTimeout(this._toastHideTimer)
        this._toastDismissOnClick = false
        if (this._toastDismissHandler) {
            document.removeEventListener('pointerdown', this._toastDismissHandler, true)
            this._toastDismissHandler = null
        }
        if (typeof el.hidePopover === 'function') {
            this._toastHideTimer = setTimeout(() => {
                if (!el.classList.contains('show')) {
                    try { el.hidePopover() } catch {}
                }
            }, 220)
        }
    }

    showToast(msg, { actionLabel = null, onAction = null, duration = null, dismissOnClick = false } = {}) {
        const el = $('#toast')
        const msgEl = $('#toast-msg')
        const btnEl = $('#toast-action')
        this.dismissToast()
        clearTimeout(this._toastHideTimer)
        msgEl.textContent = msg
        if (actionLabel && onAction) {
            btnEl.textContent = actionLabel
            btnEl.classList.remove('hidden')
            el.classList.add('has-action')
            btnEl.onclick = () => {
                this.dismissToast()
                onAction()
            }
        } else {
            btnEl.classList.add('hidden')
            btnEl.onclick = null
            el.classList.remove('has-action')
        }
        // Re-promote popover to top of the top-layer stack so it always appears above open <dialog> modals
        if (typeof el.showPopover === 'function') {
            try { el.hidePopover() } catch {}
            try { el.showPopover() } catch {}
        }
        requestAnimationFrame(() => el.classList.add('show'))
        if (dismissOnClick) {
            this._toastDismissOnClick = true
            this._toastDismissHandler = e => {
                if (e.target.closest?.('#toast-action')) return
                this.dismissToast()
            }
            setTimeout(() => {
                if (this._toastDismissOnClick && this._toastDismissHandler) {
                    document.addEventListener('pointerdown', this._toastDismissHandler, true)
                }
            }, 0)
        } else {
            const ms = duration ?? (actionLabel ? 9000 : 4500)
            this._toastTimer = setTimeout(() => {
                this.dismissToast()
            }, ms)
        }
    }

    bindEvents() {
        const fileInput = $('#file-input')
        const onAddClick = async () => {
            if (this.settings.askPersistentStorage !== false
                && !this.storagePersisted
                && !this.storagePromptedThisSession
                && navigator.storage?.persist) {
                this.storagePromptedThisSession = true
                const rawGranted = await this.requestPersistentStorage()
                const granted = rawGranted && await this.checkStoragePersisted()
                this.storagePersisted = granted
                const maxPosInput = $('#max-pos-history')
        if (maxPosInput && document.activeElement !== maxPosInput) {
            maxPosInput.value = this.settings.maxPositionHistory == null ? '' : `${this.settings.maxPositionHistory}`
        }
        this.updateStorageStatusUI()
                if (granted) {
                    this.showToast('Persistent storage granted — click again to add books')
                } else {
                    this.showToast('Click Add Book again to choose files')
                }
                return
            }
            fileInput.click()
        }
        $('#add-book-btn').addEventListener('click', onAddClick)
        $('#empty-add-btn').addEventListener('click', onAddClick)

        const bindSyncHeaderBtn = (btn, onOpen) => {
            const isManualMode = () =>
                this.sync?.syncMode === 'manual' || this.sync?.gwSyncMode === 'manual'
            const triggerSync = async () => {
                if (!this.sync?.isEnabled) {
                    onOpen()
                    return
                }
                this.showToast('Syncing…')
                try {
                    await this.sync.runManualSync()
                    this.showToast('Sync complete')
                } catch (err) {
                    console.error('Manual sync failed:', err)
                    this.showToast(`Sync failed: ${err?.message || err}`)
                }
            }
            let longPressTimer = null
            let longPressFired = false
            btn.addEventListener('pointerdown', e => {
                if (e.button === 2) return
                longPressFired = false
                clearTimeout(longPressTimer)
                longPressTimer = setTimeout(() => {
                    longPressFired = true
                    if (isManualMode()) onOpen()
                    else triggerSync()
                }, 500)
            })
            const cancelLongPress = () => clearTimeout(longPressTimer)
            btn.addEventListener('pointerup', cancelLongPress)
            btn.addEventListener('pointercancel', cancelLongPress)
            btn.addEventListener('pointerleave', cancelLongPress)
            btn.addEventListener('contextmenu', e => {
                e.preventDefault()
                clearTimeout(longPressTimer)
                if (isManualMode()) onOpen()
                else triggerSync()
            })
            btn.addEventListener('click', async () => {
                if (longPressFired) {
                    longPressFired = false
                    return
                }
                if (isManualMode()) {
                    await triggerSync()
                    return
                }
                onOpen()
            })
        }
        bindSyncHeaderBtn($('#library-sync-btn'), () => this.openSyncDialog())
        bindSyncHeaderBtn($('#reader-sync-btn'), () => this.openDrawer('positions'))
        $('#open-sync-btn').addEventListener('click', () => {
            this.closeModals()
            this.openSyncDialog()
        })
        $('#library-settings-btn').addEventListener('click', () => this.openSheet())
        this.bindSyncEvents()
        $('#reset-settings-btn').addEventListener('click', async () => {
            if (!await this.showConfirm('Reset all settings to defaults?', { danger: true, okLabel: 'Reset' })) return
            await this.updateSettings({
                ...DEFAULT_SETTINGS,
                customThemes: this.settings.customThemes || [],
                customFonts: this.settings.customFonts || [],
            })
            await this.renderLibrary()
            this.showToast('Settings reset to defaults')
        })
        const aboutDialog = $('#about-dialog')
        $('#about-btn').addEventListener('click', () => {
            this.closeModals({ updateHash: false })
            this.openAboutDialog()
        })
        $('#about-close-btn').addEventListener('click', () => aboutDialog.close())
        aboutDialog.addEventListener('click', e => {
            if (e.target === aboutDialog) aboutDialog.close()
        })
        aboutDialog.addEventListener('close', () => {
            if (this.parseHash().panel === 'about') this.setHashPanel(null)
        })

        fileInput.addEventListener('change', async e => {
            const files = Array.from(e.target.files || [])
            fileInput.value = ''
            for (const file of files) {
                await this.importFile(file, files.length === 1)
            }
        })

        // Drag and drop on library
        document.addEventListener('dragover', e => e.preventDefault())
        document.addEventListener('drop', async e => {
            e.preventDefault()
            const files = Array.from(e.dataTransfer?.files || [])
            for (const file of files) {
                await this.importFile(file, files.length === 1)
            }
        })

        // Margin & outer container click navigation
        $('#reader-container').addEventListener('click', e => {
            if (!this.view) return
            this.handleReaderClick(e.clientX, e.clientY)
        })

        // Reader controls
        $('#back-btn').addEventListener('click', () => this.closeReader())
        $('#reader-footer').addEventListener('click', () => {
            $('#reader-footer').classList.add('revealed')
        })
        $('#bookmark-btn').addEventListener('click', () => this.toggleBookmark())
        $('#bookmark-btn').addEventListener('contextmenu', e => {
            e.preventDefault()
            this.openDrawer('bookmarks')
        })
        $('#search-btn').addEventListener('click', () => {
            this.openDrawer('search')
            setTimeout(() => $('#search-input').focus(), 60)
        })
        $('#toc-btn').addEventListener('click', () => this.openDrawer('toc'))
        $('#settings-btn').addEventListener('click', () => this.openSheet())
        $('#drawer-close-btn').addEventListener('click', () => this.closeModals())
        $('#overlay').addEventListener('click', () => this.closeModals())
        $('#overlay').addEventListener('mouseenter', () => {
            if (!this.drawerOpenedByHover || !$('#toc-drawer').classList.contains('show')) return
            if (Date.now() - this.drawerOpenedAt < 320) return
            this.closeModals()
        })

        document.querySelectorAll('.drawer-tab').forEach(tab => {
            tab.addEventListener('click', () => this.switchDrawerTab(tab.dataset.tab))
        })

        $('#search-form').addEventListener('submit', e => {
            e.preventDefault()
            this.runSearch($('#search-input').value.trim())
        })

        $('#prev-btn').addEventListener('click', () => this.view?.goLeft())
        $('#next-btn').addEventListener('click', () => this.view?.goRight())

        $('#progress-slider').addEventListener('input', e => {
            this.view?.goToFraction(parseFloat(e.target.value))
        })

        // Settings controls
        $('#theme-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-theme-val]')
            if (!btn) return
            const val = btn.dataset.themeVal
            if (val === 'new-custom') {
                if (this.settings.theme === 'custom-draft') return
                const current = getThemeColors(this.settings)
                const existingCustom = getCustomTheme(this.settings)
                const prevLabel = existingCustom?.name || THEME_LABELS[resolveTheme(this.settings.theme)] || 'Theme'
                this.updateSettings({
                    theme: 'custom-draft',
                    customDraft: {
                        name: `Custom ${prevLabel}`,
                        bg: current.bg,
                        fg: current.fg,
                        pageMuted: current.pageMuted,
                        menuBg: current.menuBg,
                        menuFg: current.menuFg,
                        menuMuted: current.menuMuted,
                        menuActive: current.menuActive,
                        accent: current.accent,
                        accentMenu: current.accentMenu,
                        ok: current.ok,
                        okText: current.okText,
                        error: current.error,
                        errorText: current.errorText,
                        syncConnected: current.syncConnected,
                        syncOnline: current.syncOnline,
                        syncOffline: current.syncOffline,
                    },
                })
                return
            }
            this.updateSettings({ theme: val })
        })

        const updateActiveCustom = patch => {
            if (this.settings.theme === 'custom-draft') {
                this.updateSettings({ customDraft: { ...this.settings.customDraft, ...patch } })
            } else if (this.settings.theme?.startsWith('custom:')) {
                const id = this.settings.theme.slice(7)
                let updatedTheme = null
                const list = (this.settings.customThemes || []).map(t => {
                    if (t.id !== id) return t
                    updatedTheme = { ...t, ...patch }
                    return updatedTheme
                })
                this.updateSettings({ customThemes: list })
                if (updatedTheme) this.sync?.saveAndSyncTheme(updatedTheme)
            }
        }

        $('#custom-name').addEventListener('input', e => updateActiveCustom({ name: e.target.value }))
        $('#custom-bg').addEventListener('input', e => updateActiveCustom({ bg: e.target.value }))
        $('#custom-fg').addEventListener('input', e => updateActiveCustom({ fg: e.target.value }))
        $('#custom-page-muted').addEventListener('input', e => updateActiveCustom({ pageMuted: e.target.value }))
        $('#custom-menu').addEventListener('input', e => updateActiveCustom({ menuBg: e.target.value }))
        $('#custom-menu-fg').addEventListener('input', e => updateActiveCustom({ menuFg: e.target.value }))
        $('#custom-menu-muted').addEventListener('input', e => updateActiveCustom({ menuMuted: e.target.value }))
        $('#custom-menu-active').addEventListener('input', e => updateActiveCustom({ menuActive: e.target.value }))
        $('#custom-accent').addEventListener('input', e => updateActiveCustom({ accent: e.target.value }))
        $('#custom-accent-menu').addEventListener('input', e => updateActiveCustom({ accentMenu: e.target.value }))
        $('#custom-ok').addEventListener('input', e => updateActiveCustom({ ok: e.target.value }))
        $('#custom-ok-text').addEventListener('input', e => updateActiveCustom({ okText: e.target.value }))
        $('#custom-error').addEventListener('input', e => updateActiveCustom({ error: e.target.value }))
        $('#custom-error-text').addEventListener('input', e => updateActiveCustom({ errorText: e.target.value }))
        $('#custom-sync-connected').addEventListener('input', e => updateActiveCustom({ syncConnected: e.target.value }))
        $('#custom-sync-online').addEventListener('input', e => updateActiveCustom({ syncOnline: e.target.value }))
        $('#custom-sync-offline').addEventListener('input', e => updateActiveCustom({ syncOffline: e.target.value }))

        $('#custom-save-btn').addEventListener('click', () => {
            if (this.settings.theme === 'custom-draft') {
                const draft = this.settings.customDraft || {}
                const id = `${Date.now().toString(36)}`
                const saved = {
                    id,
                    name: (draft.name || '').trim() || 'Custom',
                    bg: draft.bg || '#f4ecd8',
                    fg: draft.fg || '#3b2f2f',
                    pageMuted: draft.pageMuted || '#6e5c4f',
                    menuBg: draft.menuBg || draft.bg || '#f8f2e2',
                    menuFg: draft.menuFg || draft.fg || '#3b2f2f',
                    menuMuted: draft.menuMuted || '#6e5c4f',
                    menuActive: draft.menuActive || '#eae1cc',
                    accent: draft.accent || '#2e7d32',
                    accentMenu: draft.accentMenu || draft.accent || '#2e7d32',
                    ok: draft.ok || '#dfe9cf',
                    okText: draft.okText || '#1b5e20',
                    error: draft.error || '#f5d5cf',
                    errorText: draft.errorText || '#991b1b',
                    syncConnected: draft.syncConnected || '#2e9e4f',
                    syncOnline: draft.syncOnline || '#b5a695',
                    syncOffline: draft.syncOffline || '#e04f4f',
                }
                const list = [...(this.settings.customThemes || []), saved]
                this.updateSettings({ theme: `custom:${id}`, customThemes: list })
                this.sync?.saveAndSyncTheme(saved)
                this.showToast(`Saved "${saved.name}"`)
            } else if (this.settings.theme?.startsWith('custom:')) {
                const id = this.settings.theme.slice(7)
                const target = (this.settings.customThemes || []).find(t => t.id === id)
                if (target) this.sync?.saveAndSyncTheme(target)
                this.showToast('Theme updated')
            }
        })

        $('#custom-delete-btn').addEventListener('click', async () => {
            if (!this.settings.theme?.startsWith('custom:')) return
            const id = this.settings.theme.slice(7)
            const target = (this.settings.customThemes || []).find(t => t.id === id)
            if (!await this.showConfirm(`Delete theme "${target?.name || 'Custom'}"?`, { danger: true, okLabel: 'Delete' })) return
            const list = (this.settings.customThemes || []).filter(t => t.id !== id)
            this.updateSettings({ theme: 'system', customThemes: list })
            this.sync?.deleteAndSyncTheme(id)
            this.showToast('Theme deleted')
        })

        const bindStepperInput = (id, key, min, max, decimals = 0) => {
            const el = $(id)
            const apply = () => {
                const raw = el.value.trim()
                if (raw === '') {
                    this.updateSettings({ [key]: DEFAULT_SETTINGS[key] })
                    return
                }
                const num = parseFloat(raw)
                if (Number.isNaN(num)) return
                const clamped = Math.min(max, Math.max(min, num))
                const val = decimals > 0 ? +clamped.toFixed(decimals) : Math.round(clamped)
                this.updateSettings({ [key]: val })
            }
            el.addEventListener('change', apply)
            el.addEventListener('keydown', e => {
                if (e.key === 'Enter') {
                    e.preventDefault()
                    apply()
                    el.blur()
                }
            })
        }

        $('#font-dec').addEventListener('click', () =>
            this.updateSettings({ fontSize: Math.max(6, +(this.settings.fontSize - 1).toFixed(1)) }))
        $('#font-dec-fine').addEventListener('click', () =>
            this.updateSettings({ fontSize: Math.max(6, +(this.settings.fontSize - 0.1).toFixed(1)) }))
        bindStepperInput('#font-size-val', 'fontSize', 6, 64, 1)
        $('#font-inc-fine').addEventListener('click', () =>
            this.updateSettings({ fontSize: Math.min(64, +(this.settings.fontSize + 0.1).toFixed(1)) }))
        $('#font-inc').addEventListener('click', () =>
            this.updateSettings({ fontSize: Math.min(64, +(this.settings.fontSize + 1).toFixed(1)) }))

        $('#ui-font-dec').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.max(6, +((this.settings.uiFontSize || 16) - 1).toFixed(1)) }))
        $('#ui-font-dec-fine').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.max(6, +((this.settings.uiFontSize || 16) - 0.1).toFixed(1)) }))
        bindStepperInput('#ui-font-size-val', 'uiFontSize', 6, 48, 1)
        $('#ui-font-inc-fine').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.min(48, +((this.settings.uiFontSize || 16) + 0.1).toFixed(1)) }))
        $('#ui-font-inc').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.min(48, +((this.settings.uiFontSize || 16) + 1).toFixed(1)) }))

        $('#book-size-dec').addEventListener('click', () =>
            this.updateSettings({ bookSize: Math.max(3, +((this.settings.bookSize || DEFAULT_SETTINGS.bookSize) - 2).toFixed(2)) }))
        $('#book-size-dec-fine').addEventListener('click', () =>
            this.updateSettings({ bookSize: Math.max(3, +((this.settings.bookSize || DEFAULT_SETTINGS.bookSize) - 0.25).toFixed(2)) }))
        bindStepperInput('#book-size-val', 'bookSize', 3, 120, 2)
        $('#book-size-inc-fine').addEventListener('click', () =>
            this.updateSettings({ bookSize: Math.min(120, +((this.settings.bookSize || DEFAULT_SETTINGS.bookSize) + 0.25).toFixed(2)) }))
        $('#book-size-inc').addEventListener('click', () =>
            this.updateSettings({ bookSize: Math.min(120, +((this.settings.bookSize || DEFAULT_SETTINGS.bookSize) + 2).toFixed(2)) }))

        $('#lh-dec').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.max(0, +(this.settings.lineHeight - 0.1).toFixed(2)) }))
        $('#lh-dec-fine').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.max(0, +(this.settings.lineHeight - 0.01).toFixed(2)) }))
        bindStepperInput('#lh-val', 'lineHeight', 0, 3, 2)
        $('#lh-inc-fine').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.min(3, +(this.settings.lineHeight + 0.01).toFixed(2)) }))
        $('#lh-inc').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.min(3, +(this.settings.lineHeight + 0.1).toFixed(2)) }))

        $('#ls-dec').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.max(-0.2, +((this.settings.letterSpacing || 0) - 0.02).toFixed(3)) }))
        $('#ls-dec-fine').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.max(-0.2, +((this.settings.letterSpacing || 0) - 0.002).toFixed(3)) }))
        bindStepperInput('#ls-val', 'letterSpacing', -0.2, 0.6, 3)
        $('#ls-inc-fine').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.min(0.6, +((this.settings.letterSpacing || 0) + 0.002).toFixed(3)) }))
        $('#ls-inc').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.min(0.6, +((this.settings.letterSpacing || 0) + 0.02).toFixed(3)) }))

        $('#justify-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-justify]')
            if (!btn) return
            this.updateSettings({ justify: btn.dataset.justify === 'true' })
        })

        $('#hyphen-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-hyphen]')
            if (!btn) return
            this.updateSettings({ hyphenate: btn.dataset.hyphen === 'true' })
        })

        $('#fw-dec').addEventListener('click', () =>
            this.updateSettings({ fontWeight: Math.max(100, (this.settings.fontWeight || 400) - 100) }))
        $('#fw-dec-fine').addEventListener('click', () =>
            this.updateSettings({ fontWeight: Math.max(100, (this.settings.fontWeight || 400) - 10) }))
        bindStepperInput('#fw-val', 'fontWeight', 100, 900)
        $('#fw-inc-fine').addEventListener('click', () =>
            this.updateSettings({ fontWeight: Math.min(900, (this.settings.fontWeight || 400) + 10) }))
        $('#fw-inc').addEventListener('click', () =>
            this.updateSettings({ fontWeight: Math.min(900, (this.settings.fontWeight || 400) + 100) }))

        $('#ps-dec').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.max(0, +((this.settings.paragraphSpacing ?? 0.5) - 0.1).toFixed(2)) }))
        $('#ps-dec-fine').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.max(0, +((this.settings.paragraphSpacing ?? 0.5) - 0.01).toFixed(2)) }))
        bindStepperInput('#ps-val', 'paragraphSpacing', 0, 6, 2)
        $('#ps-inc-fine').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.min(6, +((this.settings.paragraphSpacing ?? 0.5) + 0.01).toFixed(2)) }))
        $('#ps-inc').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.min(6, +((this.settings.paragraphSpacing ?? 0.5) + 0.1).toFixed(2)) }))

        $('#mw-dec').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.max(200, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) - 40) }))
        $('#mw-dec-1').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.max(200, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) - 1) }))
        bindStepperInput('#mw-val', 'maxWidth', 200, 8000)
        $('#mw-inc-1').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.min(8000, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) + 1) }))
        $('#mw-inc').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.min(8000, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) + 40) }))

        $('#mh-dec').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.max(200, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) - 40) }))
        $('#mh-dec-1').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.max(200, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) - 1) }))
        bindStepperInput('#mh-val', 'maxHeight', 200, 8000)
        $('#mh-inc-1').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.min(8000, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) + 1) }))
        $('#mh-inc').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.min(8000, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) + 40) }))

        $('#middle-zone-dec').addEventListener('click', () =>
            this.updateSettings({ middleZoneMaxWidth: Math.max(0, +((this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth) - 2).toFixed(1)) }))
        $('#middle-zone-dec-fine').addEventListener('click', () =>
            this.updateSettings({ middleZoneMaxWidth: Math.max(0, +((this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth) - 0.5).toFixed(1)) }))
        bindStepperInput('#middle-zone-val', 'middleZoneMaxWidth', 0, 100, 1)
        $('#middle-zone-inc-fine').addEventListener('click', () =>
            this.updateSettings({ middleZoneMaxWidth: Math.min(100, +((this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth) + 0.5).toFixed(1)) }))
        $('#middle-zone-inc').addEventListener('click', () =>
            this.updateSettings({ middleZoneMaxWidth: Math.min(100, +((this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth) + 2).toFixed(1)) }))

        $('#top-zone-dec').addEventListener('click', () =>
            this.updateSettings({ topZoneHeight: Math.max(0, (this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight) - 10) }))
        $('#top-zone-dec-fine').addEventListener('click', () =>
            this.updateSettings({ topZoneHeight: Math.max(0, (this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight) - 1) }))
        bindStepperInput('#top-zone-val', 'topZoneHeight', 0, 300)
        $('#top-zone-inc-fine').addEventListener('click', () =>
            this.updateSettings({ topZoneHeight: Math.min(300, (this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight) + 1) }))
        $('#top-zone-inc').addEventListener('click', () =>
            this.updateSettings({ topZoneHeight: Math.min(300, (this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight) + 10) }))

        $('#bottom-zone-dec').addEventListener('click', () =>
            this.updateSettings({ bottomZoneHeight: Math.max(0, (this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight) - 10) }))
        $('#bottom-zone-dec-fine').addEventListener('click', () =>
            this.updateSettings({ bottomZoneHeight: Math.max(0, (this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight) - 1) }))
        bindStepperInput('#bottom-zone-val', 'bottomZoneHeight', 0, 300)
        $('#bottom-zone-inc-fine').addEventListener('click', () =>
            this.updateSettings({ bottomZoneHeight: Math.min(300, (this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight) + 1) }))
        $('#bottom-zone-inc').addEventListener('click', () =>
            this.updateSettings({ bottomZoneHeight: Math.min(300, (this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight) + 10) }))

        $('#columns-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-columns]')
            if (!btn) return
            this.updateSettings({ maxColumns: parseInt(btn.dataset.columns, 10) })
        })

        $('#anim-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-anim]')
            if (!btn) return
            this.updateSettings({ animated: btn.dataset.anim === 'true' })
        })

        $('#menu-anim-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-menu-anim]')
            if (!btn) return
            this.updateSettings({ menuAnimated: btn.dataset.menuAnim === 'true' })
        })

        $('#dark-img-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-dark-img]')
            if (!btn) return
            this.updateSettings({ darkImages: btn.dataset.darkImg })
        })

        $('#margin-lock-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-margin-lock]')
            if (!btn) return
            const nextLocked = btn.dataset.marginLock === 'true'
            const patch = { marginLock: nextLocked }
            if (nextLocked) {
                const m = this.getMargins()
                patch.marginTop = m.top
                patch.marginBottom = m.top
                patch.marginLeft = m.left
                patch.marginRight = m.left
            }
            this.updateSettings(patch)
        })

        for (const [prefix, key] of [
            ['mt', 'marginTop'],
            ['mb', 'marginBottom'],
            ['ml', 'marginLeft'],
            ['mr', 'marginRight'],
        ]) {
            const makeMarginPatch = val => {
                if (!this.settings.marginLock) return { [key]: val }
                if (key === 'marginTop' || key === 'marginBottom') {
                    return { marginTop: val, marginBottom: val }
                }
                return { marginLeft: val, marginRight: val }
            }
            $(`#${prefix}-dec`).addEventListener('click', () => {
                const cur = this.getMargins()[key.slice(6).toLowerCase()]
                this.updateSettings(makeMarginPatch(Math.max(0, +(cur - 1).toFixed(1))))
            })
            $(`#${prefix}-dec-fine`).addEventListener('click', () => {
                const cur = this.getMargins()[key.slice(6).toLowerCase()]
                this.updateSettings(makeMarginPatch(Math.max(0, +(cur - 0.1).toFixed(1))))
            })
            const input = $(`#${prefix}-val`)
            input.addEventListener('input', () => {
                const n = Number(input.value)
                if (!Number.isFinite(n)) return
                this.updateSettings(makeMarginPatch(Math.max(0, Math.min(25, +n.toFixed(1)))))
            })
            input.addEventListener('blur', () => {
                const n = Number(input.value)
                const fallback = this.getMargins()[key.slice(6).toLowerCase()]
                const clamped = Number.isFinite(n) ? Math.max(0, Math.min(25, +n.toFixed(1))) : fallback
                input.value = clamped
                this.updateSettings(makeMarginPatch(clamped))
            })
            $(`#${prefix}-inc-fine`).addEventListener('click', () => {
                const cur = this.getMargins()[key.slice(6).toLowerCase()]
                this.updateSettings(makeMarginPatch(Math.min(25, +(cur + 0.1).toFixed(1))))
            })
            $(`#${prefix}-inc`).addEventListener('click', () => {
                const cur = this.getMargins()[key.slice(6).toLowerCase()]
                this.updateSettings(makeMarginPatch(Math.min(25, +(cur + 1).toFixed(1))))
            })
        }

        const fontSelect = $('#font-select')
        fontSelect.addEventListener('change', e => {
            const val = e.target.value
            if (val === 'serif' || val === 'sans' || val === 'mono') {
                this.updateSettings({
                    fontFamily: val,
                    customFontId: '',
                    customFontName: '',
                })
            } else if (val.startsWith('saved:')) {
                const id = val.slice(6)
                const found = (this.settings.customFonts || []).find(f => f.id === id)
                if (!found) return
                this.updateSettings({
                    fontFamily: 'custom',
                    customFontId: found.id,
                    customFontName: found.name,
                })
            } else if (val.startsWith('sys:')) {
                this.updateSettings({
                    fontFamily: 'custom',
                    customFontId: '',
                    customFontName: val.slice(4),
                })
            }
        })

        const googleMenu = $('#google-font-menu')
        const googleMenuBtn = $('#google-font-menu-btn')
        googleMenuBtn.addEventListener('click', e => {
            e.stopPropagation()
            const hidden = googleMenu.classList.toggle('hidden')
            googleMenuBtn.setAttribute('aria-expanded', String(!hidden))
            if (!hidden) $('#custom-font-name').focus()
        })
        $('#google-font-load-btn').addEventListener('click', () => {
            googleMenu.classList.add('hidden')
            googleMenuBtn.setAttribute('aria-expanded', 'false')
            this.loadGoogleFont()
        })
        $('#custom-font-name').addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault()
                googleMenu.classList.add('hidden')
                googleMenuBtn.setAttribute('aria-expanded', 'false')
                this.loadGoogleFont()
            }
        })
        document.addEventListener('click', e => {
            if (!e.target.closest('.split-menu-wrap')) {
                googleMenu.classList.add('hidden')
                googleMenuBtn.setAttribute('aria-expanded', 'false')
            }
        })

        const systemSelect = $('#system-font-select')
        $('#system-font-btn').addEventListener('click', async () => {
            if (!systemSelect.classList.contains('hidden')) {
                systemSelect.classList.add('hidden')
                return
            }
            let families = FALLBACK_SYSTEM_FONTS
            if (window.queryLocalFonts) {
                try {
                    const local = await window.queryLocalFonts()
                    const unique = [...new Set(local.map(f => f.family))].sort()
                    if (unique.length) families = unique
                } catch { /* fall back to curated list */ }
            }
            systemSelect.innerHTML = '<option value="">Choose a system font…</option>'
            for (const fam of families) {
                const opt = document.createElement('option')
                opt.value = fam
                opt.textContent = fam
                if (fam === this.settings.customFontName) opt.selected = true
                systemSelect.append(opt)
            }
            systemSelect.classList.remove('hidden')
        })

        systemSelect.addEventListener('change', e => {
            if (!e.target.value) return
            this.updateSettings({
                fontFamily: 'custom',
                customFontId: '',
                customFontName: e.target.value,
                lastSystemFont: e.target.value,
            })
        })

        $('#saved-font-delete-btn').addEventListener('click', async () => {
            const val = fontSelect.value
            if (!val.startsWith('saved:')) return
            const id = val.slice(6)
            const list = this.settings.customFonts || []
            const target = list.find(f => f.id === id)
            if (!target) return
            if (!await this.showConfirm(`Delete saved font "${target.name}"?`, { danger: true, okLabel: 'Delete' })) return
            const nextList = list.filter(f => f.id !== id)
            this.sync?.deleteAndSyncFont(id)
            this.updateSettings({
                customFonts: nextList,
                fontFamily: 'serif',
                customFontId: '',
                customFontName: '',
            })
            this.showToast(`Deleted "${target.name}"`)
        })

        const fontFileInput = $('#custom-font-file')
        $('#custom-font-file-btn').addEventListener('click', () => fontFileInput.click())
        fontFileInput.addEventListener('change', async e => {
            const file = e.target.files?.[0]
            fontFileInput.value = ''
            if (!file) return
            try {
                const bytes = new Uint8Array(await file.arrayBuffer())
                const mimeType = (file.type && file.type !== 'application/octet-stream')
                    ? file.type
                    : detectFontMime(bytes)
                const blob = new Blob([bytes], { type: mimeType })
                const name = file.name.replace(/\.[^.]+$/, '')
                const existing = (this.settings.customFonts || []).filter(f => f.name !== name)
                const id = Date.now().toString(36)
                const saved = await this.sync?.saveAndSyncFont({ id, name, kind: 'file', bytes, blob, mimeType })
                const entry = {
                    id: saved?.id || id,
                    name,
                    kind: 'file',
                    blobHash: saved?.blobHash || '',
                    blobSize: bytes.byteLength,
                }
                await this.updateSettings({
                    fontFamily: 'custom',
                    customFontId: entry.id,
                    customFontName: name,
                    customFonts: [...existing, entry],
                })
                this.showToast(`Saved font "${name}"`)
            } catch (err) {
                console.error(err)
                this.showToast('Could not load font file')
            }
        })

        $('#flow-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-flow]')
            if (!btn) return
            this.updateSettings({ flow: btn.dataset.flow })
        })

        $('#progress-mode-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-show-progress]')
            if (!btn) return
            const showProgress = btn.dataset.showProgress === 'true'
            this.updateSettings({ showProgress })
            if (this.toolbarsVisible) {
                $('#reader-footer').classList.toggle('revealed', showProgress)
            }
        })

        $('#library-progress-picker').addEventListener('click', async e => {
            const btn = e.target.closest('[data-lib-progress]')
            if (!btn) return
            await this.updateSettings({ showLibraryProgress: btn.dataset.libProgress === 'true' })
            if (!this.currentBookId) await this.renderLibrary()
        })

        $('#bookmark-progress-picker').addEventListener('click', async e => {
            const btn = e.target.closest('[data-bm-progress]')
            if (!btn) return
            await this.updateSettings({ showBookmarkProgress: btn.dataset.bmProgress === 'true' })
            this.renderBookmarks()
        })

        $('#fullscreen-mode-picker')?.addEventListener('click', async e => {
            const btn = e.target.closest('[data-fullscreen-mode]')
            if (!btn) return
            const mode = btn.dataset.fullscreenMode
            await this.updateSettings({ fullscreenMode: mode })
            if (this.currentBookId) {
                if (this.shouldUseReaderFullscreen()) this.requestReaderFullscreen()
                else this.exitReaderFullscreen()
            }
        })

        $('#lock-height-picker')?.addEventListener('click', async e => {
            const btn = e.target.closest('[data-lock-height]')
            if (!btn) return
            await this.updateSettings({ lockReaderHeight: btn.dataset.lockHeight === 'true' })
            this.updateReaderHeightLock()
        })

        const applyWakeLock = async val => {
            await this.updateSettings({ wakeLockTimeout: val })
            const input = $('#wake-lock-timeout')
            if (input) input.value = val == null ? '' : `${val}`
            this.resetWakeLockTimer()
        }
        $('#wake-lock-dec')?.addEventListener('click', () => {
            const cur = this.settings.wakeLockTimeout
            const next = cur == null ? 0 : cur <= 0 ? 0 : cur <= 1 ? null : Math.round((cur - 1) * 100) / 100
            applyWakeLock(next)
        })
        $('#wake-lock-inc')?.addEventListener('click', () => {
            const cur = this.settings.wakeLockTimeout
            const next = cur === 0 ? null : cur == null ? 1 : Math.round((cur + 1) * 100) / 100
            applyWakeLock(next)
        })
        const wakeLockInput = $('#wake-lock-timeout')
        const commitWakeLockInput = () => {
            if (!wakeLockInput) return
            const raw = wakeLockInput.value.trim()
            if (raw === '') {
                applyWakeLock(null)
                return
            }
            const num = parseFloat(raw)
            if (Number.isNaN(num) || num < 0) {
                wakeLockInput.value = this.settings.wakeLockTimeout == null ? '' : `${this.settings.wakeLockTimeout}`
                return
            }
            applyWakeLock(Math.round(num * 100) / 100)
        }
        wakeLockInput?.addEventListener('change', commitWakeLockInput)
        wakeLockInput?.addEventListener('blur', commitWakeLockInput)
        wakeLockInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { commitWakeLockInput(); wakeLockInput.blur() }
        })

        const onReaderActivity = () => {
            if (this.currentBookId && document.visibilityState === 'visible') {
                this.resetWakeLockTimer()
            }
        }
        document.addEventListener('pointerdown', onReaderActivity, { passive: true })
        document.addEventListener('keydown', onReaderActivity, { passive: true })
        document.addEventListener('wheel', onReaderActivity, { passive: true })

        $('#storage-prompt-picker').addEventListener('click', async e => {
            const btn = e.target.closest('[data-storage-prompt]')
            if (!btn) return
            const ask = btn.dataset.storagePrompt === 'true'
            if (ask) {
                const req = (!this.storagePersisted && navigator.storage?.persist)
                    ? this.requestPersistentStorage()
                    : null
                await this.updateSettings({ askPersistentStorage: true })
                if (req) {
                    const rawGranted = await req
                    const granted = rawGranted && await this.checkStoragePersisted()
                    this.storagePersisted = granted
                    const maxPosInput = $('#max-pos-history')
        if (maxPosInput && document.activeElement !== maxPosInput) {
            maxPosInput.value = this.settings.maxPositionHistory == null ? '' : `${this.settings.maxPositionHistory}`
        }
        this.updateStorageStatusUI()
                    this.showToast(granted ? 'Persistent storage enabled' : 'Persistent storage not granted')
                }
            } else {
                await this.updateSettings({ askPersistentStorage: false })
                this.storagePersisted = await this.checkStoragePersisted()
                const maxPosInput = $('#max-pos-history')
        if (maxPosInput && document.activeElement !== maxPosInput) {
            maxPosInput.value = this.settings.maxPositionHistory == null ? '' : `${this.settings.maxPositionHistory}`
        }
        this.updateStorageStatusUI()
            }
        })

        const maxPosEl = $('#max-pos-history')
        const applyMaxPos = () => {
            const raw = maxPosEl.value.trim()
            if (raw === '') {
                this.updateSettings({ maxPositionHistory: null })
                return
            }
            const num = parseInt(raw, 10)
            if (Number.isNaN(num)) return
            this.updateSettings({ maxPositionHistory: Math.max(0, num) })
        }
        maxPosEl.addEventListener('change', applyMaxPos)
        maxPosEl.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault()
                applyMaxPos()
                maxPosEl.blur()
            }
        })
        $('#max-pos-dec').addEventListener('click', () => {
            const cur = this.settings.maxPositionHistory
            this.updateSettings({ maxPositionHistory: cur == null ? 100 : Math.max(0, cur - 1) })
        })
        $('#max-pos-inc').addEventListener('click', () => {
            const cur = this.settings.maxPositionHistory
            this.updateSettings({ maxPositionHistory: cur == null ? 1 : cur + 1 })
        })

        $('#menu-side-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-menu-side]')
            if (!btn) return
            this.updateSettings({ menuSide: btn.dataset.menuSide })
        })

        // Edge hover & swipe to open drawer
        const topEdge = $('#top-edge-zone')
        const bottomEdge = $('#bottom-edge-zone')
        const readerHeader = $('#reader-header')
        const readerFooter = $('#reader-footer')

        const clearHoverToolbars = () => {
            readerHeader.classList.remove('hover-show')
            readerFooter.classList.remove('hover-show')
            if (!this.toolbarsVisible) readerFooter.classList.remove('revealed')
        }
        this.clearHoverToolbars = clearHoverToolbars

        topEdge.addEventListener('pointerenter', e => {
            if (e.pointerType !== 'mouse' || !this.view) return
            readerHeader.classList.add('hover-show')
        })
        topEdge.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse') return
            if (!readerHeader.contains(e.relatedTarget)) {
                readerHeader.classList.remove('hover-show')
            }
        })
        readerHeader.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse') return
            if (!topEdge.contains(e.relatedTarget)) {
                readerHeader.classList.remove('hover-show')
            }
        })

        bottomEdge.addEventListener('pointerenter', e => {
            if (e.pointerType !== 'mouse' || !this.view) return
            readerFooter.classList.add('hover-show')
            if (this.settings.showProgress) readerFooter.classList.add('revealed')
        })
        bottomEdge.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse') return
            if (!readerFooter.contains(e.relatedTarget)) {
                readerFooter.classList.remove('hover-show')
                if (!this.toolbarsVisible) readerFooter.classList.remove('revealed')
            }
        })
        readerFooter.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse') return
            if (!bottomEdge.contains(e.relatedTarget)) {
                readerFooter.classList.remove('hover-show')
                if (!this.toolbarsVisible) readerFooter.classList.remove('revealed')
            }
        })

        document.documentElement.addEventListener('pointerleave', clearHoverToolbars)
        window.addEventListener('blur', clearHoverToolbars)

        const leftEdge = $('#left-edge-zone')
        leftEdge.addEventListener('mouseenter', e => {
            if (e.pointerType === 'touch') return
            if (this.view) {
                this.drawerOpenedByHover = true
                this.openDrawer()
            }
        })
        let edgeStartX = 0
        leftEdge.addEventListener('touchstart', e => {
            if (e.touches.length === 1) edgeStartX = e.touches[0].clientX
        }, { passive: true })
        leftEdge.addEventListener('touchend', e => {
            if (e.changedTouches.length !== 1 || !this.view) return
            const dx = e.changedTouches[0].clientX - edgeStartX
            const isRight = this.settings.menuSide === 'right'
            if ((!isRight && dx > 30) || (isRight && dx < -30)) {
                this.openDrawer()
            }
        }, { passive: true })

        // Focus only the active setting area when a visual setting is changed
        const settingsSheet = $('#settings-sheet')
        const maybeFocusSetting = target => {
            if (!settingsSheet.classList.contains('show')) return
            const area = target.closest('#settings-sheet .sheet-content > .setting-group, #settings-sheet .sheet-content > .setting-row')
            if (!area || area.hasAttribute('data-no-focus') || target.closest('[data-no-focus]')) return
            this.focusSetting(area)
        }
        settingsSheet.addEventListener('click', e => {
            const btn = e.target.closest('button')
            if (!btn) return
            maybeFocusSetting(btn)
        })
        settingsSheet.addEventListener('input', e => {
            if (e.target.matches('input, select')) maybeFocusSetting(e.target)
        })
        settingsSheet.addEventListener('change', e => {
            if (e.target.matches('input, select')) maybeFocusSetting(e.target)
        })

        // Keyboard arrow adjustment for focused steppers (buttons only, not number inputs)
        settingsSheet.addEventListener('keydown', e => {
            if (e.target.tagName === 'INPUT') return
            const stepper = e.target.closest('.stepper')
            if (!stepper) return
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                e.preventDefault()
                e.stopPropagation()
                stepper.firstElementChild?.click()
            } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                e.preventDefault()
                e.stopPropagation()
                stepper.lastElementChild?.click()
            }
        })

        // Context menu
        $('#ctx-completed-btn').addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            await this.sync.setBookCompleted(book.contentHash, !book.completed)
            await this.renderLibrary()
        })
        $('#ctx-download-btn').addEventListener('click', () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            this.openDownloadDialog(book)
        })
        $('#ctx-export-btn')?.addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            await this.exportBookFile(book)
        })
        $('#ctx-delete-status-btn')?.addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            await this.showDeleteStatus(book)
        })
        $('#ctx-undelete-btn')?.addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            await this.sync.undeleteBook(book)
            await this.renderLibrary()
            this.showToast(`Restored "${book.title}"`)
        })
        $('#ctx-remove-btn').addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            await this.handleRemoveBook(book)
        })
        document.addEventListener('click', e => {
            if (!e.target.closest('#book-context-menu')) this.closeContextMenu()
        })
        $('#sync-show-deleted-btn')?.addEventListener('click', async () => {
            this.showDeletedBooks = true
            this.closeSyncDialog()
            if (this.currentBookId) this.closeReader()
            await this.renderLibrary()
        })
        $('#settings-show-deleted-btn')?.addEventListener('click', async () => {
            this.showDeletedBooks = true
            this.closeModals()
            if (this.currentBookId) this.closeReader()
            await this.renderLibrary()
        })
        $('#hide-deleted-btn')?.addEventListener('click', async () => {
            this.showDeletedBooks = false
            await this.renderLibrary()
        })
        $('#library-main').addEventListener('scroll', () => this.closeContextMenu(), { passive: true })

        document.addEventListener('keydown', e => this.handleKeydown(e))
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.currentBookId) {
                this.resetWakeLockTimer()
            } else if (document.visibilityState !== 'visible') {
                this.releaseWakeLock()
            }
        })
        window.addEventListener('hashchange', () => this.syncFromHash())
        window.addEventListener('resize', () => {
            this.updateAppBarLayout()
            const absorbed = this.updateReaderHeightLock()
            if (!absorbed) this.applyRendererLayout()
        })
        window.visualViewport?.addEventListener('resize', () => {
            this.updateReaderHeightLock()
        })

        // Show native tooltip only when text is actually truncated with ellipsis
        document.addEventListener('mouseover', e => {
            const el = e.target.closest('.book-title, .book-author, .reader-title, .reader-chapter, .drawer-meta h2, .drawer-meta p')
            if (!el) return
            const truncated = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
            if (truncated) el.title = el.textContent.trim()
            else el.removeAttribute('title')
        })
        darkModeQuery.addEventListener('change', () => {
            if (this.settings?.theme === 'system') {
                this.applyThemeUI()
                this.view?.renderer?.setStyles?.(this.getActiveReaderCSS())
            }
        })
    }

    handleKeydown(e) {
        if (e.ctrlKey && !e.metaKey) {
            const isPlus = e.key === '+' || e.key === '='
            const isMinus = e.key === '-' || e.key === '_'
            const isZero = e.key === '0'
            if (isPlus || isMinus || isZero) {
                e.preventDefault()
                if (e.altKey) {
                    const cur = this.settings.uiFontSize || DEFAULT_SETTINGS.uiFontSize
                    const next = isZero ? DEFAULT_SETTINGS.uiFontSize
                        : isPlus ? Math.min(48, cur + 1) : Math.max(6, cur - 1)
                    this.updateSettings({ uiFontSize: next })
                } else {
                    const cur = this.settings.fontSize || DEFAULT_SETTINGS.fontSize
                    const next = isZero ? DEFAULT_SETTINGS.fontSize
                        : isPlus ? Math.min(64, cur + 1) : Math.max(6, cur - 1)
                    this.updateSettings({ fontSize: next })
                }
                return
            }
        }
        if (e.key === 'Escape') {
            const hadModal = $('#toc-drawer').classList.contains('show')
                || $('#settings-sheet').classList.contains('show')
                || $('#book-context-menu').classList.contains('show')
            this.closeContextMenu()
            this.closeModals()
            if (!hadModal && this.view) {
                this.setToolbarsVisible(!this.toolbarsVisible)
            }
            return
        }
        if (!this.view) return
        if (e.target.closest('input, select, textarea, .sheet, .drawer')) return
        if (e.key === 'ArrowLeft' || e.key === 'h') this.view.goLeft()
        else if (e.key === 'ArrowRight' || e.key === 'l') this.view.goRight()
    }

    openContextMenu(book, x, y) {
        this.contextBook = book
        const isRemoteOnly = !book.hasFile
        const isGloballyDeleted = isBookGloballyDeleted(book)
        const addedEl = $('#ctx-added-date')
        if (addedEl) {
            if (book.addedAt) {
                const dateStr = new Date(book.addedAt).toLocaleDateString(undefined, {
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                })
                addedEl.textContent = `Added ${dateStr}`
                addedEl.classList.remove('hidden')
            } else {
                addedEl.classList.add('hidden')
            }
        }
        $('#ctx-completed-btn').textContent = book.completed ? 'Mark as unread' : 'Mark as completed'
        $('#ctx-download-btn')?.classList.toggle('hidden', !isRemoteOnly)
        $('#ctx-export-btn')?.classList.toggle('hidden', isRemoteOnly)
        $('#ctx-delete-status-btn')?.classList.toggle('hidden', !isGloballyDeleted)
        $('#ctx-undelete-btn')?.classList.toggle('hidden', !book.hiddenLocally && !isGloballyDeleted)
        $('#ctx-remove-btn').textContent = isRemoteOnly
            ? 'Remove from library'
            : (this.sync?.isEnabled ? 'Remove local copy' : 'Remove from library')
        const menu = $('#book-context-menu')
        menu.classList.add('show')
        menu.setAttribute('aria-hidden', 'false')
        const rect = menu.getBoundingClientRect()
        const left = Math.min(x, window.innerWidth - rect.width - 8)
        const top = Math.min(y, window.innerHeight - rect.height - 8)
        menu.style.left = `${Math.max(8, left)}px`
        menu.style.top = `${Math.max(8, top)}px`
    }

    closeContextMenu() {
        this.contextBook = null
        const menu = $('#book-context-menu')
        menu.classList.remove('show')
        menu.setAttribute('aria-hidden', 'true')
    }

    renderThemePicker() {
        const picker = $('#theme-picker')
        picker.innerHTML = ''
        for (const t of BUILTIN_THEMES) {
            const btn = document.createElement('button')
            btn.dataset.themeVal = t.id
            btn.className = `theme-swatch ${t.cls}`
            btn.textContent = t.label
            btn.classList.toggle('active', this.settings.theme === t.id)
            picker.append(btn)
        }
        for (const ct of (this.settings.customThemes || [])) {
            const btn = document.createElement('button')
            const val = `custom:${ct.id}`
            btn.dataset.themeVal = val
            btn.className = 'theme-swatch'
            btn.style.background = ct.bg
            btn.style.color = ct.fg
            btn.textContent = ct.name || 'Custom'
            btn.classList.toggle('active', this.settings.theme === val)
            picker.append(btn)
        }
        const addBtn = document.createElement('button')
        addBtn.dataset.themeVal = 'new-custom'
        addBtn.className = 'theme-swatch theme-custom'
        addBtn.textContent = '+ Custom'
        addBtn.classList.toggle('active', this.settings.theme === 'custom-draft')
        picker.append(addBtn)
    }

    updateDrawerHeaderClamp() {
        const header = document.querySelector('.drawer-header')
        if (!header || !header.offsetHeight) return
        header.classList.remove('clamp-author', 'clamp-title')
        if (header.offsetHeight > 180) {
            header.classList.add('clamp-author')
        }
        if (header.offsetHeight > 180) {
            header.classList.add('clamp-title')
        }
    }

    updateAppBarLayout() {
        const bar = document.querySelector('.app-bar')
        if (bar && bar.clientWidth) {
            bar.classList.remove('compact-add', 'compact-brand')
            if (bar.scrollWidth > bar.clientWidth) {
                bar.classList.add('compact-add')
            }
            if (bar.scrollWidth > bar.clientWidth) {
                bar.classList.add('compact-brand')
                // If it still has to scroll, restore the Reader text
                if (bar.scrollWidth > bar.clientWidth) {
                    bar.classList.remove('compact-brand')
                }
            }
            const brand = bar.querySelector('.app-bar-brand')
            const addBtn = $('#add-book-btn')
            if (bar.classList.contains('compact-brand')) brand?.setAttribute('title', 'Reader')
            else brand?.removeAttribute('title')
            if (bar.classList.contains('compact-add')) addBtn?.setAttribute('title', 'Add Book')
            else addBtn?.removeAttribute('title')
        }

        const readerHeader = $('#reader-header')
        const titleWrap = readerHeader?.querySelector('.reader-title-wrap')
        if (readerHeader && titleWrap && readerHeader.clientWidth) {
            readerHeader.classList.remove('compact-title')
            const uiSize = this.settings?.uiFontSize || DEFAULT_SETTINGS.uiFontSize
            if (titleWrap.clientWidth < uiSize * 5) {
                readerHeader.classList.add('compact-title')
            }
        }
        this.updateDrawerHeaderClamp()
    }

    _clearActiveFontCache() {
        for (const url of this._activeFontCache.objectUrls) {
            URL.revokeObjectURL(url)
        }
        this._activeFontCache = {
            blobHash: null,
            kind: null,
            readerFontFace: '',
            swFontFace: '',
            objectUrls: [],
        }
    }

    async resolveActiveCustomFont() {
        if (!this.settings || this.settings.fontFamily !== 'custom' || !this.settings.customFontId) {
            this._clearActiveFontCache()
            return
        }
        const entry = (this.settings.customFonts || []).find(f => f.id === this.settings.customFontId)
        if (!entry?.blobHash) {
            this._clearActiveFontCache()
            return
        }
        if (this._activeFontCache.blobHash === entry.blobHash && this._activeFontCache.readerFontFace) {
            return
        }

        this._clearActiveFontCache()
        const blob = await getFontBlob(entry.blobHash)
        if (!blob) return

        const objectUrls = []
        let readerFontFace = ''
        let swFontFace = ''

        if (entry.kind === 'file') {
            const objUrl = URL.createObjectURL(blob)
            objectUrls.push(objUrl)
            readerFontFace = `@font-face { font-family: "ReaderCustomFont"; src: url("${objUrl}"); }`
            swFontFace = `@font-face { font-family: "ReaderCustomFont"; src: url("./fonts/${encodeURIComponent(entry.blobHash)}"); }`
        } else if (entry.kind === 'css') {
            const bytes = new Uint8Array(await blob.arrayBuffer())
            const bundle = unpackFontBundle(bytes)
            if (bundle) {
                let readerCss = bundle.css
                let swCss = bundle.css
                for (let i = 0; i < bundle.assets.length; i++) {
                    const a = bundle.assets[i]
                    const objUrl = URL.createObjectURL(new Blob([a.bytes], { type: a.mimeType }))
                    objectUrls.push(objUrl)
                    const placeholder = `__ERFB_${i}__`
                    readerCss = readerCss.split(placeholder).join(objUrl)
                    swCss = swCss.split(placeholder).join(`./fonts/${encodeURIComponent(entry.blobHash)}/${i}`)
                }
                readerFontFace = readerCss
                swFontFace = swCss
            }
        }

        this._activeFontCache = {
            blobHash: entry.blobHash,
            kind: entry.kind,
            readerFontFace,
            swFontFace,
            objectUrls,
        }
    }

    getActiveReaderCSS() {
        return getReaderCSS(this.settings, this._activeFontCache)
    }

    updateBootCache(patch) {
        try {
            const prev = JSON.parse(localStorage.getItem('foliate-ui-boot') || '{}') || {}
            localStorage.setItem('foliate-ui-boot', JSON.stringify({ ...prev, ...patch }))
        } catch { /* ignore storage errors */ }
    }

    applyThemeUI() {
        const custom = getCustomTheme(this.settings)
        const isCustom = Boolean(custom)
        const t = getThemeColors(this.settings)
        const root = document.documentElement
        if (isCustom) {
            root.dataset.theme = t.scheme === 'dark' ? 'dark' : 'light'
            root.style.setProperty('--bg', t.bg)
            root.style.setProperty('--text', t.fg)
            root.style.setProperty('--menu-bg', t.menuBg)
            root.style.setProperty('--menu-text', t.menuFg)
            root.style.setProperty('--page-muted', t.pageMuted)
            root.style.setProperty('--menu-muted', t.menuMuted)
            root.style.setProperty('--border', `color-mix(in srgb, ${t.menuFg} 18%, transparent)`)
            root.style.setProperty('--active-bg', t.menuActive)
            root.style.setProperty('--accent-page', t.accent)
            root.style.setProperty('--accent-menu', t.accentMenu)
            root.style.setProperty('--ok-bg', t.ok)
            root.style.setProperty('--ok-text', t.okText)
            root.style.setProperty('--error-bg', t.error)
            root.style.setProperty('--error-text', t.errorText)
            root.style.setProperty('--sync-connected', t.syncConnected)
            root.style.setProperty('--sync-online', t.syncOnline)
            root.style.setProperty('--sync-offline', t.syncOffline)
        } else {
            root.dataset.theme = resolveTheme(this.settings.theme)
            root.style.removeProperty('--bg')
            root.style.removeProperty('--text')
            root.style.removeProperty('--menu-bg')
            root.style.removeProperty('--menu-text')
            root.style.removeProperty('--page-muted')
            root.style.removeProperty('--menu-muted')
            root.style.removeProperty('--border')
            root.style.removeProperty('--active-bg')
            root.style.removeProperty('--accent-page')
            root.style.removeProperty('--accent-menu')
            root.style.removeProperty('--ok-bg')
            root.style.removeProperty('--ok-text')
            root.style.removeProperty('--error-bg')
            root.style.removeProperty('--error-text')
            root.style.removeProperty('--sync-connected')
            root.style.removeProperty('--sync-online')
            root.style.removeProperty('--sync-offline')
        }
        const { fontFace, swFontFace, font } = getFontSpec(this.settings, this._activeFontCache)
        root.style.setProperty('--reader-font', font)
        let fontStyleEl = document.getElementById('custom-font-style')
        if (!fontStyleEl) {
            fontStyleEl = document.createElement('style')
            fontStyleEl.id = 'custom-font-style'
            document.head.append(fontStyleEl)
        }
        fontStyleEl.textContent = fontFace
        if ('caches' in window) {
            caches.open('foliate-custom-font').then(cache => {
                if (swFontFace) {
                    return cache.put('./custom-font.css', new Response(swFontFace, {
                        headers: { 'Content-Type': 'text/css; charset=utf-8' },
                    }))
                }
                return cache.delete('./custom-font.css')
            }).catch(() => {})
        }

        const darkImgMode = t.scheme === 'dark' ? (this.settings.darkImages || 'normal') : 'normal'
        root.dataset.darkImages = darkImgMode

        const meta = document.querySelector('meta[name="theme-color"]')
        if (meta) meta.setAttribute('content', t.bg)

        this.renderThemePicker()

        $('#custom-colors-row').classList.toggle('hidden', !isCustom)
        if (isCustom) {
            const customNameInput = $('#custom-name')
            if (document.activeElement !== customNameInput) {
                customNameInput.value = custom.name || 'Custom'
            }
            $('#custom-bg').value = t.bg
            $('#custom-fg').value = t.fg
            $('#custom-page-muted').value = t.pageMuted
            $('#custom-menu').value = t.menuBg
            $('#custom-menu-fg').value = t.menuFg
            $('#custom-menu-muted').value = t.menuMuted
            $('#custom-menu-active').value = t.menuActive
            $('#custom-accent').value = t.accent
            $('#custom-accent-menu').value = t.accentMenu
            $('#custom-ok').value = t.ok
            $('#custom-ok-text').value = t.okText
            $('#custom-error').value = t.error
            $('#custom-error-text').value = t.errorText
            $('#custom-sync-connected').value = t.syncConnected
            $('#custom-sync-online').value = t.syncOnline
            $('#custom-sync-offline').value = t.syncOffline
            $('#custom-save-btn').classList.toggle('hidden', this.settings.theme !== 'custom-draft')
            $('#custom-delete-btn').classList.toggle('hidden', this.settings.theme === 'custom-draft')
        }
        const uiSize = this.settings.uiFontSize || DEFAULT_SETTINGS.uiFontSize
        root.style.fontSize = `${uiSize}px`
        const padT = Math.min(1, Math.max(0, (uiSize - 16) / (48 - 16)))
        const btnPadY = `${(0.38 - padT * 0.18).toFixed(3)}rem`
        const btnPadX = `${(0.75 - padT * 0.25).toFixed(3)}rem`
        root.style.setProperty('--btn-pad-y', btnPadY)
        root.style.setProperty('--btn-pad-x', btnPadX)
        const bookSize = this.settings.bookSize || DEFAULT_SETTINGS.bookSize
        root.style.setProperty('--book-size', `${bookSize}rem`)
        const readerFontSize = `${this.settings.fontSize || DEFAULT_SETTINGS.fontSize}px`
        const readerFontWeight = `${this.settings.fontWeight || DEFAULT_SETTINGS.fontWeight}`
        const readerLineHeight = `${this.settings.lineHeight || DEFAULT_SETTINGS.lineHeight}`
        const readerLetterSpacing = `${this.settings.letterSpacing || 0}em`
        root.style.setProperty('--reader-font-size', readerFontSize)
        root.style.setProperty('--reader-font-weight', readerFontWeight)
        root.style.setProperty('--reader-line-height', readerLineHeight)
        root.style.setProperty('--reader-letter-spacing', readerLetterSpacing)

        const bootVars = {
            '--reader-font': font,
            '--reader-font-size': readerFontSize,
            '--reader-font-weight': readerFontWeight,
            '--reader-line-height': readerLineHeight,
            '--reader-letter-spacing': readerLetterSpacing,
            '--btn-pad-y': btnPadY,
            '--btn-pad-x': btnPadX,
            '--book-size': `${bookSize}rem`,
        }
        if (isCustom) {
            bootVars['--bg'] = t.bg
            bootVars['--text'] = t.fg
            bootVars['--menu-bg'] = t.menuBg
            bootVars['--menu-text'] = t.menuFg
            bootVars['--page-muted'] = t.pageMuted
            bootVars['--menu-muted'] = t.menuMuted
            bootVars['--border'] = `color-mix(in srgb, ${t.menuFg} 18%, transparent)`
            bootVars['--active-bg'] = t.menuActive
            bootVars['--accent-page'] = t.accent
            bootVars['--accent-menu'] = t.accentMenu
            bootVars['--ok-bg'] = t.ok
            bootVars['--ok-text'] = t.okText
            bootVars['--error-bg'] = t.error
            bootVars['--error-text'] = t.errorText
            bootVars['--sync-connected'] = t.syncConnected
            bootVars['--sync-online'] = t.syncOnline
            bootVars['--sync-offline'] = t.syncOffline
        }
        this.updateBootCache({
            theme: root.dataset.theme,
            themeColor: t.bg,
            uiFontSize: uiSize,
            vars: bootVars,
            hasCustomFont: Boolean(fontFace),
        })
        const setStepperVal = (id, val, def) => {
            const el = $(id)
            if (document.activeElement === el) return
            el.value = val === def ? '' : `${val}`
        }
        setStepperVal('#font-size-val', this.settings.fontSize, DEFAULT_SETTINGS.fontSize)
        setStepperVal('#ui-font-size-val', uiSize, DEFAULT_SETTINGS.uiFontSize)
        setStepperVal('#book-size-val', bookSize, DEFAULT_SETTINGS.bookSize)
        setStepperVal('#lh-val', this.settings.lineHeight, DEFAULT_SETTINGS.lineHeight)
        setStepperVal('#ls-val', this.settings.letterSpacing || 0, DEFAULT_SETTINGS.letterSpacing)
        document.querySelectorAll('#justify-picker [data-justify]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.justify === 'true') === Boolean(this.settings.justify))
        })
        document.querySelectorAll('#hyphen-picker [data-hyphen]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.hyphen === 'true') === Boolean(this.settings.hyphenate))
        })
        setStepperVal('#fw-val', this.settings.fontWeight || DEFAULT_SETTINGS.fontWeight, DEFAULT_SETTINGS.fontWeight)
        setStepperVal('#ps-val', this.settings.paragraphSpacing ?? DEFAULT_SETTINGS.paragraphSpacing, DEFAULT_SETTINGS.paragraphSpacing)
        setStepperVal('#mw-val', this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth, DEFAULT_SETTINGS.maxWidth)
        setStepperVal('#mh-val', this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight, DEFAULT_SETTINGS.maxHeight)
        setStepperVal('#middle-zone-val', this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth, DEFAULT_SETTINGS.middleZoneMaxWidth)
        setStepperVal('#top-zone-val', this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight, DEFAULT_SETTINGS.topZoneHeight)
        setStepperVal('#bottom-zone-val', this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight, DEFAULT_SETTINGS.bottomZoneHeight)
        this.updateZonePreviews(this.focusedSettingEl?.id || null)
        document.querySelectorAll('#columns-picker [data-columns]').forEach(btn => {
            btn.classList.toggle('active', parseInt(btn.dataset.columns, 10) === (this.settings.maxColumns || 2))
        })
        document.querySelectorAll('#anim-picker [data-anim]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.anim === 'true') === Boolean(this.settings.animated))
        })
        const menuAnim = this.settings.menuAnimated ?? true
        root.toggleAttribute('data-no-anim', !menuAnim)
        document.querySelectorAll('#menu-anim-picker [data-menu-anim]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.menuAnim === 'true') === Boolean(menuAnim))
        })
        document.querySelectorAll('#dark-img-picker [data-dark-img]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.darkImg === (this.settings.darkImages || 'normal'))
        })
        const margins = this.getMargins()
        const marginLocked = Boolean(this.settings.marginLock)
        document.querySelectorAll('#margin-lock-picker [data-margin-lock]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.marginLock === 'true') === marginLocked)
        })
        setStepperVal('#mt-val', margins.top, DEFAULT_SETTINGS.marginTop)
        setStepperVal('#mb-val', margins.bottom, DEFAULT_SETTINGS.marginBottom)
        setStepperVal('#ml-val', margins.left, DEFAULT_SETTINGS.marginLeft)
        setStepperVal('#mr-val', margins.right, DEFAULT_SETTINGS.marginRight)
        const fontSelect = $('#font-select')
        fontSelect.innerHTML = ''
        for (const [val, label] of [['serif', 'Serif'], ['sans', 'Sans'], ['mono', 'Mono']]) {
            const opt = document.createElement('option')
            opt.value = val
            opt.textContent = label
            fontSelect.append(opt)
        }
        const savedFonts = this.settings.customFonts || []
        let activeSavedId = null
        for (const f of savedFonts) {
            const opt = document.createElement('option')
            opt.value = `saved:${f.id}`
            opt.textContent = `${f.name} (${f.kind === 'css' ? 'Google' : 'File'})`
            if (this.settings.fontFamily === 'custom' && this.settings.customFontId && f.id === this.settings.customFontId) {
                activeSavedId = f.id
            }
            fontSelect.append(opt)
        }
        const activeSysFont = (this.settings.fontFamily === 'custom' && !activeSavedId && this.settings.customFontName)
            ? this.settings.customFontName : null
        const sysFont = activeSysFont || this.settings.lastSystemFont
        if (sysFont) {
            const opt = document.createElement('option')
            opt.value = `sys:${sysFont}`
            opt.textContent = `${sysFont} (System)`
            fontSelect.append(opt)
        }
        if (activeSysFont) {
            fontSelect.value = `sys:${activeSysFont}`
        } else if (activeSavedId) {
            fontSelect.value = `saved:${activeSavedId}`
        } else {
            fontSelect.value = ['serif', 'sans', 'mono'].includes(this.settings.fontFamily)
                ? this.settings.fontFamily : 'serif'
        }
        $('#saved-font-delete-btn').classList.toggle('hidden', !activeSavedId)
        document.querySelectorAll('#flow-picker [data-flow]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.flow === this.settings.flow)
        })
        document.querySelectorAll('#progress-mode-picker [data-show-progress]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.showProgress === 'true') === Boolean(this.settings.showProgress))
        })
        document.querySelectorAll('#library-progress-picker [data-lib-progress]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.libProgress === 'true') === Boolean(this.settings.showLibraryProgress))
        })
        document.querySelectorAll('#bookmark-progress-picker [data-bm-progress]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.bmProgress === 'true') === Boolean(this.settings.showBookmarkProgress))
        })
        const fsMode = this.settings.fullscreenMode || 'off'
        document.querySelectorAll('#fullscreen-mode-picker [data-fullscreen-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.fullscreenMode === fsMode)
        })
        document.querySelectorAll('#lock-height-picker [data-lock-height]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.lockHeight === 'true') === Boolean(this.settings.lockReaderHeight))
        })
        const wakeLockInput = $('#wake-lock-timeout')
        if (wakeLockInput && document.activeElement !== wakeLockInput) {
            wakeLockInput.value = this.settings.wakeLockTimeout == null ? '' : `${this.settings.wakeLockTimeout}`
        }
        const askStorage = this.settings.askPersistentStorage !== false
        document.querySelectorAll('#storage-prompt-picker [data-storage-prompt]').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.storagePrompt === 'true') === askStorage)
        })
        const maxPosInput = $('#max-pos-history')
        if (maxPosInput && document.activeElement !== maxPosInput) {
            maxPosInput.value = this.settings.maxPositionHistory == null ? '' : `${this.settings.maxPositionHistory}`
        }
        this.updateStorageStatusUI()
        const isRight = this.settings.menuSide === 'right'
        document.querySelectorAll('#menu-side-picker [data-menu-side]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.menuSide === (this.settings.menuSide || 'left'))
        })
        $('#toc-drawer').classList.toggle('right', isRight)
        $('#left-edge-zone').classList.toggle('right', isRight)
        const tocBtn = $('#toc-btn')
        const backBtn = $('#back-btn')
        const settingsBtn = $('#settings-btn')
        if (tocBtn && backBtn && settingsBtn) {
            if (isRight) settingsBtn.after(tocBtn)
            else backBtn.after(tocBtn)
        }
        requestAnimationFrame(() => this.updateAppBarLayout())
    }

    parseGoogleFontInput(raw) {
        const input = raw.trim()
        // 1. Extract a fonts.googleapis.com URL if pasted as URL, <link>, or @import
        const cssUrlMatch = input.match(/https:\/\/fonts\.googleapis\.com\/css2?\?[^"'\s)>]+/)
        if (cssUrlMatch) {
            const url = cssUrlMatch[0].replace(/&amp;/g, '&')
            const u = new URL(url)
            const fam = u.searchParams.get('family') || ''
            const name = decodeURIComponent(fam.split(':')[0].replace(/\+/g, ' ')).trim()
            return { name, cssUrl: url }
        }
        // 2. Extract from fonts.google.com/specimen/<Name>
        const specimenMatch = input.match(/fonts\.google\.com\/specimen\/([^/?#"'&\s]+)/)
        if (specimenMatch) {
            const name = decodeURIComponent(specimenMatch[1].replace(/\+/g, ' ')).trim()
            return { name, cssUrl: null }
        }
        // 3. Extract from CSS font-family: "Name", ...
        const ffMatch = input.match(/font-family\s*:\s*["']?([^;"',]+)/i)
        if (ffMatch) {
            return { name: ffMatch[1].trim(), cssUrl: null }
        }
        // 4. Plain font name
        return { name: input, cssUrl: null }
    }

    async loadGoogleFont() {
        const raw = ($('#custom-font-name').value || '').trim()
        if (!raw) {
            this.showToast('Enter a Google Font name, URL, or CSS snippet')
            return
        }
        const { name: parsedName, cssUrl } = this.parseGoogleFontInput(raw)
        if (!parsedName && !cssUrl) {
            this.showToast('Could not parse font name')
            return
        }
        try {
            this.showToast(`Downloading "${parsedName || 'font'}"…`)
            let res
            if (cssUrl) {
                res = await fetch(cssUrl)
            } else {
                const familyParam = encodeURIComponent(parsedName).replace(/%20/g, '+')
                res = await fetch(`https://fonts.googleapis.com/css2?family=${familyParam}:ital,wght@0,400;0,700;1,400&display=swap`)
                if (!res.ok) {
                    res = await fetch(`https://fonts.googleapis.com/css2?family=${familyParam}&display=swap`)
                }
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            let css = await res.text()

            // Extract canonical font-family name from the returned CSS if available
            const cssFamilyMatch = css.match(/font-family\s*:\s*['"]([^'"]+)['"]/)
            const finalName = cssFamilyMatch ? cssFamilyMatch[1] : parsedName

            // Download every font file URL and pack raw binary assets into an ERFB bundle (zero Base64)
            const urls = [...new Set([...css.matchAll(/url\((https:\/\/[^)]+)\)/g)].map(m => m[1]))]
            if (!urls.length) throw new Error('No font files found')
            const assets = []
            for (const url of urls) {
                const fontRes = await fetch(url)
                if (!fontRes.ok) continue
                const bytes = new Uint8Array(await fontRes.arrayBuffer())
                if (!bytes.byteLength) continue
                const rawMime = fontRes.headers.get('content-type')?.split(';')[0]?.trim() || ''
                const mimeType = (rawMime && rawMime !== 'application/octet-stream')
                    ? rawMime
                    : detectFontMime(bytes)
                const idx = assets.length
                assets.push({ bytes, mimeType })
                css = css.split(url).join(`__ERFB_${idx}__`)
            }
            if (!assets.length) throw new Error('Could not download font files')

            const bundleBytes = packFontBundle(css, assets)
            const bundleBlob = new Blob([bundleBytes], { type: FONT_BUNDLE_MIME })

            const existing = (this.settings.customFonts || []).filter(f => f.name !== finalName)
            const id = Date.now().toString(36)
            const saved = await this.sync?.saveAndSyncFont({
                id,
                name: finalName,
                kind: 'css',
                bytes: bundleBytes,
                blob: bundleBlob,
                mimeType: FONT_BUNDLE_MIME,
            })
            const entry = {
                id: saved?.id || id,
                name: finalName,
                kind: 'css',
                blobHash: saved?.blobHash || '',
                blobSize: bundleBytes.byteLength,
            }
            await this.updateSettings({
                fontFamily: 'custom',
                customFontId: entry.id,
                customFontName: finalName,
                customFonts: [...existing, entry],
            })
            $('#custom-font-name').value = finalName
            this.showToast(`Saved "${finalName}" offline`)
        } catch (err) {
            console.error(err)
            this.showToast(`Could not load "${parsedName || 'font'}" from Google Fonts`)
        }
    }

    getMargins() {
        return {
            top: this.settings.marginTop ?? DEFAULT_SETTINGS.marginTop,
            bottom: this.settings.marginBottom ?? DEFAULT_SETTINGS.marginBottom,
            left: this.settings.marginLeft ?? DEFAULT_SETTINGS.marginLeft,
            right: this.settings.marginRight ?? DEFAULT_SETTINGS.marginRight,
        }
    }

    applyRendererLayout() {
        if (!this.view?.renderer) return
        const { top, bottom, left, right } = this.getMargins()
        const mw = this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth
        const mh = this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight
        const cols = this.settings.maxColumns || DEFAULT_SETTINGS.maxColumns
        const baseGap = cols > 1 ? Math.min(left, right) : 0
        const padLeft = Math.max(0, left - baseGap / 2)
        const padRight = Math.max(0, right - baseGap / 2)

        const container = $('#reader-container')
        if (container) {
            const refHeight = (this.settings?.lockReaderHeight && this.lockedReaderHeight)
                ? this.lockedReaderHeight
                : window.innerHeight
            container.style.paddingTop = `${Math.round(refHeight * top / 100)}px`
            container.style.paddingBottom = `${Math.round(refHeight * bottom / 100)}px`
            container.style.paddingLeft = `${padLeft}%`
            container.style.paddingRight = `${padRight}%`
        }

        this.view.renderer.setAttribute('flow', this.settings.flow)
        this.view.renderer.setAttribute('gap', `${baseGap}%`)
        this.view.renderer.setAttribute('margin', '0px')
        this.view.renderer.setAttribute('max-inline-size', `${mw}px`)
        this.view.renderer.setAttribute('max-block-size', `${mh}px`)
        this.view.renderer.setAttribute('max-column-count', `${cols}`)
        if (this.settings.animated) this.view.renderer.setAttribute('animated', '')
        else this.view.renderer.removeAttribute('animated')
    }

    async updateSettings(patch) {
        this.settings = { ...this.settings, ...patch }
        await saveSettings(this.settings)
        this.sync?.notifyLocalReaderSettingsChanged(this.settings)
        await this.resolveActiveCustomFont()
        this.applyThemeUI()
        const marginChanged = patch.marginTop !== undefined || patch.marginBottom !== undefined
            || patch.marginLeft !== undefined || patch.marginRight !== undefined
        if ((marginChanged || patch.maxWidth !== undefined || patch.maxHeight !== undefined) && this.currentBookId) {
            this.setToolbarsVisible(false)
            $('#reader-header')?.classList.remove('hover-show')
            $('#reader-footer')?.classList.remove('hover-show', 'revealed')
        }
        if (this.view?.renderer) {
            this.view.renderer.setStyles?.(this.getActiveReaderCSS())
            if (patch.flow !== undefined || marginChanged
                || patch.maxWidth !== undefined || patch.maxHeight !== undefined
                || patch.maxColumns !== undefined || patch.animated !== undefined) {
                this.applyRendererLayout()
            }
        }
    }

    async importFile(file, openAfter = false) {
        try {
            this.showToast(`Importing ${file.name}…`)
            // Parse metadata & cover directly via makeBook
            const book = await makeBook(file)
            const title = formatLanguageMap(book.metadata?.title) || file.name.replace(/\.[^.]+$/, '')
            const author = formatContributor(book.metadata?.author) || ''
            let coverBlob = null
            try {
                const extracted = await extractCoverBlob(book)
                if (extracted && extracted.size > 0) {
                    coverBlob = extracted
                }
            } catch { /* ignore missing cover */ }
            book.destroy?.()

            const meta = await this.sync.prepareNewBookMetadata(file, coverBlob)
            if (meta.coverHash) {
                this.availableCoverHashes.add(meta.coverHash)
                await this.ensureCoverObjectUrl(meta.coverHash)
            }
            const id = meta.contentHash
            const existing = await getBook(id)
            const now = Date.now()
            await saveBookFile(id, file)

            if (existing) {
                const cancelDeleteState = isBookGloballyDeleted(existing)
                    ? normalizeDeleteState({
                        ...existing.deleteState,
                        cancelledAt: Math.max(now, (existing.deleteState?.proposedAt || 0) + 1),
                    })
                    : null
                const nextTitle = existing.title || title
                const nextAuthor = existing.author || author
                const nextFileName = file.name || existing.fileName
                const metaChanged = nextTitle !== existing.title
                    || nextAuthor !== existing.author
                    || nextFileName !== existing.fileName
                const deviceId = this.sync?.deviceId || 'local'
                const nextCoverHash = existing.coverHash || meta.coverHash
                await this.sync.saveImportedBook({
                    contentHash: id,
                    meta: {
                        title: nextTitle,
                        author: nextAuthor,
                        fileName: nextFileName,
                        fileSize: meta.fileSize,
                        mimeType: meta.mimeType,
                        addedAt: existing.addedAt || now,
                    },
                    metaHlc: metaChanged ? hlcTick(existing.metaHlc, deviceId, now) : existing.metaHlc,
                    coverHash: nextCoverHash,
                    coverHlc: existing.coverHash
                        ? existing.coverHlc
                        : (meta.coverHash ? hlcTick(existing.coverHlc, deviceId, now) : undefined),
                    cancelDeleteState,
                    localPatch: {
                        importVersion: IMPORT_VERSION,
                        hasFile: true,
                        hiddenLocally: false,
                        lastOpenedAt: now,
                    },
                })
                this.sync.broadcastAvailableFiles().catch(() => {})
            } else {
                await this.sync.saveImportedBook({
                    contentHash: id,
                    meta: {
                        title,
                        author,
                        fileName: file.name,
                        fileSize: meta.fileSize,
                        mimeType: meta.mimeType,
                        addedAt: now,
                    },
                    metaHlc: meta.metaHlc,
                    coverHash: meta.coverHash,
                    coverHlc: meta.coverHash ? meta.coverHlc : undefined,
                    localPatch: {
                        importVersion: IMPORT_VERSION,
                        hasFile: true,
                        hiddenLocally: false,
                        lastOpenedAt: now,
                    },
                })
                this.sync.broadcastAvailableFiles().catch(() => {})
            }

            await this.renderLibrary()
            this.showToast(existing ? `Downloaded/linked "${title}"` : `Added "${title}"`)
            if (openAfter) {
                await this.openBook(id)
            }
        } catch (err) {
            console.error(err)
            this.showToast(`Could not open ${file.name}`)
        }
    }

    async refreshAvailableCovers(books = null) {
        const hashes = await getAllCoverBlobHashes()
        this.availableCoverHashes = new Set(hashes)
        this.coverHashesLoaded = true

        for (const [hash, url] of this.coverObjectUrlMap) {
            if (!this.availableCoverHashes.has(hash)) {
                URL.revokeObjectURL(url)
                this.coverObjectUrlMap.delete(hash)
            }
        }

        if (!navigator.serviceWorker?.controller && Array.isArray(books)) {
            for (const b of books) {
                if (!b?.coverHash || !this.availableCoverHashes.has(b.coverHash)) continue
                if (this.coverObjectUrlMap.has(b.coverHash)) continue
                const blob = await getCoverBlob(b.coverHash)
                if (blob) {
                    this.coverObjectUrlMap.set(b.coverHash, URL.createObjectURL(blob))
                }
            }
        }
    }

    async ensureCoverObjectUrl(coverHash) {
        if (!coverHash) return
        if (!this.coverHashesLoaded) {
            await this.refreshAvailableCovers()
        }
        if (navigator.serviceWorker?.controller) return
        if (this.coverObjectUrlMap.has(coverHash)) return
        const blob = await getCoverBlob(coverHash)
        if (blob) {
            this.availableCoverHashes.add(coverHash)
            this.coverObjectUrlMap.set(coverHash, URL.createObjectURL(blob))
        }
    }

    getBookCoverSrc(book) {
        if (!book?.coverHash) return null
        if (this.coverHashesLoaded && !this.availableCoverHashes.has(book.coverHash)) {
            return null
        }
        if (navigator.serviceWorker?.controller) {
            return `./covers/${encodeURIComponent(book.coverHash)}`
        }
        return this.coverObjectUrlMap.get(book.coverHash) || null
    }

    createBookCard(book) {
        const card = document.createElement('article')
        card.className = 'book-card'
        card.dataset.bookId = book.id
        card._book = book

        let longPressTimer = null
        let longPressed = false
        let pressX = 0
        let pressY = 0

        card.addEventListener('contextmenu', e => {
            e.preventDefault()
            this.openContextMenu(card._book, e.clientX, e.clientY)
        })

        card.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return
            longPressed = false
            pressX = e.touches[0].clientX
            pressY = e.touches[0].clientY
            longPressTimer = setTimeout(() => {
                longPressed = true
                this.openContextMenu(card._book, pressX, pressY)
            }, 550)
        }, { passive: true })

        card.addEventListener('touchmove', e => {
            if (!longPressTimer || e.touches.length !== 1) return
            if (Math.hypot(e.touches[0].clientX - pressX, e.touches[0].clientY - pressY) > 10) {
                clearTimeout(longPressTimer)
                longPressTimer = null
            }
        }, { passive: true })

        const cancelLongPress = () => {
            if (longPressTimer) {
                clearTimeout(longPressTimer)
                longPressTimer = null
            }
        }
        card.addEventListener('touchend', cancelLongPress, { passive: true })
        card.addEventListener('touchcancel', cancelLongPress, { passive: true })

        card.addEventListener('click', () => {
            if (longPressed) {
                longPressed = false
                return
            }
            const current = card._book
            const isRemoteOnly = !current.hasFile
            if (isRemoteOnly) {
                this.openDownloadDialog(current)
            } else {
                this.openBook(current.id)
            }
        })

        const coverWrap = document.createElement('div')
        coverWrap.className = 'book-cover-wrap'

        const info = document.createElement('div')
        info.className = 'book-info'
        info.innerHTML = `
            <div class="book-title"></div>
            <div class="book-meta">
                <span class="book-author"></span>
                <span class="book-pct"></span>
            </div>
        `

        card.append(coverWrap, info)
        return card
    }

    updateBookCard(card, book) {
        card._book = book
        const isRemoteOnly = !book.hasFile
        const isGloballyDeleted = isBookGloballyDeleted(book)
        card.classList.toggle('remote-only', isRemoteOnly)
        card.classList.toggle('locally-deleted', Boolean(book.hiddenLocally))
        card.classList.toggle('globally-deleted', isGloballyDeleted)

        const coverWrap = card.querySelector('.book-cover-wrap')
        const coverSrc = this.getBookCoverSrc(book)
        const existingImg = coverWrap.querySelector('img')
        const existingFb = coverWrap.querySelector('.book-cover-fallback')

        if (coverSrc) {
            if (!existingImg || existingImg.dataset.coverSrc !== coverSrc) {
                existingImg?.remove()
                existingFb?.remove()
                const img = document.createElement('img')
                img.dataset.coverSrc = coverSrc
                img.src = coverSrc
                img.alt = book.title
                img.onerror = () => {
                    img.remove()
                    if (coverWrap.querySelector('.book-cover-fallback')) return
                    const fb = document.createElement('div')
                    fb.className = 'book-cover-fallback'
                    fb.innerHTML = `<div class="fallback-title"></div><div class="fallback-author"></div>`
                    fb.querySelector('.fallback-title').textContent = card._book.title
                    fb.querySelector('.fallback-author').textContent = card._book.author
                    coverWrap.prepend(fb)
                }
                coverWrap.prepend(img)
            } else if (existingImg.alt !== book.title) {
                existingImg.alt = book.title
            }
        } else {
            existingImg?.remove()
            let fb = existingFb
            if (!fb) {
                fb = document.createElement('div')
                fb.className = 'book-cover-fallback'
                fb.innerHTML = `
                    <div class="fallback-title"></div>
                    <div class="fallback-author"></div>
                `
                coverWrap.prepend(fb)
            }
            fb.querySelector('.fallback-title').textContent = book.title
            fb.querySelector('.fallback-author').textContent = book.author
        }

        const pct = Math.round((book.progressFraction || 0) * 100)
        let bar = coverWrap.querySelector('.book-progress-bar')
        if (this.settings.showLibraryProgress && pct > 0) {
            if (!bar) {
                bar = document.createElement('div')
                bar.className = 'book-progress-bar'
                bar.innerHTML = `<div class="book-progress-fill"></div>`
                coverWrap.append(bar)
            }
            bar.querySelector('.book-progress-fill').style.width = `${pct}%`
        } else {
            bar?.remove()
        }

        let completedBadge = coverWrap.querySelector('.book-completed-badge')
        if (book.completed) {
            if (!completedBadge) {
                completedBadge = document.createElement('div')
                completedBadge.className = 'book-completed-badge'
                completedBadge.title = 'Completed'
                completedBadge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>`
                coverWrap.append(completedBadge)
            }
        } else {
            completedBadge?.remove()
        }

        let delBadge = coverWrap.querySelector('.book-deleted-badge')
        if (isGloballyDeleted || book.hiddenLocally) {
            if (!delBadge) {
                delBadge = document.createElement('button')
                delBadge.type = 'button'
                delBadge.addEventListener('click', async e => {
                    e.stopPropagation()
                    await this.showDeleteStatus(card._book)
                })
                coverWrap.append(delBadge)
            }
            delBadge.className = 'book-deleted-badge'
            delBadge.textContent = isGloballyDeleted ? 'Deleted' : 'Deleted (local)'
            delBadge.title = isGloballyDeleted
                ? 'Click to see which devices have acked deletion · Right-click to undelete'
                : 'Deleted locally (available on another device) · Right-click to undelete'
        } else {
            delBadge?.remove()
        }

        let dlBadge = coverWrap.querySelector('.book-remote-badge')
        if (isRemoteOnly) {
            if (!dlBadge) {
                dlBadge = document.createElement('div')
                dlBadge.className = 'book-remote-badge'
                dlBadge.title = 'On another device — click to download'
                dlBadge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14"/></svg>`
                coverWrap.append(dlBadge)
            }
        } else {
            dlBadge?.remove()
        }

        const info = card.querySelector('.book-info')
        info.querySelector('.book-title').textContent = book.title
        info.querySelector('.book-author').textContent = book.author || 'Unknown'
        const pctEl = info.querySelector('.book-pct')
        pctEl.textContent = this.settings.showLibraryProgress ? `${pct}%` : ''
        pctEl.classList.toggle('hidden', !this.settings.showLibraryProgress)
    }

    async renderLibrary() {
        $('#deleted-filter-banner')?.classList.toggle('hidden', !this.showDeletedBooks)

        const books = this.showDeletedBooks
            ? (await getAllBookRecords()).filter(b =>
                !b.hiddenLocally
                || isBookGloballyDeleted(b)
                || this.sync?.isBookAvailableOnAnyPeer(b.contentHash)
            )
            : await getAllBooks()
        const grid = $('#book-grid')
        const empty = $('#empty-state')

        await this.refreshAvailableCovers(books)

        if (!books.length) {
            grid.innerHTML = ''
            empty.classList.remove('hidden')
            return
        }
        empty.classList.add('hidden')

        const existingCards = new Map()
        for (const el of grid.children) {
            if (el.dataset?.bookId) existingCards.set(el.dataset.bookId, el)
        }

        const nextIds = new Set(books.map(b => b.id))
        for (const [id, el] of existingCards) {
            if (!nextIds.has(id)) {
                el.remove()
                existingCards.delete(id)
            }
        }

        for (let i = 0; i < books.length; i++) {
            const book = books[i]
            let card = existingCards.get(book.id)
            if (!card) card = this.createBookCard(book)
            this.updateBookCard(card, book)
            if (grid.children[i] !== card) {
                grid.insertBefore(card, grid.children[i] || null)
            }
        }
    }

    openAppModal({ mode = 'alert', title = '', message = '', defaultValue = '', okLabel = 'OK', cancelLabel = 'Cancel', altLabel = '', danger = false } = {}) {
        const dialog = $('#app-modal-dialog')
        const titleEl = $('#app-modal-title')
        const msgEl = $('#app-modal-message')
        const inputEl = $('#app-modal-input')
        const cancelBtn = $('#app-modal-cancel-btn')
        const altBtn = $('#app-modal-alt-btn')
        const okBtn = $('#app-modal-ok-btn')

        if (title) {
            titleEl.textContent = title
            titleEl.classList.remove('hidden')
        } else {
            titleEl.textContent = ''
            titleEl.classList.add('hidden')
        }
        msgEl.textContent = message || ''

        const isPrompt = mode === 'prompt'
        const isChoice = mode === 'choice'
        const hasCancel = mode === 'confirm' || isPrompt || isChoice
        inputEl.classList.toggle('hidden', !isPrompt)
        inputEl.value = isPrompt ? String(defaultValue ?? '') : ''
        cancelBtn.classList.toggle('hidden', !hasCancel)
        cancelBtn.textContent = cancelLabel
        altBtn.classList.toggle('hidden', !altLabel)
        altBtn.textContent = altLabel || ''
        okBtn.textContent = okLabel
        okBtn.classList.toggle('btn-small', Boolean(danger))
        okBtn.classList.toggle('btn-danger', Boolean(danger))
        okBtn.classList.toggle('btn-primary', !danger)

        return new Promise(resolve => {
            let settled = false
            const finish = val => {
                if (settled) return
                settled = true
                okBtn.removeEventListener('click', onOk)
                altBtn.removeEventListener('click', onAlt)
                cancelBtn.removeEventListener('click', onCancel)
                dialog.removeEventListener('cancel', onDialogCancel)
                dialog.removeEventListener('click', onBackdropClick)
                inputEl.removeEventListener('keydown', onInputKeydown)
                if (dialog.open) dialog.close()
                resolve(val)
            }
            const onOk = () => finish(isPrompt ? inputEl.value : (isChoice ? 'ok' : (mode === 'confirm' ? true : undefined)))
            const onAlt = () => finish('alt')
            const onCancel = () => finish(isPrompt || isChoice ? null : (mode === 'confirm' ? false : undefined))
            const onDialogCancel = e => {
                e.preventDefault()
                onCancel()
            }
            const onBackdropClick = e => {
                if (e.target === dialog) onCancel()
            }
            const onInputKeydown = e => {
                if (e.key === 'Enter') {
                    e.preventDefault()
                    onOk()
                }
            }

            okBtn.addEventListener('click', onOk)
            altBtn.addEventListener('click', onAlt)
            cancelBtn.addEventListener('click', onCancel)
            dialog.addEventListener('cancel', onDialogCancel)
            dialog.addEventListener('click', onBackdropClick)
            inputEl.addEventListener('keydown', onInputKeydown)

            dialog.showModal()
            if (isPrompt) {
                inputEl.focus()
                inputEl.select()
            } else {
                okBtn.focus()
            }
        })
    }

    showAlert(message, opts = {}) {
        return this.openAppModal({ mode: 'alert', message, ...opts })
    }

    showConfirm(message, opts = {}) {
        return this.openAppModal({ mode: 'confirm', message, ...opts })
    }

    showPrompt(message, defaultValue = '', opts = {}) {
        return this.openAppModal({ mode: 'prompt', message, defaultValue, okLabel: 'Save', ...opts })
    }

    async showDeleteStatus(book) {
        const isGloballyDeleted = isBookGloballyDeleted(book)
        if (!isGloballyDeleted) {
            await this.showAlert(`"${book.title}" is only deleted locally on this device.\n\nRight-click → Undelete to restore it.`, { title: 'Delete Status' })
            return
        }
        const myId = this.sync?.deviceId || ''
        const peers = await getAllPeers(myId)
        const ds = book.deleteState || {}
        const proposerId = ds.proposedBy || ''
        const ackSet = new Set(ds.ackedBy || [])
        const allDevices = [
            ...(myId ? [{ id: myId, name: `${this.sync.deviceName} (this device)` }] : []),
            ...peers.map(p => ({ id: p.deviceId, name: p.name || 'Paired Device' })),
        ]
        const acked = []
        const waiting = []
        for (const d of allDevices) {
            if (d.id === proposerId || ackSet.has(d.id)) {
                acked.push(`✓ ${d.name}`)
            } else {
                waiting.push(`○ ${d.name}`)
            }
        }
        const lines = [
            `Delete status for "${book.title}"`,
            '',
            `Acked (${acked.length}/${allDevices.length}):`,
            ...(acked.length ? acked : ['(none)']),
        ]
        if (waiting.length) {
            lines.push('', `Waiting on (${waiting.length}):`, ...waiting)
        }
        await this.showAlert(lines.join('\n'), { title: 'Delete Status' })
    }

    async openBook(id, { updateHash = true } = {}) {
        const record = await getBook(id)
        if (!record) return
        const fileBlob = record.hasFile ? await getBookFile(record.id) : null
        if (!record.hasFile || !fileBlob) {
            this.openDownloadDialog(record)
            return
        }

        this.currentBookId = id
        this.resetWakeLockTimer()
        this.requestReaderFullscreen()
        this.lockedReaderHeight = 0
        this.lockedReaderWidth = 0
        this.updateReaderHeightLock()
        this.currentCfi = record.lastCfi || null
        this.currentTopLineCfi = record.lastTopLineCfi || null
        this.lastSavedCfi = record.lastCfi || null
        this.isRestoringLocation = true
        this.isProgrammaticNavigation = false
        this.suppressRelocateUntil = 0
        this.lastRestoredPosition = null
        this.currentBookmarks = await getBookmarksForBook(record.contentHash || record.id)
        this.renderBookmarks()
        this.renderPositions(record)
        this.updateBookmarkButton()
        $('#search-results').innerHTML = ''
        $('#search-input').value = ''
        if (updateHash && this.getBookIdFromHash() !== id) {
            location.hash = `#/book/${encodeURIComponent(id)}`
        }
        await updateLocalBook(id, { lastOpenedAt: Date.now() })

        $('#library-view').classList.remove('active')
        $('#reader-view').classList.add('active')
        this.setToolbarsVisible(false)

        const container = $('#reader-container')
        container.innerHTML = ''
        const view = document.createElement('foliate-view')
        container.append(view)
        this.view = view

        const file = fileBlob instanceof File
            ? fileBlob
            : new File([fileBlob], record.fileName || 'book.epub')

        await view.open(file)

        this.activeDeviceAnnotations.clear()
        view.addEventListener('load', e => this.onSectionLoad(e))
        view.addEventListener('relocate', e => this.onRelocate(e))
        view.addEventListener('link', () => this.recordJumpPosition('link'))
        view.addEventListener('draw-annotation', e => {
            const { draw, annotation } = e.detail
            draw(Overlayer.highlight, { color: annotation.color || DEVICE_POSITION_COLORS[0] })
        })
        view.addEventListener('create-overlay', () => {
            this.refreshDevicePositionHighlights()
        })

        this.applyRendererLayout()
        view.renderer.setStyles?.(this.getActiveReaderCSS())

        // Restore last reading position or start at beginning
        const initLocation = record.lastTopLineCfi || record.lastCfi
        if (initLocation) {
            await view.init({ lastLocation: initLocation })
        } else {
            await view.init({})
        }
        this.isRestoringLocation = false
        this.suppressRelocateUntil = Date.now() + 500
        this.refreshDevicePositionHighlights(record)

        // If the book was synced from another device while closed, offer a quick Undo toast
        if (record.activeSource?.type === 'synced' && !record.syncNoticeShownAt) {
            const prevSnap = record.positionHistory?.[0]
            const srcDev = record.activeSource.deviceId ? await getDeviceRecord(record.activeSource.deviceId) : null
            const dev = srcDev?.name || record.activeSource.deviceName || 'another device'
            const when = record.activeSource.remoteUpdatedAt ? formatRelativeTime(record.activeSource.remoteUpdatedAt) : ''
            const msg = when ? `Synced from ${dev} · ${when}` : `Synced from ${dev}`
            await updateLocalBook(id, { syncNoticeShownAt: Date.now() })
            if (prevSnap?.cfi) {
                this.showToast(msg, {
                    actionLabel: 'Undo',
                    onAction: () => this.restoreToPosition(id, prevSnap),
                    dismissOnClick: true,
                })
            } else {
                this.showToast(msg, { dismissOnClick: true })
            }
        }

        const { book } = view
        const title = record.title || formatLanguageMap(book.metadata?.title) || 'Untitled'
        const author = record.author || formatContributor(book.metadata?.author) || ''

        document.title = title
        $('#reader-title').textContent = title
        $('#drawer-title').textContent = title
        $('#drawer-author').textContent = author
        requestAnimationFrame(() => this.updateAppBarLayout())

        const drawerCover = $('#drawer-cover')
        await this.ensureCoverObjectUrl(record.coverHash)
        const coverSrc = this.getBookCoverSrc(record)
        if (!coverSrc && (record.importVersion || 0) < IMPORT_VERSION) {
            extractCoverBlob(book).then(async blob => {
                if (!blob || blob.size === 0) {
                    await updateLocalBook(id, { importVersion: IMPORT_VERSION })
                    return
                }
                const compressed = await compressCoverForSync(blob)
                const coverHash = compressed?.hash || null
                if (coverHash && compressed?.blob) {
                    await saveCoverBlob(coverHash, compressed.blob, compressed.mimeType)
                    this.availableCoverHashes.add(coverHash)
                    await this.ensureCoverObjectUrl(coverHash)
                    await this.sync.setBookCover(id, coverHash)
                }
                const updated = await updateLocalBook(id, { importVersion: IMPORT_VERSION })
                if (this.currentBookId === id) {
                    const nextSrc = this.getBookCoverSrc(updated || { ...record, coverHash })
                    if (nextSrc) drawerCover.src = nextSrc
                }
            }).catch(() => {})
        }
        if (coverSrc) {
            drawerCover.src = coverSrc
        } else {
            drawerCover.removeAttribute('src')
        }

        $('#progress-slider').dir = book.dir || 'ltr'

        // TOC
        const tocContainer = $('#toc-view')
        tocContainer.innerHTML = ''
        if (book.toc?.length) {
            this.tocView = createTOCView(book.toc, href => {
                this.view.goTo(href).catch(err => {
                    console.error(err)
                    this.showToast('Could not jump to section')
                })
                this.closeModals()
            })
            tocContainer.append(this.tocView.element)
        } else {
            tocContainer.innerHTML = '<p style="padding:12px;color:var(--menu-muted)">No table of contents.</p>'
        }
    }

    onSectionLoad({ detail: { doc } }) {
        doc.addEventListener('keydown', e => {
            this.resetWakeLockTimer()
            this.handleKeydown(e)
        })
        doc.addEventListener('pointerdown', () => {
            this.resetWakeLockTimer()
            if (this._toastDismissOnClick) this.dismissToast()
            this.clearHoverToolbars?.()
        }, { capture: true, passive: true })
        doc.addEventListener('wheel', () => {
            this.resetWakeLockTimer()
        }, { capture: true, passive: true })
        doc.addEventListener('pointerenter', e => {
            if (e.pointerType === 'mouse') this.clearHoverToolbars?.()
        }, { passive: true })

        // Touch swipe & tap-zone navigation inside the book document
        let touchStartX = 0
        let touchStartY = 0
        let touchStartViewportX = 0
        let touchStartTime = 0
        let touchMoved = false

        doc.addEventListener('touchstart', e => {
            this.resetWakeLockTimer()
            touchMoved = false
            if (e.touches.length !== 1) return
            touchStartX = e.touches[0].screenX
            touchStartY = e.touches[0].screenY
            const rect = doc.defaultView?.frameElement?.getBoundingClientRect()
            touchStartViewportX = rect ? rect.left + e.touches[0].clientX : e.touches[0].clientX
            touchStartTime = Date.now()
        }, { capture: true, passive: true })

        doc.addEventListener('touchmove', () => {
            touchMoved = true
        }, { capture: true, passive: true })

        doc.addEventListener('touchend', e => {
            if (!touchMoved && e.changedTouches.length === 1) {
                // Pure tap: foliate-js never scrolled, so skip its touchend snap(0, 0)
                e.stopImmediatePropagation()
                return
            }
            if (e.changedTouches.length !== 1) return
            const dx = e.changedTouches[0].screenX - touchStartX
            const dy = e.changedTouches[0].screenY - touchStartY
            const dt = Date.now() - touchStartTime

            // Swipe from menu edge opens the drawer
            const isRight = this.settings.menuSide === 'right'
            if (!isRight && touchStartViewportX < 28 && dx > 40 && Math.abs(dx) > Math.abs(dy) * 1.2 && dt < 500) {
                this.openDrawer()
                return
            }
            if (isRight && touchStartViewportX > window.innerWidth - 28 && dx < -40 && Math.abs(dx) > Math.abs(dy) * 1.2 && dt < 500) {
                this.openDrawer()
                return
            }
        }, { capture: true, passive: true })

        doc.addEventListener('click', e => {
            if (e.target.closest('a, button, input, video, audio')) return
            const sel = doc.getSelection?.()
            if (sel && sel.toString().trim().length > 0) return

            const rect = doc.defaultView?.frameElement?.getBoundingClientRect()
            const viewportX = rect ? rect.left + e.clientX : e.clientX
            const viewportY = rect ? rect.top + e.clientY : e.clientY
            this.handleReaderClick(viewportX, viewportY)
        })
    }

    getMiddleZoneWidth() {
        const fontSize = this.settings.fontSize || DEFAULT_SETTINGS.fontSize
        const maxMiddleEm = this.settings.middleZoneMaxWidth ?? DEFAULT_SETTINGS.middleZoneMaxWidth
        return Math.min(window.innerWidth * 0.5, maxMiddleEm * fontSize)
    }

    updateZonePreviews(focusedId) {
        const show = focusedId === 'middle-zone-setting'
            || focusedId === 'top-zone-setting'
            || focusedId === 'bottom-zone-setting'
        const topZone = this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight
        const bottomZone = this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight

        const midEl = $('#middle-zone-preview')
        if (midEl) {
            const width = show ? this.getMiddleZoneWidth() : 0
            if (width > 0) {
                midEl.style.width = `${width}px`
                midEl.style.top = `${topZone}px`
                midEl.style.bottom = `${bottomZone}px`
                midEl.classList.add('show')
            } else {
                midEl.classList.remove('show')
            }
        }

        const topEl = $('#top-zone-preview')
        if (topEl) {
            if (show && topZone > 0) {
                topEl.style.height = `${topZone}px`
                topEl.classList.add('show')
            } else {
                topEl.classList.remove('show')
            }
        }

        const bottomEl = $('#bottom-zone-preview')
        if (bottomEl) {
            if (show && bottomZone > 0) {
                bottomEl.style.height = `${bottomZone}px`
                bottomEl.classList.add('show')
            } else {
                bottomEl.classList.remove('show')
            }
        }
    }

    handleReaderClick(viewportX, viewportY) {
        const bottomZone = this.settings.bottomZoneHeight ?? DEFAULT_SETTINGS.bottomZoneHeight
        if (bottomZone > 0 && viewportY > window.innerHeight - bottomZone) {
            return
        }
        this.requestReaderFullscreen()
        const topZone = this.settings.topZoneHeight ?? DEFAULT_SETTINGS.topZoneHeight
        if (topZone > 0 && viewportY < topZone) {
            this.setToolbarsVisible(!this.toolbarsVisible)
            return
        }
        const halfMiddle = this.getMiddleZoneWidth() / 2
        const centerX = window.innerWidth / 2
        if (viewportX < centerX - halfMiddle) {
            this.view.goLeft()
        } else if (viewportX > centerX + halfMiddle) {
            this.view.goRight()
        } else {
            this.setToolbarsVisible(!this.toolbarsVisible)
        }
    }

    onRelocate({ detail }) {
        const { fraction, location, tocItem, pageItem, cfi } = detail
        this.currentCfi = cfi || null
        this.currentTopLineCfi = this.getTopLineCfi(detail)
        this.currentChapter = tocItem?.label || ''
        this.currentFraction = fraction || 0
        this.updateBookmarkButton()
        const pct = percentFormat.format(fraction || 0)
        const loc = pageItem
            ? `Page ${pageItem.label}`
            : location?.current ? `Loc ${location.current} / ${location.total}` : ''

        $('#progress-slider').value = fraction || 0
        $('#progress-percent').textContent = pct
        $('#progress-loc').textContent = loc
        $('#reader-chapter').textContent = tocItem?.label || ''

        if (tocItem?.href) this.tocView?.setCurrentHref?.(tocItem.href)

        if (this.currentBookId) {
            const bookId = this.currentBookId
            const atEnd = (fraction || 0) >= 0.99
                || (location?.total > 0 && location?.current >= location.total)

            if (this.isRestoringLocation || this.isProgrammaticNavigation || Date.now() < this.suppressRelocateUntil) {
                // Initial restore or programmatic sync jump: foliate-js may snap the
                // CFI to a different page range on different screen/font sizes, so
                // never treat this relocate as user navigation.
                this.lastSavedCfi = cfi || this.lastSavedCfi
                return
            }

            if (cfi && cfi !== this.lastSavedCfi) {
                this.lastSavedCfi = cfi
                this.lastRestoredPosition = null
                const topLineCfi = this.currentTopLineCfi || this.getTopLineCfi(detail)
                const deviceId = this.sync?.deviceId || 'local'
                const now = Date.now()
                ;(async () => {
                    const existing = await getBook(bookId)
                    if (!existing) return
                    const contentHash = existing.contentHash || existing.id
                    const allPos = await getPositionsForBook(contentHash)
                    const { position, bookPatch } = buildLocalNavigationUpdate(existing, allPos, {
                        deviceId,
                        cfi,
                        topLineCfi,
                        fraction: fraction || 0,
                        chapter: tocItem?.label || '',
                        locationLabel: loc,
                        atEnd,
                        now,
                    })
                    await this.sync.saveLocalPosition(position)
                    if (bookPatch.completed) {
                        await this.sync.setBookCompleted(contentHash, true)
                    }
                    const updated = await updateLocalBook(bookId, bookPatch)
                    if (updated && this.lastDrawerTab === 'positions') {
                        this.renderPositions(updated)
                    }
                })().catch(err => {
                    console.warn('Could not save position:', err)
                    this.showToast('Could not save reading position')
                })
            }
        }
    }

    getVisiblePageBounds() {
        const r = this.view?.renderer
        if (!r || typeof r.start !== 'number' || typeof r.end !== 'number') return null
        if (r.scrolled) {
            return { axis: r.vertical ? 'x' : 'y', min: r.start, max: r.end }
        }
        const size = r.rtl ? -r.size : r.size
        const a = r.start - size
        const b = r.end - size
        return { axis: r.vertical ? 'y' : 'x', min: Math.min(a, b), max: Math.max(a, b) }
    }

    getTopLineCfi(detail) {
        if (!this.view || !detail?.range) return null
        try {
            const lineRange = extractFirstVisibleLineRange(detail.range, this.getVisiblePageBounds())
            if (!lineRange) return null
            const doc = detail.range.commonAncestorContainer?.ownerDocument || detail.range.commonAncestorContainer
            const content = this.view.renderer?.getContents?.()?.find(x => x.doc === doc)
            const index = content?.index ?? detail.section?.current
            if (index == null) return null
            return this.view.getCFI(index, lineRange) || null
        } catch {
            return null
        }
    }

    async refreshDevicePositionHighlights(bookRecord = null) {
        if (!this.view || !this.currentBookId) return
        const myId = this.sync?.deviceId
        if (!myId) return
        const book = bookRecord || await getBook(this.currentBookId)
        if (!book || this.currentBookId !== book.id || !this.view) return

        const contentHash = book.contentHash || book.id
        const [allDevices, peers, positions] = await Promise.all([
            getAllDeviceRecords(),
            getAllPeers(myId),
            getPositionsForBook(contentHash),
        ])
        const deviceMap = new Map(allDevices.map(d => [d.deviceId, d]))
        const pairedIds = new Set(peers.map(p => p.deviceId))
        const colorMap = getDeviceColorMap(positions.map(p => p.deviceId), deviceMap)
        const desired = new Map()
        for (const st of positions) {
            if (!st?.topLineCfi || st.deviceId === myId || !pairedIds.has(st.deviceId)) continue
            desired.set(st.deviceId, {
                value: st.topLineCfi,
                color: colorMap.get(st.deviceId) || DEVICE_POSITION_COLORS[0],
                deviceId: st.deviceId,
                deviceName: deviceMap.get(st.deviceId)?.name || 'Other device',
            })
        }

        const desiredValues = new Set(Array.from(desired.values(), a => a.value))
        for (const prev of this.activeDeviceAnnotations.values()) {
            if (!desiredValues.has(prev.value)) {
                try {
                    await this.view.deleteAnnotation(prev)
                } catch {}
            }
        }

        this.activeDeviceAnnotations = desired
        for (const ann of desired.values()) {
            try {
                await this.view.addAnnotation(ann)
            } catch (err) {
                console.warn('Could not add device position highlight:', ann, err)
            }
        }
    }

    setToolbarsVisible(visible) {
        this.toolbarsVisible = visible
        $('#reader-header').classList.toggle('show', visible)
        $('#reader-footer').classList.toggle('show', visible)
        if (visible && this.settings.showProgress) {
            $('#reader-footer').classList.add('revealed')
        } else if (!visible) {
            $('#reader-footer').classList.remove('revealed')
        }
    }

    getDrawerScrollEl(tabName) {
        if (tabName === 'toc') return $('#toc-view')
        if (tabName === 'bookmarks') return $('#bookmarks-view')
        if (tabName === 'positions') return $('#positions-view')
        if (tabName === 'search') return $('#search-results')
        return null
    }

    switchDrawerTab(tabName, { updateHash = true } = {}) {
        const prevEl = this.getDrawerScrollEl(this.lastDrawerTab)
        if (prevEl) this.drawerScrollTops[this.lastDrawerTab] = prevEl.scrollTop

        this.lastDrawerTab = tabName
        if (updateHash && $('#toc-drawer')?.classList.contains('show')) {
            this.setHashPanel(tabName)
        }
        document.querySelectorAll('.drawer-tab').forEach(btn => {
            const active = btn.dataset.tab === tabName
            btn.classList.toggle('active', active)
            btn.setAttribute('aria-selected', String(active))
        })
        $('#toc-view').classList.toggle('hidden', tabName !== 'toc')
        $('#bookmarks-view').classList.toggle('hidden', tabName !== 'bookmarks')
        $('#positions-view').classList.toggle('hidden', tabName !== 'positions')
        $('#search-view').classList.toggle('hidden', tabName !== 'search')

        if (tabName === 'positions' && this.currentBookId) {
            getBook(this.currentBookId).then(b => {
                if (b && this.currentBookId === b.id) this.renderPositions(b)
            })
        }

        const nextEl = this.getDrawerScrollEl(tabName)
        if (nextEl && this.drawerScrollTops[tabName] != null) {
            nextEl.scrollTop = this.drawerScrollTops[tabName]
        }
    }

    isBookmarkAtCurrentPage(bmCfi) {
        if (!bmCfi) return false
        return (Boolean(this.currentTopLineCfi) && bmCfi === this.currentTopLineCfi)
            || (Boolean(this.currentCfi) && bmCfi === this.currentCfi)
    }

    updateBookmarkButton() {
        const active = this.currentBookmarks.some(b => this.isBookmarkAtCurrentPage(b.cfi))
        $('#bookmark-btn')?.classList.toggle('bookmarked', active)
        document.querySelectorAll('#bookmarks-view .bookmark-item').forEach(el => {
            el.classList.toggle('active', this.isBookmarkAtCurrentPage(el.dataset.cfi))
        })
    }

    async toggleBookmark() {
        const targetCfi = this.currentTopLineCfi || this.currentCfi
        if (!this.currentBookId || !targetCfi) return
        const book = await getBook(this.currentBookId)
        if (!book) return
        const contentHash = book.contentHash || book.id
        const idx = this.currentBookmarks.findIndex(b => this.isBookmarkAtCurrentPage(b.cfi))
        const now = Date.now()
        const deviceId = this.sync?.deviceId || 'local'
        const bmCfi = idx >= 0 ? this.currentBookmarks[idx].cfi : targetCfi
        const prev = await getBookmark(contentHash, bmCfi)
        if (idx >= 0) {
            if (!await this.showConfirm('Remove this bookmark?', { danger: true, okLabel: 'Remove' })) return
            const removed = this.currentBookmarks.splice(idx, 1)[0]
            await this.sync.saveLocalBookmark({
                contentHash,
                cfi: bmCfi,
                label: removed?.label || '',
                chapter: removed?.chapter || '',
                fraction: removed?.fraction || 0,
                createdAt: removed?.createdAt || now,
                hlc: hlcTick(prev?.hlc, deviceId, now),
                deleted: true,
            })
            this.showToast('Bookmark removed')
        } else {
            const bm = {
                contentHash,
                cfi: bmCfi,
                label: '',
                chapter: this.currentChapter || '',
                fraction: this.currentFraction || 0,
                createdAt: now,
                hlc: hlcTick(prev?.hlc, deviceId, now),
                deleted: false,
            }
            this.currentBookmarks.unshift(bm)
            await this.sync.saveLocalBookmark(bm)
            this.showToast('Bookmarked')
        }
        this.updateBookmarkButton()
        this.renderBookmarks()
    }

    renderBookmarks() {
        const container = $('#bookmarks-view')
        if (!container) return
        container.innerHTML = ''
        if (!this.currentBookmarks.length) {
            container.innerHTML = '<div class="drawer-empty">No bookmarks yet.</div>'
            return
        }
        for (const bm of this.currentBookmarks) {
            const row = document.createElement('div')
            row.className = 'bookmark-item'
            row.dataset.cfi = bm.cfi
            if (this.isBookmarkAtCurrentPage(bm.cfi)) row.classList.add('active')
            const label = document.createElement('span')
            const baseText = bm.chapter || (bm.label ? bm.label.replace(/\s*\(\d+%\)$/, '') : '') || 'Bookmark'
            if (this.settings.showBookmarkProgress && typeof bm.fraction === 'number') {
                label.textContent = `${baseText} (${percentFormat.format(bm.fraction)})`
            } else {
                label.textContent = baseText
            }
            const del = document.createElement('button')
            del.className = 'icon-btn'
            del.setAttribute('aria-label', 'Remove bookmark')
            del.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>'
            del.addEventListener('click', async e => {
                e.stopPropagation()
                if (!await this.showConfirm(`Remove bookmark "${baseText}"?`, { danger: true, okLabel: 'Remove' })) return
                const now = Date.now()
                const book = await getBook(this.currentBookId)
                const contentHash = book?.contentHash || this.currentBookId
                const prev = await getBookmark(contentHash, bm.cfi)
                this.currentBookmarks = this.currentBookmarks.filter(b => b.cfi !== bm.cfi)
                await this.sync.saveLocalBookmark({
                    contentHash,
                    cfi: bm.cfi,
                    label: bm.label || '',
                    chapter: bm.chapter || '',
                    fraction: bm.fraction || 0,
                    createdAt: bm.createdAt || now,
                    hlc: hlcTick(prev?.hlc, this.sync?.deviceId || 'local', now),
                    deleted: true,
                })
                this.updateBookmarkButton()
                this.renderBookmarks()
            })
            row.addEventListener('click', () => {
                this.recordJumpPosition('bookmark')
                this.view?.goTo(bm.cfi).catch(err => {
                    console.error(err)
                    this.showToast('Could not jump to bookmark')
                })
                this.closeModals()
            })
            row.append(label, del)
            container.append(row)
        }
    }

    async runSearch(query) {
        const container = $('#search-results')
        if (!this.view || !query) {
            container.innerHTML = ''
            return
        }
        container.innerHTML = '<div class="drawer-empty">Searching…</div>'
        let count = 0
        try {
            const frag = document.createDocumentFragment()
            for await (const result of this.view.search({ query })) {
                if (result === 'done') break
                if (result.subitems) {
                    for (const sub of result.subitems) {
                        const item = document.createElement('div')
                        item.className = 'search-item'
                        const { pre = '', match = '', post = '' } = sub.excerpt || {}
                        item.append(document.createTextNode(pre))
                        const mark = document.createElement('mark')
                        mark.textContent = match
                        item.append(mark, document.createTextNode(post))
                        item.addEventListener('click', () => {
                            container.querySelectorAll('.search-item.active').forEach(el => el.classList.remove('active'))
                            item.classList.add('active')
                            this.recordJumpPosition('search')
                            this.view?.goTo(sub.cfi).catch(err => {
                                console.error(err)
                                this.showToast('Could not jump to search result')
                            })
                            this.closeModals()
                        })
                        frag.append(item)
                        count++
                        if (count >= 100) break
                    }
                }
                if (count >= 100) break
            }
            container.innerHTML = ''
            if (count === 0) {
                container.innerHTML = '<div class="drawer-empty">No results found.</div>'
            } else {
                container.append(frag)
            }
        } catch (err) {
            console.error(err)
            container.innerHTML = '<div class="drawer-empty">Search failed.</div>'
        }
    }

    openDrawer(tab = null, { updateHash = true } = {}) {
        this.drawerOpenedAt = Date.now()
        const targetTab = tab || this.lastDrawerTab || 'toc'
        this.switchDrawerTab(targetTab, { updateHash: false })
        $('#overlay').classList.remove('transparent')
        $('#overlay').classList.add('show')
        $('#toc-drawer').classList.add('show')
        if (updateHash) this.setHashPanel(targetTab)
        requestAnimationFrame(() => this.updateDrawerHeaderClamp())
    }

    updateStorageStatusUI() {
        const el = $('#storage-persist-status')
        if (!el) return
        if (!navigator.storage?.persist) el.textContent = 'Not supported'
        else el.textContent = this.storagePersisted ? 'Enabled' : 'Not enabled'
    }

    focusSetting(area) {
        const sheet = $('#settings-sheet')
        if (this.focusedSettingEl === area && sheet.classList.contains('sheet-focused')) return
        this.unfocusSetting()
        this.focusedSettingEl = area
        area.classList.add('setting-focused')
        sheet.classList.add('sheet-focused')
        this.updateZonePreviews(area.id)
        this._onFocusedSettingLeave = () => {
            const active = document.activeElement
            if (active && area.contains(active) && active.matches('select, input[type="color"]')) return
            this.unfocusSetting()
        }
        area.addEventListener('mouseleave', this._onFocusedSettingLeave)
    }

    unfocusSetting() {
        const sheet = $('#settings-sheet')
        if (this.focusedSettingEl && this._onFocusedSettingLeave) {
            this.focusedSettingEl.removeEventListener('mouseleave', this._onFocusedSettingLeave)
        }
        this.focusedSettingEl = null
        this._onFocusedSettingLeave = null
        sheet.classList.remove('sheet-focused')
        sheet.querySelectorAll('.setting-focused').forEach(el => el.classList.remove('setting-focused'))
        this.updateZonePreviews(null)
    }

    openSheet({ updateHash = true } = {}) {
        this.unfocusSetting()
        const maxPosInput = $('#max-pos-history')
        if (maxPosInput && document.activeElement !== maxPosInput) {
            maxPosInput.value = this.settings.maxPositionHistory == null ? '' : `${this.settings.maxPositionHistory}`
        }
        this.updateStorageStatusUI()
        $('#overlay').classList.add('transparent', 'show')
        $('#settings-sheet').classList.add('show')
        if (updateHash) this.setHashPanel('settings')
    }

    openAboutDialog({ updateHash = true } = {}) {
        const dialog = $('#about-dialog')
        if (!dialog.open) dialog.showModal()
        if (updateHash) this.setHashPanel('about')
        const verEl = $('#about-version')
        if (verEl && 'caches' in window) {
            caches.keys().then(keys => {
                const match = keys
                    .map(k => k.match(/^foliate-pwa-(v\d+)$/))
                    .filter(Boolean)
                    .sort((a, b) => Number(b[1].slice(1)) - Number(a[1].slice(1)))[0]
                if (match) {
                    verEl.textContent = match[1]
                    verEl.classList.remove('hidden')
                }
            }).catch(() => {})
        }
    }

    closeModals({ updateHash = true } = {}) {
        this.drawerOpenedByHover = false
        const activeEl = this.getDrawerScrollEl(this.lastDrawerTab)
        if (activeEl) this.drawerScrollTops[this.lastDrawerTab] = activeEl.scrollTop
        this.unfocusSetting()
        $('#overlay').classList.remove('show', 'transparent')
        $('#toc-drawer').classList.remove('show')
        $('#settings-sheet').classList.remove('show')
        if (updateHash && ['toc', 'bookmarks', 'positions', 'search', 'settings'].includes(this.parseHash().panel)) {
            this.setHashPanel(null)
        }
    }

    async closeReader({ updateHash = true } = {}) {
        this.sync?.flushPendingPushes()
        this.closeModals()
        $('#reader-header').classList.remove('hover-show')
        $('#reader-footer').classList.remove('hover-show', 'revealed')
        this.view?.close?.()
        this.view = null
        this.tocView = null
        this.currentBookId = null
        this.releaseWakeLock()
        this.exitReaderFullscreen()
        this.clearReaderHeightLock()
        this.lastSavedCfi = null
        this.isRestoringLocation = false
        this.isProgrammaticNavigation = false
        this.suppressRelocateUntil = 0
        this.lastRestoredPosition = null
        $('#reader-container').innerHTML = ''
        $('#reader-view').classList.remove('active')
        $('#library-view').classList.add('active')
        document.title = 'Reader'
        requestAnimationFrame(() => this.updateAppBarLayout())
        if (updateHash && location.hash) {
            history.pushState(null, '', location.pathname + location.search)
        }
        await this.renderLibrary()
    }

    resetWakeLockTimer() {
        clearTimeout(this.wakeLockTimer)
        this.wakeLockTimer = null
        const mins = this.settings?.wakeLockTimeout
        if (!this.currentBookId || document.visibilityState !== 'visible' || mins === 0) {
            this.releaseWakeLock()
            return
        }
        this.requestWakeLock()
        if (typeof mins === 'number' && mins > 0) {
            this.wakeLockTimer = setTimeout(() => {
                this.wakeLockTimer = null
                this.releaseWakeLock()
            }, mins * 60_000)
        }
    }

    async requestWakeLock() {
        if (!('wakeLock' in navigator)) return
        if (!this.currentBookId || document.visibilityState !== 'visible') return
        const mins = this.settings?.wakeLockTimeout
        if (mins === 0) return
        if (this.wakeLock && !this.wakeLock.released) return
        if (this.wakeLockRequesting) return
        this.wakeLockRequesting = true
        try {
            const sentinel = await navigator.wakeLock.request('screen')
            if (!this.currentBookId || document.visibilityState !== 'visible' || this.settings?.wakeLockTimeout === 0) {
                await sentinel.release().catch(() => {})
                return
            }
            this.wakeLock = sentinel
            sentinel.addEventListener('release', () => {
                if (this.wakeLock === sentinel) this.wakeLock = null
            })
            if (typeof mins === 'number' && mins > 0 && !this.wakeLockTimer) {
                this.wakeLockTimer = setTimeout(() => {
                    this.wakeLockTimer = null
                    this.releaseWakeLock()
                }, mins * 60_000)
            }
        } catch (err) {
            console.warn('Wake lock request failed:', err)
        } finally {
            this.wakeLockRequesting = false
        }
    }

    async releaseWakeLock() {
        clearTimeout(this.wakeLockTimer)
        this.wakeLockTimer = null
        const sentinel = this.wakeLock
        this.wakeLock = null
        if (!sentinel || sentinel.released) return
        try {
            await sentinel.release()
        } catch (err) {
            console.warn('Wake lock release failed:', err)
        }
    }

    shouldUseReaderFullscreen() {
        const mode = this.settings?.fullscreenMode || 'off'
        if (mode === 'on') return true
        if (mode === 'touch') return window.matchMedia('(pointer: coarse)').matches
        return false
    }

    async requestReaderFullscreen() {
        if (!this.currentBookId || !this.shouldUseReaderFullscreen()) return
        const el = document.documentElement
        if (!el.requestFullscreen || document.fullscreenElement) return
        try {
            await el.requestFullscreen({ navigationUI: 'hide' })
            this.fullscreenRequested = true
        } catch {
            // Requires user gesture or unsupported; will retry on next tap
        }
    }

    async exitReaderFullscreen() {
        if (!this.fullscreenRequested) return
        this.fullscreenRequested = false
        if (!document.fullscreenElement || !document.exitFullscreen) return
        try {
            await document.exitFullscreen()
        } catch {
            // Ignore exit errors
        }
    }

    updateReaderHeightLock() {
        const container = $('#reader-container')
        if (!container) return false
        if (!this.currentBookId || !this.settings?.lockReaderHeight) {
            this.clearReaderHeightLock()
            return false
        }
        const w = window.innerWidth
        const h = window.innerHeight
        const changedLock = !this.lockedReaderHeight || this.lockedReaderWidth !== w || h > this.lockedReaderHeight
        if (changedLock) {
            this.lockedReaderWidth = w
            this.lockedReaderHeight = h
        }
        const shrink = this.lockedReaderHeight - h
        if (shrink > 120) {
            container.style.top = ''
            container.style.bottom = ''
            container.style.height = ''
            container.style.minHeight = ''
            container.style.transform = ''
            return false
        }
        container.style.top = 'auto'
        container.style.bottom = '0'
        container.style.height = `${this.lockedReaderHeight}px`
        container.style.minHeight = `${this.lockedReaderHeight}px`
        container.style.transform = ''
        return !changedLock
    }

    clearReaderHeightLock() {
        this.lockedReaderHeight = 0
        this.lockedReaderWidth = 0
        const container = $('#reader-container')
        if (!container) return
        container.style.top = ''
        container.style.bottom = ''
        container.style.height = ''
        container.style.minHeight = ''
        container.style.transform = ''
    }

    // -------------------------------------------------------------------------
    // Sync UI, Pairing, Recovery & Safe Delete Proposals
    // -------------------------------------------------------------------------

    bindSyncEvents() {
        const syncDialog = $('#sync-dialog')
        $('#sync-close-btn').addEventListener('click', () => this.closeSyncDialog())
        syncDialog.addEventListener('click', e => {
            if (e.target === syncDialog) this.closeSyncDialog()
        })
        syncDialog.addEventListener('close', () => this.cleanupSyncModal())

        $('#sync-enable-picker').addEventListener('click', async e => {
            const btn = e.target.closest('[data-sync-mode]')
            if (!btn) return
            await this.sync.setSyncMode(btn.dataset.syncMode)
            if (!this.sync.isEnabled) {
                this.stopHostPairingUI()
                this.stopScannerUI()
                $('#sync-join-panel').classList.add('hidden')
            }
            this.renderSyncDialog()
        })

        $('#sync-gw-enable-picker')?.addEventListener('click', async e => {
            const btn = e.target.closest('[data-gw-sync-mode]')
            if (!btn) return
            await this.sync.setGwSyncMode(btn.dataset.gwSyncMode)
            if (!this.sync.isEnabled) {
                this.stopHostPairingUI()
                this.stopScannerUI()
                $('#sync-join-panel').classList.add('hidden')
            }
            this.renderSyncDialog()
        })

        $('#sync-upload-picker').addEventListener('click', async e => {
            const btn = e.target.closest('[data-upload-mode]')
            if (!btn) return
            await this.sync.setUploadMode(btn.dataset.uploadMode)
            this.renderSyncDialog()
        })

        $('#sync-webrtc-picker')?.addEventListener('click', e => {
            const btn = e.target.closest('[data-webrtc-mode]')
            if (!btn) return
            this.sync.setWebRtcEnabled(btn.dataset.webrtcMode === 'on')
            this.renderSyncDialog()
        })

        $('#sync-relay-save-btn').addEventListener('click', async () => {
            const relayUrl = $('#sync-relay-url').value.trim()
            await this.sync.updateConfig({ relayUrl })
            this.showToast(relayUrl ? 'Custom relay applied' : 'Reset to default relays')
            this.renderSyncDialog()
        })

        $('#sync-shared-gateway-save-btn')?.addEventListener('click', async () => {
            const gatewayUrl = $('#sync-shared-gateway-url').value.trim()
            await this.sync.setSharedGatewayUrl(gatewayUrl)
            this.showToast(gatewayUrl ? 'Shared gateway address saved' : 'Shared gateway address cleared')
            this.renderSyncDialog()
        })

        $('#sync-gateway-save-btn')?.addEventListener('click', async () => {
            const gatewayUrl = $('#sync-gateway-url').value.trim()
            await this.sync.updateConfig({ gatewayUrl })
            this.showToast(gatewayUrl ? 'Local gateway override saved' : 'Using shared gateway address')
            this.renderSyncDialog()
        })

        $('#sync-shared-stun-save-btn')?.addEventListener('click', async () => {
            const stunServers = $('#sync-shared-stun-servers').value.trim()
            await this.sync.setSharedStunServers(stunServers)
            const msg = !stunServers
                ? 'Shared STUN reset to default'
                : stunServers.toLowerCase() === 'none'
                    ? 'Shared STUN disabled'
                    : 'Shared STUN servers saved & synced'
            this.showToast(msg)
            this.renderSyncDialog()
        })

        $('#sync-stun-save-btn').addEventListener('click', async () => {
            const stunServers = $('#sync-stun-servers').value.trim()
            await this.sync.updateConfig({ stunServers })
            const msg = !stunServers
                ? 'Local STUN override cleared'
                : stunServers.toLowerCase() === 'none'
                    ? 'Local STUN disabled'
                    : 'Local STUN override applied'
            this.showToast(msg)
            this.renderSyncDialog()
        })

        $('#sync-show-qr-btn').addEventListener('click', () => this.startHostPairingUI())
        $('#sync-host-cancel-btn').addEventListener('click', () => this.stopHostPairingUI())
        $('#sync-copy-code-btn').addEventListener('click', async () => {
            const code = $('#sync-code-display').value
            if (!code) return
            try {
                await navigator.clipboard.writeText(code)
                this.showToast('Sync code copied')
            } catch {
                $('#sync-code-display').select()
                const ok = document.execCommand?.('copy')
                this.showToast(ok ? 'Sync code copied' : 'Could not copy sync code')
            }
        })

        $('#sync-join-btn').addEventListener('click', () => {
            this.stopHostPairingUI()
            $('#sync-join-panel').classList.toggle('hidden')
            $('#sync-join-status').textContent = ''
            if (!$('#sync-join-panel').classList.contains('hidden')) {
                $('#sync-paste-input').focus()
            } else {
                this.stopScannerUI()
            }
        })

        $('#sync-scan-qr-btn').addEventListener('click', () => this.startScannerUI())
        $('#sync-stop-scan-btn').addEventListener('click', () => this.stopScannerUI())
        $('#sync-pair-submit-btn').addEventListener('click', () => {
            const code = $('#sync-paste-input').value.trim()
            if (code) this.submitPairCode(code)
        })
        $('#sync-paste-input').addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault()
                const code = $('#sync-paste-input').value.trim()
                if (code) this.submitPairCode(code)
            }
        })

        $('#sync-now-all-btn').addEventListener('click', async () => {
            this.showToast('Syncing with paired devices…')
            try {
                if (this.sync.syncMode === 'manual' || this.sync.gwSyncMode === 'manual') {
                    await this.sync.runManualSync()
                    this.showToast('Sync complete')
                } else {
                    await this.sync.syncAllPeers()
                }
            } catch (err) {
                console.error('Sync failed:', err)
                this.showToast(`Sync failed: ${err?.message || err}`)
            } finally {
                this.renderSyncPeers()
            }
        })

        $('#sync-compact-btn').addEventListener('click', async () => {
            const msg = 'Compact sync history and advance the sync generation? This permanently purges all tombstones, deleted-book history, and retired devices. Online devices and gateways will update automatically; offline devices will be prompted on rejoin if they have removed books.'
            if (!await this.showConfirm(msg, { okLabel: 'Compact Now' })) return
            try {
                const res = await this.sync.rollGeneration()
                await this.renderSyncDialog()
                this.showToast(`Compacted ${res.purgedCount} record(s) (gen ${res.gen})`)
            } catch (err) {
                console.error('Compaction failed:', err)
                this.showToast(`Compaction failed: ${err?.message || err}`)
            }
        })

        $('#sync-remove-self-btn').addEventListener('click', async () => {
            if (!await this.showConfirm('Delete this device\'s sync identity? It will unpair from all other devices, remove its Endpoint ID, and turn sync off.', { danger: true, okLabel: 'Delete Identity' })) return
            await this.sync.removeSelf()
            this.renderSyncDialog()
            this.showToast('Deleted sync identity')
        })

        // Download book dialog
        const dlDialog = $('#download-book-dialog')
        $('#download-book-cancel-btn').addEventListener('click', () => {
            dlDialog.close()
        })
        dlDialog.addEventListener('click', e => {
            if (e.target === dlDialog) dlDialog.close()
        })
        $('#download-book-confirm-btn').addEventListener('click', () => this.confirmDownloadBook())

        // Incoming upload request dialog (Allow Uploads: Manual)
        const uploadReqDialog = $('#upload-request-dialog')
        const denyDisplayedUploads = () => {
            const keys = this._renderedUploadRequestKeys || []
            this.sync.resolveUploadRequests([], keys)
        }
        uploadReqDialog.addEventListener('cancel', e => {
            e.preventDefault()
            denyDisplayedUploads()
        })
        uploadReqDialog.addEventListener('click', e => {
            if (e.target === uploadReqDialog) denyDisplayedUploads()
        })
        $('#upload-request-deny-btn').addEventListener('click', () => {
            denyDisplayedUploads()
        })
        $('#upload-request-allow-btn').addEventListener('click', () => {
            const keys = this._renderedUploadRequestKeys || []
            const listEl = $('#upload-request-list')
            if (listEl.classList.contains('hidden')) {
                this.sync.resolveUploadRequests(keys, keys)
            } else {
                const checked = Array.from(
                    document.querySelectorAll('#upload-request-list input[type="checkbox"]:checked')
                ).map(el => el.value)
                this.sync.resolveUploadRequests(checked, keys)
            }
        })

        // Delete proposals checkbox dialog
        const delDialog = $('#delete-proposals-dialog')
        $('#delete-proposals-keep-btn').addEventListener('click', async () => {
            await this.sync.resolveDeleteProposals([])
            delDialog.close()
            this.showToast('Kept all books on this device')
        })
        $('#delete-proposals-apply-btn').addEventListener('click', async () => {
            const checked = Array.from(
                document.querySelectorAll('#delete-proposals-list input[type="checkbox"]:checked')
            ).map(el => el.value)
            const currentBook = this.currentBookId ? await getBook(this.currentBookId) : null
            await this.sync.resolveDeleteProposals(checked)
            delDialog.close()
            if (currentBook) {
                const refreshed = await getBook(currentBook.id)
                if (!refreshed || refreshed.hiddenLocally) {
                    await this.closeReader()
                }
            }
            this.showToast(checked.length ? `Deleted ${checked.length} book(s)` : 'Kept all books')
        })

        // Rejoin / New-Device library reconciliation dialog
        const rejoinDialog = $('#rejoin-reconcile-dialog')
        rejoinDialog.addEventListener('cancel', e => {
            e.preventDefault()
        })
        const finishRejoin = async keepHashes => {
            const currentBook = this.currentBookId ? await getBook(this.currentBookId) : null
            await this.sync.resolveRejoinReconciliation(keepHashes)
            rejoinDialog.close()
            if (currentBook) {
                const refreshed = await getBook(currentBook.id)
                if (!refreshed || refreshed.hiddenLocally) {
                    await this.closeReader()
                }
            }
            this.showToast(keepHashes.length ? `Synced library (kept ${keepHashes.length} local book(s))` : 'Synced library from group')
        }
        $('#rejoin-remove-all-btn').addEventListener('click', () => finishRejoin([]))
        $('#rejoin-keep-all-btn').addEventListener('click', () => {
            const allHashes = Array.from(
                document.querySelectorAll('#rejoin-local-list input[type="checkbox"]')
            ).map(el => el.value)
            finishRejoin(allHashes)
        })
        $('#rejoin-apply-btn').addEventListener('click', () => {
            const checked = Array.from(
                document.querySelectorAll('#rejoin-local-list input[type="checkbox"]:checked')
            ).map(el => el.value)
            finishRejoin(checked)
        })
    }

    openSyncDialog({ updateHash = true } = {}) {
        const dialog = $('#sync-dialog')
        this.renderSyncDialog()
        if (!dialog.open) dialog.showModal()
        if (updateHash) this.setHashPanel('sync')
    }

    closeSyncDialog() {
        $('#sync-dialog').close()
    }

    cleanupSyncModal() {
        this.stopScannerUI()
        this.stopHostPairingUI()
        $('#sync-join-panel').classList.add('hidden')
        if (this.parseHash().panel === 'sync') this.setHashPanel(null)
    }

    async updateSyncHeaderVisibility(status = null) {
        const st = status || this.sync?.getStatusSnapshot?.()
        const peers = await getAllPeers(this.sync?.deviceId)
        const show = Boolean(st?.enabled || peers.length > 0)
        for (const btn of [$('#library-sync-btn'), $('#reader-sync-btn')]) {
            btn?.classList.toggle('hidden', !show)
        }
        this.updateBootCache({ showSync: show, syncUnsynced: Boolean(st?.hasUnsyncedLocal) })
        requestAnimationFrame(() => this.updateAppBarLayout())
    }

    onSyncStatusChange(status) {
        if (this.currentBookId && this.sync?.deviceId && this.lastHighlightSyncDeviceId !== this.sync.deviceId) {
            this.lastHighlightSyncDeviceId = this.sync.deviceId
            this.refreshDevicePositionHighlights()
        }
        for (const dot of [$('#library-sync-dot'), $('#reader-sync-dot')]) {
            if (!dot) continue
            const peerErrOnly = status.status === 'online' && status.onlineCount === 0 && Boolean(status.hasPeerError)
            dot.classList.toggle('hidden', !status.enabled)
            dot.classList.toggle('online', status.status === 'online' && !peerErrOnly)
            dot.classList.toggle('connected', status.status === 'online' && status.onlineCount > 0)
            dot.classList.toggle('error', status.status === 'error' || peerErrOnly)
        }
        const spinDownload = Boolean(status.downloading)
        const spinUpload = !spinDownload && Boolean(status.uploading)
        for (const btn of [$('#library-sync-btn'), $('#reader-sync-btn')]) {
            if (!btn) continue
            btn.classList.toggle('sync-spin-download', spinDownload)
            btn.classList.toggle('sync-spin-upload', spinUpload)
            btn.classList.toggle('sync-unsynced', Boolean(status.hasUnsyncedLocal))
        }
        this.updateSyncHeaderVisibility(status)

        const summary = $('#settings-sync-summary')
        if (summary) {
            if (!status.enabled) summary.textContent = 'Off'
            else if (status.syncing) summary.textContent = 'Syncing…'
            else if (status.status === 'online') {
                summary.textContent = status.onlineCount > 0
                    ? `Online · ${status.onlineCount} connected`
                    : (status.hasPeerError ? 'Sync error · update required' : 'Online · waiting for peers')
            } else if (status.status === 'starting') summary.textContent = 'Starting…'
            else if (status.status === 'error') summary.textContent = `Error: ${status.error || 'failed'}`
            else summary.textContent = 'Offline'
        }

        if ($('#sync-dialog')?.open) {
            this.renderSyncDialog()
        }
    }

    async renderSyncDialog() {
        const st = this.sync.getStatusSnapshot()
        document.querySelectorAll('#sync-enable-picker [data-sync-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.syncMode === st.syncMode)
        })
        document.querySelectorAll('#sync-gw-enable-picker [data-gw-sync-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.gwSyncMode === st.gwSyncMode)
        })
        document.querySelectorAll('#sync-upload-picker [data-upload-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.uploadMode === st.uploadMode)
        })
        const webrtcMode = this.sync.webrtcEnabled ? 'on' : 'off'
        document.querySelectorAll('#sync-webrtc-picker [data-webrtc-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.webrtcMode === webrtcMode)
        })

        const badge = $('#sync-status-badge')
        badge.className = 'sync-badge'
        if (!st.enabled) badge.textContent = 'Off'
        else if (st.status === 'manual') badge.textContent = 'Manual'
        else if (st.status === 'paused-mobile') badge.textContent = 'Paused (Mobile)'
        else if (st.syncing) { badge.textContent = 'Syncing…'; badge.classList.add('online') }
        else if (st.status === 'online') { badge.textContent = 'Online'; badge.classList.add('online') }
        else if (st.status === 'starting') badge.textContent = 'Starting…'
        else if (st.status === 'error') { badge.textContent = 'Error'; badge.classList.add('error') }
        else badge.textContent = 'Offline'

        const relayInput = $('#sync-relay-url')
        if (document.activeElement !== relayInput) {
            relayInput.value = this.sync.settings?.relayUrl || ''
        }
        const sharedGwInput = $('#sync-shared-gateway-url')
        if (sharedGwInput && document.activeElement !== sharedGwInput) {
            sharedGwInput.value = this.sync.sharedGatewayUrl || ''
        }
        const gwInput = $('#sync-gateway-url')
        if (gwInput && document.activeElement !== gwInput) {
            gwInput.value = this.sync.settings?.gatewayUrl || ''
        }
        const sharedStunInput = $('#sync-shared-stun-servers')
        if (sharedStunInput && document.activeElement !== sharedStunInput) {
            sharedStunInput.value = this.sync.sharedStunServers || ''
        }
        const stunInput = $('#sync-stun-servers')
        if (stunInput && document.activeElement !== stunInput) {
            stunInput.value = this.sync.settings?.stunServers || ''
        }
        const transportInfo = st.transport === 'gateway'
            ? (st.gatewayUrl ? `\nGateway: ${st.gatewayUrl}` : '')
            : (st.relayUrl ? `\nRelay: ${st.relayUrl}` : '')
        $('#sync-endpoint-info').textContent = st.endpointId
            ? `Endpoint ID: ${st.endpointId}${transportInfo}`
            : (st.error ? `Error: ${st.error}` : 'Enable P2P Sync or GW Sync to initialize.')

        this.renderSyncTransfers()
        await this.renderSyncPeers()

        const compInfo = $('#sync-compaction-info')
        const compBtn = $('#sync-compact-btn')
        if (compInfo && compBtn) {
            const comp = await this.sync.getCompactionStatus().catch(() => null)
            const showCompact = Boolean(comp?.groupId)
            compInfo.classList.toggle('hidden', !showCompact)
            compBtn.classList.toggle('hidden', !showCompact)
            if (showCompact) {
                const blockerText = comp.blockingPeers.length
                    ? ` · Waiting on: ${comp.blockingPeers.map(p => p.name).join(', ')}`
                    : ''
                compInfo.textContent = `Generation ${comp.gen} · Tombstones: ${comp.tombstoneCount}${blockerText}`
            }
        }
    }

    renderSyncTransfers() {
        const section = $('#sync-transfers-section')
        const list = $('#sync-transfers-list')
        if (!section || !list) return
        const transfers = this.sync?.getActiveTransfers?.() || []
        section.classList.toggle('hidden', transfers.length === 0)
        list.innerHTML = ''
        for (const t of transfers) {
            const row = document.createElement('div')
            row.className = 'sync-transfer-row'

            const header = document.createElement('div')
            header.className = 'sync-transfer-header'
            const titleEl = document.createElement('span')
            titleEl.className = 'sync-transfer-title'
            titleEl.textContent = `${t.direction === 'upload' ? '↑' : '↓'} ${t.title}`

            const metaEl = document.createElement('span')
            metaEl.className = 'sync-transfer-meta'
            const isUpload = t.direction === 'upload'
            const via = t.transport ? ` via ${t.transport}` : ''
            if (t.total > 0) {
                const pct = Math.min(100, Math.round((t.received / t.total) * 100))
                metaEl.textContent = isUpload
                    ? `To ${t.peerName}${via} · ${formatBytes(t.received)} / ${formatBytes(t.total)} (${pct}%)`
                    : `${formatBytes(t.received)} / ${formatBytes(t.total)} (${pct}%)${via}`
            } else {
                metaEl.textContent = isUpload
                    ? `Uploading to ${t.peerName}${via}…`
                    : `${formatBytes(t.received)}${via}…`
            }
            header.append(titleEl, metaEl)

            const bar = document.createElement('div')
            bar.className = 'sync-transfer-bar'
            const fill = document.createElement('div')
            fill.className = 'sync-transfer-fill'
            if (!t.total) {
                fill.classList.add('indeterminate')
            } else {
                fill.style.width = `${Math.min(100, Math.round((t.received / t.total) * 100))}%`
            }
            bar.append(fill)

            row.append(header, bar)
            list.append(row)
        }
    }

    async renderSyncPeers() {
        const list = $('#sync-peers-list')
        const st = this.sync.getStatusSnapshot()
        const peers = await getAllPeers(this.sync?.deviceId)
        $('#sync-now-all-btn').classList.toggle('hidden', peers.length === 0 || !this.sync.isEnabled)
        $('#sync-remove-self-btn').classList.toggle('hidden', peers.length === 0 && !this.sync?.endpointId)
        list.innerHTML = ''

        // Render this device first in the Paired Devices list
        {
            const selfRow = document.createElement('div')
            selfRow.className = 'sync-peer-row'

            const selfOnline = st.status === 'online' || st.syncing
            const selfError = st.status === 'error' || st.status === 'offline'
            const selfDot = document.createElement('span')
            selfDot.className = `sync-peer-dot${selfOnline ? ' online' : (selfError ? '' : ' idle')}`
            selfDot.title = selfOnline ? 'Online' : (selfError ? 'Offline' : 'Idle')

            const selfDisplayName = st.deviceName || 'This device'
            const selfColorInput = document.createElement('input')
            selfColorInput.type = 'color'
            selfColorInput.className = 'sync-color-input sync-peer-color'
            selfColorInput.title = 'This device highlight color'
            selfColorInput.setAttribute('aria-label', 'This device highlight color')
            selfColorInput.value = st.deviceColor || defaultColorForDevice(this.sync?.deviceId || 'local')
            selfColorInput.addEventListener('change', async () => {
                await this.sync.updateConfig({ deviceColor: selfColorInput.value })
                if (this.currentBookId) {
                    const curBook = await getBook(this.currentBookId)
                    if (curBook) {
                        this.renderPositions(curBook)
                        this.refreshDevicePositionHighlights(curBook)
                    }
                }
                this.showToast('Device color saved')
            })

            const selfInfo = document.createElement('div')
            selfInfo.className = 'sync-peer-info'
            const selfNameEl = document.createElement('div')
            selfNameEl.className = 'sync-peer-name'
            const selfNameText = document.createElement('span')
            selfNameText.className = 'sync-peer-name-text'
            selfNameText.textContent = selfDisplayName
            selfNameEl.append(selfNameText)

            const selfEditBtn = document.createElement('button')
            selfEditBtn.className = 'icon-btn sync-peer-edit-btn'
            selfEditBtn.title = 'Rename this device'
            selfEditBtn.setAttribute('aria-label', 'Rename this device')
            selfEditBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>'
            selfEditBtn.addEventListener('click', async () => {
                const next = await this.showPrompt('Device name:', selfDisplayName, { title: 'Rename Device' })
                if (next === null) return
                const trimmed = next.trim()
                if (!trimmed || trimmed === selfDisplayName) return
                await this.sync.updateConfig({ deviceName: trimmed })
                this.renderSyncPeers()
                if (this.currentBookId) {
                    const curBook = await getBook(this.currentBookId)
                    if (curBook) {
                        this.renderPositions(curBook)
                        this.refreshDevicePositionHighlights(curBook)
                    }
                }
                this.showToast('Device name saved')
            })
            selfNameEl.append(selfEditBtn)

            const selfBadge = document.createElement('span')
            selfBadge.className = 'sync-peer-badge'
            selfBadge.textContent = 'This device'
            selfNameEl.append(selfBadge)

            const selfMeta = document.createElement('div')
            selfMeta.className = 'sync-peer-meta'
            if (!st.enabled) selfMeta.textContent = 'Sync off'
            else if (st.status === 'manual') selfMeta.textContent = 'Manual sync'
            else if (st.status === 'paused-mobile') selfMeta.textContent = 'Paused on mobile data'
            else if (st.syncing) selfMeta.textContent = 'Syncing…'
            else if (st.status === 'online') {
                const modeLabel = st.transport === 'gateway' ? 'GW Sync' : 'P2P Sync'
                selfMeta.textContent = `Online · ${modeLabel}`
            } else if (st.status === 'starting') selfMeta.textContent = 'Starting…'
            else if (st.status === 'error') selfMeta.textContent = `Error · ${st.error || 'failed'}`
            else selfMeta.textContent = 'Offline'

            selfInfo.append(selfNameEl, selfMeta)
            selfRow.append(selfDot, selfColorInput, selfInfo)
            list.append(selfRow)
        }

        if (!peers.length) {
            const empty = document.createElement('div')
            empty.className = 'sync-empty'
            empty.textContent = 'No other devices paired yet.'
            list.append(empty)
            return
        }
        const sortedPeers = [...peers].sort((a, b) => {
            const gwDiff = Number(Boolean(b.isGateway)) - Number(Boolean(a.isGateway))
            if (gwDiff !== 0) return gwDiff
            return this.sync.getPeerLastSeenAt(b) - this.sync.getPeerLastSeenAt(a)
        })
        for (const peer of sortedPeers) {
            const peerErr = this.sync.peerErrors?.get(peer.deviceId)
            const connected = this.sync.isPeerConnected(peer.deviceId)
            const row = document.createElement('div')
            row.className = 'sync-peer-row'

            const dot = document.createElement('span')
            dot.className = `sync-peer-dot${connected ? ' online' : ''}`
            dot.title = peerErr ? peerErr : (connected ? 'Connected' : 'Offline')

            const info = document.createElement('div')
            info.className = 'sync-peer-info'
            const nameEl = document.createElement('div')
            nameEl.className = 'sync-peer-name'
            const displayName = peer.name || 'Paired Device'
            const nameText = document.createElement('span')
            nameText.className = 'sync-peer-name-text'
            nameText.textContent = displayName
            nameEl.append(nameText)

            const editNameBtn = document.createElement('button')
            editNameBtn.className = 'icon-btn sync-peer-edit-btn'
            editNameBtn.title = 'Rename device'
            editNameBtn.setAttribute('aria-label', 'Rename device')
            editNameBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>'
            editNameBtn.addEventListener('click', async () => {
                const next = await this.showPrompt('Device name:', displayName, { title: 'Rename Device' })
                if (next === null) return
                const trimmed = next.trim()
                if (!trimmed || trimmed === displayName) return
                await this.sync.updateDeviceProfile(peer.deviceId, { name: trimmed })
                this.renderSyncPeers()
                if (this.currentBookId) {
                    const curBook = await getBook(this.currentBookId)
                    if (curBook) {
                        this.renderPositions(curBook)
                        this.refreshDevicePositionHighlights(curBook)
                    }
                }
                this.showToast('Device name saved')
            })
            nameEl.append(editNameBtn)

            if (peer.isGateway) {
                const badge = document.createElement('span')
                badge.className = 'sync-peer-badge'
                badge.textContent = 'Gateway'
                nameEl.append(badge)
            }
            const metaEl = document.createElement('div')
            metaEl.className = 'sync-peer-meta'
            if (peerErr) {
                metaEl.textContent = `Error · ${peerErr}`
                metaEl.title = peerErr
            } else {
                const directSeen = Number(peer?.lastSeenAt) || 0
                const lastChange = this.sync.getPeerMatrixLastChangeAt(peer)
                const prefix = connected ? 'Connected' : 'Offline'
                if (lastChange > directSeen) {
                    metaEl.textContent = `${prefix} · Last change ${formatRelativeTime(lastChange)}`
                    metaEl.title = `Last seen ${formatRelativeTime(directSeen)}`
                } else {
                    metaEl.textContent = `${prefix} · Last seen ${formatRelativeTime(directSeen)}`
                    metaEl.title = `Last change ${formatRelativeTime(lastChange)}`
                }
            }
            info.append(nameEl, metaEl)

            let colorInput = null
            if (!peer.isGateway) {
                colorInput = document.createElement('input')
                colorInput.type = 'color'
                colorInput.className = 'sync-color-input sync-peer-color'
                colorInput.title = `${displayName} highlight color`
                colorInput.setAttribute('aria-label', `${displayName} highlight color`)
                colorInput.value = peer.color || defaultColorForDevice(peer.deviceId)
                colorInput.addEventListener('change', async () => {
                    await this.sync.updateDeviceProfile(peer.deviceId, { color: colorInput.value })
                    if (this.currentBookId) {
                        const curBook = await getBook(this.currentBookId)
                        if (curBook) {
                            this.renderPositions(curBook)
                            this.refreshDevicePositionHighlights(curBook)
                        }
                    }
                    this.showToast('Device color saved')
                })
            }

            const gwOnlyMode = this.sync.syncMode === 'off' && this.sync.gwSyncMode !== 'off'
            let syncBtn = null
            if (!gwOnlyMode) {
                syncBtn = document.createElement('button')
                syncBtn.className = 'btn-small btn-secondary'
                syncBtn.textContent = 'Sync'
                syncBtn.disabled = !this.sync.isEnabled
                syncBtn.addEventListener('click', async () => {
                    syncBtn.disabled = true
                    try {
                        const ok = (this.sync.syncMode === 'manual' || this.sync.gwSyncMode === 'manual')
                            ? await this.sync.runManualSync(peer.deviceId)
                            : await this.sync.syncWithPeer(peer.deviceId)
                        const err = !ok && this.sync.peerErrors?.get(peer.deviceId)
                        this.showToast(ok
                            ? `Synced with ${displayName}`
                            : (err ? `${displayName}: ${err}` : `${displayName} is offline`))
                    } catch (err) {
                        console.error('Manual peer sync failed:', err)
                        this.showToast(`Sync failed: ${err?.message || err}`)
                    } finally {
                        this.renderSyncPeers()
                    }
                })
            }

            const rmBtn = document.createElement('button')
            rmBtn.className = 'btn-small btn-danger sync-peer-remove-btn'
            rmBtn.textContent = 'Remove'
            rmBtn.addEventListener('click', async () => {
                if (!await this.showConfirm(`Unpair "${displayName}"?`, { danger: true, okLabel: 'Unpair' })) return
                await this.sync.removePeer(peer.deviceId)
                this.renderSyncPeers()
                this.showToast(`Removed ${displayName}`)
            })

            row.append(dot, ...(colorInput ? [colorInput] : []), info, ...(syncBtn ? [syncBtn] : []), rmBtn)
            list.append(row)
        }
    }

    async startHostPairingUI() {
        if (!this.sync.isEnabled) {
            if (this.sync.gatewayUrl) {
                const choice = await this.openAppModal({
                    mode: 'choice',
                    title: 'Sync Disabled',
                    message: 'Sync is currently off. Choose a sync mode to show a pairing QR code:',
                    okLabel: 'Enable GW Sync',
                    altLabel: 'Enable P2P Sync',
                    cancelLabel: 'Cancel',
                })
                if (!choice) return
                if (choice === 'ok') {
                    await this.sync.setGwSyncMode('on')
                } else {
                    await this.sync.setSyncMode('on')
                }
            } else {
                const ok = await this.showConfirm('Sync is currently off. Enable P2P Sync to show a pairing QR code?', {
                    title: 'Sync Disabled',
                    okLabel: 'Enable P2P Sync',
                    cancelLabel: 'Cancel',
                })
                if (!ok) return
                await this.sync.setSyncMode('on')
            }
            this.renderSyncDialog()
        }
        this.stopScannerUI()
        $('#sync-join-panel').classList.add('hidden')
        const hostPanel = $('#sync-host-panel')
        hostPanel.classList.remove('hidden')
        $('#sync-qr-box').innerHTML = '<span class="sync-hint">Connecting…</span>'
        $('#sync-code-display').value = ''
        $('#sync-host-status').textContent = this.sync.gwSyncMode !== 'off' ? 'Connecting to gateway…' : 'Connecting to Iroh relay…'

        try {
            const session = await this.sync.startPairingSession()
            $('#sync-qr-box').innerHTML = renderQrSvg(session.code, 'M')
            $('#sync-code-display').value = session.code
            this.renderSyncDialog()

            clearInterval(this.pairingCountdownTimer)
            const updateCountdown = () => {
                const rem = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000))
                if (rem <= 0 || !this.sync.activePairing) {
                    clearInterval(this.pairingCountdownTimer)
                    if (!this.sync.activePairing) return
                    $('#sync-host-status').textContent = 'Code expired. Click Show QR / Code again.'
                    return
                }
                const m = Math.floor(rem / 60)
                const s = String(rem % 60).padStart(2, '0')
                $('#sync-host-status').textContent = `Waiting for other device… (${m}:${s})`
            }
            updateCountdown()
            this.pairingCountdownTimer = setInterval(updateCountdown, 1000)
        } catch (err) {
            console.error(err)
            $('#sync-host-status').textContent = `Error: ${err?.message || err}`
        }
    }

    stopHostPairingUI() {
        clearInterval(this.pairingCountdownTimer)
        this.pairingCountdownTimer = null
        this.sync?.cancelPairingSession()
        $('#sync-host-panel').classList.add('hidden')
    }

    async startScannerUI() {
        this.stopScannerUI()
        const statusEl = $('#sync-join-status')
        statusEl.textContent = 'Starting camera…'
        try {
            $('#sync-scanner-wrap').classList.remove('hidden')
            $('#sync-stop-scan-btn').classList.remove('hidden')
            this.stopQrScan = await startQrScanner($('#sync-scanner-video'), {
                onCode: code => {
                    this.stopScannerUI()
                    $('#sync-paste-input').value = code
                    this.submitPairCode(code)
                },
                onError: () => {},
            })
            statusEl.textContent = 'Point camera at the QR code on the other device…'
        } catch (err) {
            this.stopScannerUI()
            statusEl.textContent = err?.message || 'Could not access camera'
        }
    }

    stopScannerUI() {
        if (this.stopQrScan) {
            this.stopQrScan()
            this.stopQrScan = null
        }
        $('#sync-scanner-wrap').classList.add('hidden')
        $('#sync-stop-scan-btn').classList.add('hidden')
    }

    async submitPairCode(code) {
        const statusEl = $('#sync-join-status')
        const btn = $('#sync-pair-submit-btn')
        btn.disabled = true
        try {
            const ticket = parsePairingCode(code)
            if (!this.sync.isEnabled) {
                const hasGw = Boolean(ticket.gatewayUrl || this.sync.gatewayUrl)
                if (hasGw) {
                    const choice = await this.openAppModal({
                        mode: 'choice',
                        title: 'Sync Disabled',
                        message: 'Sync is currently off. Choose a sync mode to pair with another device:',
                        okLabel: 'Enable GW Sync',
                        altLabel: 'Enable P2P Sync',
                        cancelLabel: 'Cancel',
                    })
                    if (!choice) {
                        statusEl.textContent = ''
                        return
                    }
                    if (choice === 'ok') {
                        await this.sync.setGwSyncMode('on')
                    } else {
                        await this.sync.setSyncMode('on')
                    }
                } else {
                    const ok = await this.showConfirm('Sync is currently off. Enable P2P Sync to pair with another device?', {
                        title: 'Sync Disabled',
                        okLabel: 'Enable P2P Sync',
                        cancelLabel: 'Cancel',
                    })
                    if (!ok) {
                        statusEl.textContent = ''
                        return
                    }
                    await this.sync.setSyncMode('on')
                }
                this.renderSyncDialog()
            }
            statusEl.textContent = this.sync.gwSyncMode !== 'off' ? 'Connecting via Gateway…' : 'Connecting via Iroh…'
            const peer = await this.sync.pairWithCode(code, {
                confirmRelaySwitch: (oldUrl, newUrl) => this.showConfirm(
                    `This pairing code uses a different Iroh relay.\n\nCurrent: ${oldUrl}\nNew: ${newUrl}\n\nSwitch to the new relay?`,
                    { title: 'Switch Iroh Relay?', okLabel: 'Use New Relay', cancelLabel: 'Keep Current' },
                ),
            })
            $('#sync-paste-input').value = ''
            $('#sync-join-panel').classList.add('hidden')
            statusEl.textContent = ''
            this.showToast(`Paired with ${peer.name}`)
            this.renderSyncDialog()
        } catch (err) {
            console.error(err)
            statusEl.textContent = `Pairing failed: ${err?.message || err}`
        } finally {
            btn.disabled = false
        }
    }

    onPeerPaired(peer) {
        this.stopHostPairingUI()
        this.showToast(`Paired with ${peer.name}`)
        if ($('#sync-dialog')?.open) this.renderSyncDialog()
    }

    async onSyncThemesOrFontsChanged() {
        const fresh = await getSettings()
        this.settings = {
            ...this.settings,
            customThemes: fresh.customThemes,
            customFonts: fresh.customFonts,
            ...(fresh.customFontId && !this.settings.customFontId ? { customFontId: fresh.customFontId } : {}),
        }
        const prevBlobHash = this._activeFontCache.blobHash
        await this.resolveActiveCustomFont()
        this.applyThemeUI()
        if (this.view?.renderer && (this.settings.theme?.startsWith('custom:') || this._activeFontCache.blobHash !== prevBlobHash)) {
            this.view.renderer.setStyles?.(this.getActiveReaderCSS())
        }
    }

    async onSyncLibraryChanged() {
        if (!this.currentBookId) {
            await this.renderLibrary()
        } else {
            const book = await getBook(this.currentBookId)
            if (book) {
                this.currentBookmarks = await getBookmarksForBook(book.contentHash || book.id)
                this.renderBookmarks()
                this.updateBookmarkButton()
                this.renderPositions(book)
                this.refreshDevicePositionHighlights(book)
                if (book.coverHash) {
                    await this.refreshAvailableCovers([book])
                    const drawerCover = $('#drawer-cover')
                    const nextSrc = this.getBookCoverSrc(book)
                    if (drawerCover && nextSrc && !drawerCover.getAttribute('src')) {
                        drawerCover.src = nextSrc
                    }
                }
            }
        }
    }

    async onBookPositionSynced({ bookId, appliedFrom, displacedPosition }) {
        const targetCfi = appliedFrom?.topLineCfi || appliedFrom?.cfi
        if (this.currentBookId === bookId && this.view && targetCfi) {
            this.isProgrammaticNavigation = true
            try {
                await this.view.goTo(targetCfi)
            } catch (err) {
                console.warn('Could not navigate to synced CFI:', err)
                this.showToast('Could not jump to synced position')
            } finally {
                this.isProgrammaticNavigation = false
                this.suppressRelocateUntil = Date.now() + 500
            }
            const updated = await getBook(bookId)
            if (updated) {
                await updateLocalBook(bookId, { syncNoticeShownAt: Date.now() })
                this.renderPositions(updated)
                this.refreshDevicePositionHighlights(updated)
            }
            const dev = appliedFrom.deviceName || 'another device'
            const readTs = appliedFrom.readAt || appliedFrom.updatedAt
            const when = readTs ? formatRelativeTime(readTs) : ''
            const msg = when ? `Synced from ${dev} · ${when}` : `Synced from ${dev}`
            const undoSnap = displacedPosition?.cfi ? displacedPosition : updated?.positionHistory?.[0]
            if (undoSnap?.cfi) {
                this.showToast(msg, {
                    actionLabel: 'Undo',
                    onAction: () => this.restoreToPosition(bookId, undoSnap),
                    dismissOnClick: true,
                })
            } else {
                this.showToast(msg, { dismissOnClick: true })
            }
        }
    }

    async restoreToPosition(bookId, snapshot) {
        if (!snapshot?.cfi) return
        const existing = await getBook(bookId)
        if (!existing) return
        const contentHash = existing.contentHash || existing.id
        const deviceId = this.sync?.deviceId || 'local'
        const allPos = await getPositionsForBook(contentHash)
        const now = Date.now()
        const { position, bookPatch } = buildLocalNavigationUpdate(existing, allPos, {
            deviceId,
            cfi: snapshot.cfi,
            topLineCfi: snapshot.topLineCfi || null,
            fraction: snapshot.fraction || 0,
            chapter: snapshot.chapter || '',
            locationLabel: snapshot.locationLabel || '',
            atEnd: false,
            now,
        })
        const maxHist = this.settings?.maxPositionHistory
        const alreadyAtRestored = this.lastRestoredPosition?.bookId === bookId
        if (maxHist !== 0 && existing.lastCfi && existing.lastCfi !== snapshot.cfi) {
            const hist = Array.isArray(existing.positionHistory) ? existing.positionHistory : []
            const matchCfi = alreadyAtRestored ? this.lastRestoredPosition.cfi : existing.lastCfi
            const matchTopLineCfi = alreadyAtRestored ? this.lastRestoredPosition.topLineCfi : existing.lastTopLineCfi
            const existingIdx = hist.findIndex(h =>
                h?.cfi === matchCfi
                || h?.cfi === existing.lastCfi
                || (matchTopLineCfi && h?.topLineCfi === matchTopLineCfi)
                || (existing.lastTopLineCfi && h?.topLineCfi === existing.lastTopLineCfi)
            )
            if (existingIdx >= 0) {
                const moved = hist[existingIdx]
                const rest = hist.filter((_, i) => i !== existingIdx)
                bookPatch.positionHistory = pushPositionHistory(rest, moved, maxHist)
            } else if (!alreadyAtRestored) {
                const currentSnap = {
                    cfi: existing.lastCfi,
                    ...(existing.lastTopLineCfi ? { topLineCfi: existing.lastTopLineCfi } : {}),
                    fraction: existing.progressFraction || 0,
                    chapter: existing.lastChapter || '',
                    locationLabel: existing.locationLabel || '',
                    savedAt: now,
                    jumpReason: 'restore',
                }
                bookPatch.positionHistory = pushPositionHistory(hist, currentSnap, maxHist)
            }
        }
        await this.sync.saveLocalPosition(position, { immediate: true })
        const updated = await updateLocalBook(bookId, bookPatch)
        if (updated) {
            this.lastRestoredPosition = {
                bookId,
                cfi: snapshot.cfi,
                topLineCfi: snapshot.topLineCfi || null,
            }
            let navFailed = false
            if (this.currentBookId === bookId && this.view) {
                const targetCfi = snapshot.topLineCfi || snapshot.cfi
                this.isProgrammaticNavigation = true
                this.lastSavedCfi = snapshot.cfi
                try {
                    await this.view.goTo(targetCfi)
                } catch (err) {
                    navFailed = true
                    console.error(err)
                    this.showToast('Could not jump to position')
                } finally {
                    this.isProgrammaticNavigation = false
                    this.suppressRelocateUntil = Date.now() + 500
                }
                this.renderPositions(updated)
                this.refreshDevicePositionHighlights(updated)
            }
            if (!navFailed) this.showToast('Restored position')
        }
    }

    async renderPositions(book) {
        const container = $('#positions-view')
        if (!container || !book) return
        const myId = this.sync?.deviceId || 'local'
        const contentHash = book.contentHash || book.id
        const [allDevices, peers, positions] = await Promise.all([
            getAllDeviceRecords(),
            getAllPeers(myId),
            getPositionsForBook(contentHash),
        ])
        const deviceMap = new Map(allDevices.map(d => [d.deviceId, d]))
        const pairedIds = new Set(peers.map(p => p.deviceId))
        const resolveDevName = (deviceId, fallback) => {
            if (deviceId === myId) return deviceMap.get(myId)?.name || this.sync?.deviceName || fallback || 'This device'
            return deviceMap.get(deviceId)?.name || fallback || 'Device'
        }
        if (this.currentBookId && this.currentBookId !== book.id) return
        container.innerHTML = ''
        const curFrac = this.currentBookId === book.id && typeof this.currentFraction === 'number'
            ? this.currentFraction
            : (book.progressFraction || 0)
        const locLabel = book.locationLabel || ''

        // 0. Button to open Device Sync settings dialog
        const actionsWrap = document.createElement('div')
        actionsWrap.className = 'positions-section'
        const manageBtn = document.createElement('button')
        manageBtn.className = 'btn-small btn-secondary'
        manageBtn.style.width = '100%'
        manageBtn.textContent = 'Manage Sync Devices'
        manageBtn.addEventListener('click', () => {
            this.closeModals()
            this.openSyncDialog()
        })
        actionsWrap.append(manageBtn)
        container.append(actionsWrap)

        // 1. Current position & provenance (spoiler-free: no % or total)
        const curSec = document.createElement('div')
        curSec.className = 'positions-section'
        curSec.innerHTML = '<div class="positions-heading">Current Position</div>'
        const curCard = document.createElement('div')
        curCard.className = 'position-card current'
        const src = book.activeSource
        let provenance = 'Read on this device'
        if (src?.type === 'synced') {
            provenance = `Synced from ${resolveDevName(src.deviceId, src.deviceName || 'another device')} · ${formatRelativeTime(src.syncedAt)}`
        } else if (src?.updatedAt) {
            provenance = `Read on this device · ${formatRelativeTime(src.updatedAt)}`
        }
        curCard.innerHTML = `
            <div class="position-card-top">
                <span class="device-label"></span>
            </div>
            <div class="position-card-sub"></div>
        `
        curCard.querySelector('.device-label').textContent = book.lastChapter || 'Current spot'
        curCard.querySelector('.position-card-sub').textContent = provenance
        curSec.append(curCard)
        container.append(curSec)

        // 2. Per-device last read positions (this device + currently paired peers only)
        const states = positions
            .filter(s => s?.cfi && (s.deviceId === myId || pairedIds.has(s.deviceId)))
            .sort((a, b) => (b.readAt || 0) - (a.readAt || 0))

        const devSec = document.createElement('div')
        devSec.className = 'positions-section'
        devSec.innerHTML = '<div class="positions-heading">Devices</div>'
        if (!states.length) {
            devSec.innerHTML += '<div class="drawer-empty">No device history yet.</div>'
        } else {
            const colorMap = getDeviceColorMap(states.map(s => s.deviceId), deviceMap)
            const devLocLabel = states.find(s => s.locationLabel)?.locationLabel || locLabel
            const deltaMap = buildRelativeDeltaLabels(
                states.map(s => ({ key: s.deviceId, fraction: s.fraction || 0 })),
                curFrac,
                devLocLabel,
            )

            // Relative-only mini timeline spanning earliest -> furthest device
            if (states.length >= 2) {
                const fracs = states.map(s => s.fraction || 0)
                const minFrac = Math.min(...fracs)
                const maxFrac = Math.max(...fracs)
                const span = maxFrac - minFrac
                if (span > 1e-7) {
                    const timeline = document.createElement('div')
                    timeline.className = 'positions-timeline'
                    timeline.innerHTML = `<div class="positions-timeline-track"></div>`
                    const track = timeline.querySelector('.positions-timeline-track')
                    const COLLISION_PCT = 6
                    const STAGGER_STEP_PX = 9
                    const items = states
                        .map(st => ({ st, pct: ((st.fraction || 0) - minFrac) / span * 100 }))
                        .sort((a, b) => a.pct - b.pct)

                    // Group horizontally overlapping dots into clusters and stagger vertically
                    const clusters = []
                    for (const item of items) {
                        const lastCluster = clusters[clusters.length - 1]
                        if (lastCluster && item.pct - lastCluster[lastCluster.length - 1].pct < COLLISION_PCT) {
                            lastCluster.push(item)
                        } else {
                            clusters.push([item])
                        }
                    }

                    let maxClusterSlots = 1
                    for (const cluster of clusters) {
                        const slotEnds = []
                        for (const item of cluster) {
                            let slot = slotEnds.findIndex(endPct => item.pct - endPct >= COLLISION_PCT)
                            if (slot === -1) {
                                slot = slotEnds.length
                                slotEnds.push(item.pct)
                            } else {
                                slotEnds[slot] = item.pct
                            }
                            item.slot = slot
                        }
                        const slotCount = slotEnds.length
                        if (slotCount > maxClusterSlots) maxClusterSlots = slotCount
                        for (const item of cluster) {
                            item.offsetY = (item.slot - (slotCount - 1) / 2) * STAGGER_STEP_PX
                        }
                    }

                    if (maxClusterSlots > 1) {
                        const pad = 12 + Math.ceil(((maxClusterSlots - 1) / 2) * STAGGER_STEP_PX)
                        timeline.style.paddingTop = `${pad}px`
                        timeline.style.paddingBottom = `${pad}px`
                    }

                    for (const { st, pct, offsetY } of items) {
                        const color = colorMap.get(st.deviceId) || DEVICE_POSITION_COLORS[0]
                        const isMe = st.deviceId === myId
                        const delta = isMe ? 'Here' : (deltaMap.get(st.deviceId) || 'Same spot')
                        const dot = document.createElement('span')
                        dot.className = `positions-timeline-dot${isMe ? ' is-me' : ''}`
                        dot.style.left = `${pct}%`
                        if (offsetY) dot.style.top = `calc(50% + ${offsetY}px)`
                        dot.style.backgroundColor = color
                        dot.style.color = color
                        dot.title = `${resolveDevName(st.deviceId)} (${delta})`
                        track.append(dot)
                    }
                    devSec.append(timeline)
                }
            }

            for (const st of states) {
                const card = document.createElement('div')
                card.className = 'position-card clickable'
                const isMe = st.deviceId === myId
                const label = `${resolveDevName(st.deviceId)}${isMe ? ' (this device)' : ''}`
                const delta = isMe ? 'Here' : (deltaMap.get(st.deviceId) || 'Same spot')
                const sub = [st.chapter || '', formatRelativeTime(st.readAt)]
                    .filter(Boolean).join(' · ')
                const color = colorMap.get(st.deviceId) || DEVICE_POSITION_COLORS[0]
                card.innerHTML = `
                    <div class="position-card-top">
                        <span class="device-name-row"><span class="device-color-dot"></span><span class="device-label"></span></span>
                        <div class="position-card-actions">
                            <span class="position-delta-badge"></span>
                            <button class="icon-btn position-del-btn" aria-label="Remove device position for this book" title="Remove for this book">
                                <svg class="icon" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>
                            </button>
                        </div>
                    </div>
                    <div class="position-card-sub"></div>
                `
                card.querySelector('.device-color-dot').style.backgroundColor = color
                card.querySelector('.device-label').textContent = label
                const badge = card.querySelector('.position-delta-badge')
                badge.textContent = delta
                if (!isMe) {
                    const diff = (st.fraction || 0) - curFrac
                    if (diff > 1e-7) badge.classList.add('ahead')
                    else if (diff < -1e-7) badge.classList.add('behind')
                }
                card.querySelector('.position-card-sub').textContent = sub
                card.querySelector('.position-del-btn').addEventListener('click', async e => {
                    e.stopPropagation()
                    const devName = resolveDevName(st.deviceId)
                    if (!await this.showConfirm(`Remove ${devName} from this book's synced devices? It will reappear if ${devName} saves a new position.`, { danger: true, okLabel: 'Remove' })) return
                    await this.sync.deleteDevicePositionForBook(book.contentHash, st.deviceId)
                    await this.renderPositions(book)
                })
                card.addEventListener('click', async () => {
                    await this.restoreToPosition(book.id, st)
                    this.closeModals()
                })
                devSec.append(card)
            }
        }
        container.append(devSec)

        // 3. Pre-sync recovery snapshots (bounded, zero page-turn bloat)
        const history = Array.isArray(book.positionHistory) ? book.positionHistory : []
        if (history.length) {
            const histSec = document.createElement('div')
            histSec.className = 'positions-section'
            const headingRow = document.createElement('div')
            headingRow.className = 'positions-heading-row'
            const heading = document.createElement('div')
            heading.className = 'positions-heading'
            heading.textContent = 'Previous Positions'
            heading.title = 'Positions this device was at before jumping (link, bookmark, search) or syncing from another device. Click any entry to restore.'
            const clearBtn = document.createElement('button')
            clearBtn.className = 'positions-clear-btn'
            clearBtn.textContent = 'Clear'
            clearBtn.addEventListener('click', async () => {
                if (!await this.showConfirm('Clear all previous positions for this book?', { danger: true, okLabel: 'Clear' })) return
                const updated = await updateLocalBook(book.id, { positionHistory: [] })
                if (updated) this.renderPositions(updated)
            })
            headingRow.append(heading, clearBtn)
            histSec.append(headingRow)

            const histLocLabel = history.find(s => s.locationLabel)?.locationLabel || locLabel
            const histDeltaMap = buildRelativeDeltaLabels(
                history.map((snap, idx) => ({ key: idx, fraction: snap.fraction || 0 })),
                curFrac,
                histLocLabel,
            )

            history.forEach((snap, idx) => {
                const card = document.createElement('div')
                card.className = 'position-card clickable'
                const delta = histDeltaMap.get(idx) || 'Same spot'
                const byDev = resolveDevName(snap.replacedBy?.deviceId, snap.replacedBy?.deviceName || 'another device')
                card.innerHTML = `
                    <div class="position-card-top">
                        <span class="device-label"></span>
                        <div class="position-card-actions">
                            <button class="icon-btn position-del-btn" aria-label="Delete previous position" title="Delete">
                                <svg class="icon" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>
                            </button>
                        </div>
                    </div>
                    <div class="position-card-sub"></div>
                `
                card.querySelector('.device-label').textContent = `${snap.chapter || 'Previous spot'} · ${delta}`
                const reasonText = snap.jumpReason === 'link'
                    ? 'Before following link'
                    : snap.jumpReason === 'bookmark'
                        ? 'Before jumping to bookmark'
                        : snap.jumpReason === 'search'
                            ? 'Before jumping to search result'
                            : snap.jumpReason === 'restore'
                                ? 'Before restoring position'
                                : `Before syncing from ${byDev}`
                card.querySelector('.position-card-sub').textContent =
                    `${reasonText} · ${formatRelativeTime(snap.savedAt)}`
                card.querySelector('.position-del-btn').addEventListener('click', async e => {
                    e.stopPropagation()
                    if (!await this.showConfirm('Delete this previous position?', { danger: true, okLabel: 'Delete' })) return
                    const updated = await updateLocalBook(book.id, existing => {
                        const nextHist = [...(existing.positionHistory || [])]
                        nextHist.splice(idx, 1)
                        return { positionHistory: nextHist }
                    })
                    if (updated) this.renderPositions(updated)
                })
                card.addEventListener('click', async () => {
                    await this.restoreToPosition(book.id, snap)
                    this.closeModals()
                })
                histSec.append(card)
            })
            container.append(histSec)
        }
    }

    async recordJumpPosition(reason) {
        const bookId = this.currentBookId
        if (!bookId) return
        const maxHist = this.settings?.maxPositionHistory
        if (maxHist === 0) return
        try {
            await updateLocalBook(bookId, existing => {
                if (!existing?.lastCfi) return {}
                const snap = {
                    cfi: existing.lastCfi,
                    ...(existing.lastTopLineCfi ? { topLineCfi: existing.lastTopLineCfi } : {}),
                    fraction: existing.progressFraction || 0,
                    chapter: existing.lastChapter || '',
                    locationLabel: existing.locationLabel || '',
                    savedAt: Date.now(),
                    jumpReason: reason,
                }
                const deduped = (existing.positionHistory || []).filter(h => h?.cfi !== existing.lastCfi)
                return {
                    positionHistory: pushPositionHistory(deduped, snap, maxHist),
                }
            })
        } catch (err) {
            console.warn('Failed to record jump position:', err)
        }
    }

    async openDownloadDialog(book) {
        this.downloadBookTarget = book
        this.isDownloadingBook = false
        const dialog = $('#download-book-dialog')
        $('#download-book-title').textContent = book.title || 'Untitled'
        $('#download-book-author').textContent = book.author || 'Unknown author'
        $('#download-book-size').textContent = book.fileSize ? `Size: ${formatBytes(book.fileSize)}` : ''

        const coverImg = $('#download-book-cover')
        await this.ensureCoverObjectUrl(book.coverHash)
        const coverSrc = this.getBookCoverSrc(book)
        if (coverSrc) {
            coverImg.src = coverSrc
            coverImg.classList.remove('hidden')
        } else {
            coverImg.classList.add('hidden')
        }

        const peers = await this.sync.findPeersWithBook(book.contentHash)
        const onlineHolders = peers.filter(p => p.online && p.hasBook)
        const anyOnline = peers.filter(p => p.online)
        const peersEl = $('#download-book-peers')
        if (onlineHolders.length) {
            peersEl.textContent = `Available now from: ${onlineHolders.map(p => p.name).join(', ')}`
        } else if (anyOnline.length) {
            peersEl.textContent = `Online peers: ${anyOnline.map(p => p.name).join(', ')}`
        } else if (peers.length) {
            peersEl.textContent = 'Paired devices appear offline — open the app on another device to download.'
        } else {
            peersEl.textContent = 'No paired devices connected.'
        }

        $('#download-progress-wrap').classList.add('hidden')
        $('#download-progress-fill').style.width = '0%'
        const confirmBtn = $('#download-book-confirm-btn')
        confirmBtn.disabled = !this.sync.isEnabled || peers.length === 0
        confirmBtn.textContent = 'Download'
        $('#download-book-cancel-btn').disabled = false
        $('#download-book-cancel-btn').textContent = 'Cancel'

        if (!dialog.open) dialog.showModal()
    }

    async confirmDownloadBook() {
        const book = this.downloadBookTarget
        if (!book || this.isDownloadingBook) return
        this.isDownloadingBook = true
        const confirmBtn = $('#download-book-confirm-btn')
        const cancelBtn = $('#download-book-cancel-btn')
        const progWrap = $('#download-progress-wrap')
        const progFill = $('#download-progress-fill')
        const progText = $('#download-progress-text')

        confirmBtn.disabled = true
        cancelBtn.disabled = false
        cancelBtn.textContent = 'Background'
        progWrap.classList.remove('hidden')
        progFill.style.width = '0%'
        progText.textContent = 'Requesting book from peer…'

        const dialog = $('#download-book-dialog')
        const onBackdropClick = e => {
            if (e.target === dialog) dialog.close()
        }
        dialog.addEventListener('click', onBackdropClick)

        try {
            const bookId = await this.sync.downloadBookFromPeer(book.contentHash, {
                onProgress: (received, total, transport, peerName) => {
                    if (this.downloadBookTarget?.contentHash !== book.contentHash) return
                    const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
                    progFill.style.width = `${pct}%`
                    const from = peerName ? ` from ${peerName}` : ''
                    const via = transport ? ` via ${transport}` : ''
                    progText.textContent = total > 0
                        ? `Downloading${from}${via}… ${formatBytes(received)} / ${formatBytes(total)} (${pct}%)`
                        : `Downloading${from}${via}… ${formatBytes(received)}`
                },
            })
            this.isDownloadingBook = false
            const wasOpenForBook = dialog.open && this.downloadBookTarget?.contentHash === book.contentHash
            if (wasOpenForBook) dialog.close()
            this.showToast(`Downloaded "${book.title}"`)
            await this.renderLibrary()
            if (wasOpenForBook) await this.openBook(bookId)
        } catch (err) {
            console.error(err)
            this.isDownloadingBook = false
            confirmBtn.disabled = false
            cancelBtn.disabled = false
            cancelBtn.textContent = 'Cancel'
            const msg = `Download failed: ${err?.message || err}`
            progText.textContent = msg
            const wasOpenForBook = dialog.open && this.downloadBookTarget?.contentHash === book.contentHash
            if (!wasOpenForBook) this.showToast(msg, { dismissOnClick: true })
        } finally {
            dialog.removeEventListener('click', onBackdropClick)
        }
    }

    async handleRemoveBook(book) {
        const isRemoteOnly = !book.hasFile
        const peers = await getAllPeers(this.sync?.deviceId)
        const hasPeers = this.sync?.isEnabled && peers.length > 0

        if (!isRemoteOnly) {
            // Downloaded locally: local-only removal by default
            const promptMsg = hasPeers
                ? `Remove local copy of "${book.title}"? (Synced devices will keep their copies.)`
                : `Remove "${book.title}" from your library?`
            if (!await this.showConfirm(promptMsg, { danger: true, okLabel: 'Remove' })) return
            const outcome = await this.sync.removeBookLocally(book)
            await this.renderLibrary()
            if (outcome === 'offloaded') {
                this.showToast('Removed local file (still available to download)')
            } else {
                this.showToast(`Removed "${book.title}"`)
            }
            return
        }

        // Already hidden/deleted locally (e.g. in "Show deleted" mode): permanently purge local record
        if (book.hiddenLocally) {
            if (!await this.showConfirm(`Permanently delete "${book.title}" from this device?`, { danger: true, okLabel: 'Delete' })) return
            await deleteBookCompletely(book.contentHash)
            this.sync?._gcLocalBlobs().catch(() => {})
            await this.renderLibrary()
            this.showToast(`Permanently deleted "${book.title}"`)
            return
        }

        // Not downloaded locally (synced stub): single modal to choose local-only vs all devices
        if (hasPeers && !isBookGloballyDeleted(book)) {
            const choice = await this.openAppModal({
                mode: 'choice',
                message: `Remove "${book.title}" from your library?\n\nYou can remove it on this device only, or also ask your other synced devices to delete it.`,
                cancelLabel: 'Cancel',
                altLabel: 'This device only',
                okLabel: 'All devices',
                danger: true,
            })
            if (!choice) return
            if (choice === 'ok') {
                await this.sync.proposeDeleteOnAllDevices(book)
                await this.renderLibrary()
                this.showToast('Removed here & sent delete request to synced devices')
                return
            }
        } else {
            if (!await this.showConfirm(`Remove "${book.title}" from your library?`, { danger: true, okLabel: 'Remove' })) return
        }
        await this.sync.removeBookLocally(book)
        await this.renderLibrary()
        this.showToast(`Removed "${book.title}" on this device`)
    }

    async exportBookFile(book) {
        if (!book?.id) return
        const blob = await getBookFile(book.id)
        if (!blob) {
            this.showToast('Book file is not downloaded locally')
            return
        }
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = book.fileName || `${(book.title || 'book').replace(/[\\/:*?"<>|]+/g, '_')}.epub`
        document.body.append(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    renderUploadRequestsDialog(requests) {
        const dialog = $('#upload-request-dialog')
        if (!dialog) return
        if (!requests?.length) {
            this._renderedUploadRequestKeys = []
            if (dialog.open) dialog.close()
            return
        }

        const prevUnchecked = new Set(
            Array.from(document.querySelectorAll('#upload-request-list input[type="checkbox"]:not(:checked)'))
                .map(el => el.value)
        )
        this._renderedUploadRequestKeys = requests.map(r => r.key)

        const titleEl = $('#upload-request-title')
        const summaryEl = $('#upload-request-summary')
        const singleEl = $('#upload-request-single')
        const listEl = $('#upload-request-list')
        const denyBtn = $('#upload-request-deny-btn')
        const allowBtn = $('#upload-request-allow-btn')

        if (requests.length === 1) {
            const r = requests[0]
            titleEl.textContent = 'Allow Upload?'
            const mobileNote = r.onMobileData ? ' (on mobile data)' : ''
            summaryEl.textContent = `${r.peerName} wants to download this book from this device${mobileNote}.`
            $('#upload-request-book-title').textContent = r.title || 'Untitled'
            const authorEl = $('#upload-request-book-author')
            authorEl.textContent = r.author || ''
            authorEl.classList.toggle('hidden', !r.author)
            const sizeEl = $('#upload-request-book-size')
            sizeEl.textContent = r.fileSize ? `Size: ${formatBytes(r.fileSize)}` : ''
            sizeEl.classList.toggle('hidden', !r.fileSize)

            const coverImg = $('#upload-request-cover')
            const existingSrc = r.coverHash ? this.getBookCoverSrc({ coverHash: r.coverHash }) : ''
            if (existingSrc) {
                coverImg.src = existingSrc
                coverImg.classList.remove('hidden')
            } else {
                coverImg.removeAttribute('src')
                coverImg.classList.add('hidden')
                if (r.coverHash) {
                    const targetKey = r.key
                    this.ensureCoverObjectUrl(r.coverHash).then(() => {
                        if (this._renderedUploadRequestKeys?.length === 1 && this._renderedUploadRequestKeys[0] === targetKey) {
                            const src = this.getBookCoverSrc({ coverHash: r.coverHash })
                            if (src) {
                                coverImg.src = src
                                coverImg.classList.remove('hidden')
                            }
                        }
                    }).catch(() => {})
                }
            }

            singleEl.classList.remove('hidden')
            listEl.classList.add('hidden')
            listEl.innerHTML = ''
            denyBtn.textContent = 'Deny'
            allowBtn.textContent = 'Allow'
        } else {
            titleEl.textContent = 'Allow Uploads?'
            const anyMobile = requests.some(r => r.onMobileData)
            summaryEl.textContent = `${requests.length} book upload requests are waiting${anyMobile ? ' (on mobile data)' : ''}. Select any you want to allow:`
            singleEl.classList.add('hidden')
            listEl.classList.remove('hidden')
            listEl.innerHTML = ''
            for (const r of requests) {
                const label = document.createElement('label')
                label.className = 'upload-request-item'
                const cb = document.createElement('input')
                cb.type = 'checkbox'
                cb.value = r.key
                cb.checked = !prevUnchecked.has(r.key)
                const text = document.createElement('div')
                text.className = 'delete-proposal-text'
                const bookTitle = document.createElement('div')
                bookTitle.className = 'delete-proposal-title'
                bookTitle.textContent = r.title || 'Untitled'
                const sub = document.createElement('div')
                sub.className = 'upload-request-sub'
                const parts = [`Requested by ${r.peerName}`]
                if (r.fileSize) parts.push(formatBytes(r.fileSize))
                if (r.author) parts.push(r.author)
                sub.textContent = parts.join(' · ')
                text.append(bookTitle, sub)
                label.append(cb, text)
                listEl.append(label)
            }
            denyBtn.textContent = 'Deny All'
            allowBtn.textContent = 'Allow Selected'
        }

        if (!dialog.open) dialog.showModal()
    }

    openDeleteProposalsDialog(proposals) {
        if (!proposals?.length) return
        const dialog = $('#delete-proposals-dialog')
        const list = $('#delete-proposals-list')
        list.innerHTML = ''
        for (const p of proposals) {
            const label = document.createElement('label')
            label.className = 'delete-proposal-item'
            const cb = document.createElement('input')
            cb.type = 'checkbox'
            cb.value = p.key
            cb.checked = true
            const text = document.createElement('div')
            text.className = 'delete-proposal-text'
            const titleEl = document.createElement('div')
            titleEl.className = 'delete-proposal-title'
            titleEl.textContent = p.title || 'Untitled'
            const subEl = document.createElement('div')
            subEl.className = 'sync-hint'
            const localNote = p.hasFile ? 'downloaded here' : 'not downloaded here'
            subEl.textContent = `${p.author ? `${p.author} · ` : ''}Deleted on ${p.deviceName || 'another device'} (${localNote})`
            text.append(titleEl, subEl)
            label.append(cb, text)
            list.append(label)
        }
        if (!dialog.open) dialog.showModal()
    }

    openRejoinReconcileDialog({ isStaleRejoin, fromGen, toGen, remoteOnlyBooks = [], localOnlyBooks = [] }) {
        const dialog = $('#rejoin-reconcile-dialog')
        const title = $('#rejoin-reconcile-title')
        const summary = $('#rejoin-reconcile-summary')
        const remoteSection = $('#rejoin-remote-section')
        const remoteHeading = $('#rejoin-remote-heading')
        const remoteList = $('#rejoin-remote-list')
        const localSection = $('#rejoin-local-section')
        const localHeading = $('#rejoin-local-heading')
        const localList = $('#rejoin-local-list')

        title.textContent = isStaleRejoin
            ? (fromGen && fromGen < toGen ? 'Sync History Compacted' : 'Rejoining Sync Group')
            : 'Reconcile Library'
        const parts = []
        if (remoteOnlyBooks.length) {
            parts.push(`${remoteOnlyBooks.length} book${remoteOnlyBooks.length === 1 ? '' : 's'} in the sync group not on this device`)
        }
        if (localOnlyBooks.length) {
            parts.push(`${localOnlyBooks.length} book${localOnlyBooks.length === 1 ? '' : 's'} on this device not in the sync group`)
        }
        summary.textContent = isStaleRejoin
            ? (fromGen && fromGen < toGen
                ? `This device is on generation ${fromGen}, while the sync group is on generation ${toGen}. Found ${parts.join(' and ')}.`
                : `Rejoining your previous sync group (generation ${toGen}). Found ${parts.join(' and ')}.`)
            : `Joining an existing sync group. Found ${parts.join(' and ')}.`

        remoteList.innerHTML = ''
        remoteSection.classList.toggle('hidden', remoteOnlyBooks.length === 0)
        if (remoteOnlyBooks.length > 0) {
            remoteHeading.textContent = `From sync group — will be added here (${remoteOnlyBooks.length})`
            for (const b of remoteOnlyBooks) {
                const row = document.createElement('div')
                row.className = 'delete-proposal-item'
                const text = document.createElement('div')
                text.className = 'delete-proposal-text'
                const titleEl = document.createElement('div')
                titleEl.className = 'delete-proposal-title'
                titleEl.textContent = b.title || 'Untitled'
                text.append(titleEl)
                if (b.author) {
                    const subEl = document.createElement('div')
                    subEl.className = 'sync-hint'
                    subEl.textContent = b.author
                    text.append(subEl)
                }
                row.append(text)
                remoteList.append(row)
            }
        }

        localList.innerHTML = ''
        localSection.classList.toggle('hidden', localOnlyBooks.length === 0)
        if (localOnlyBooks.length > 0) {
            localHeading.textContent = `Only on this device — check to keep & sync, uncheck to remove (${localOnlyBooks.length})`
            for (const b of localOnlyBooks) {
                const label = document.createElement('label')
                label.className = 'delete-proposal-item'
                const cb = document.createElement('input')
                cb.type = 'checkbox'
                cb.value = b.contentHash
                cb.checked = Boolean(b.defaultKeep)
                const text = document.createElement('div')
                text.className = 'delete-proposal-text'
                const titleEl = document.createElement('div')
                titleEl.className = 'delete-proposal-title'
                titleEl.textContent = b.title || 'Untitled'
                const subEl = document.createElement('div')
                subEl.className = 'sync-hint'
                const statusNote = b.previouslySynced
                    ? 'Previously synced — likely deleted while offline'
                    : 'Added on this device'
                subEl.textContent = `${b.author ? `${b.author} · ` : ''}${statusNote}`
                text.append(titleEl, subEl)
                label.append(cb, text)
                localList.append(label)
            }
        }

        if (!dialog.open) dialog.showModal()
    }
}

const app = new FoliatePWA()
app.init()
