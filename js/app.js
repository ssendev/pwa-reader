import { makeBook } from '../foliate-js/view.js'
import { createTOCView } from '../foliate-js/ui/tree.js'
import {
    DEFAULT_SETTINGS,
    getAllBooks,
    getBook,
    saveBook,
    updateBookProgress,
    deleteBook,
    getSettings,
    saveSettings,
} from './db.js'

const $ = sel => document.querySelector(sel)
const percentFormat = new Intl.NumberFormat('en', { style: 'percent' })
const IMPORT_VERSION = 3

const THEMES = {
    light: { bg: '#ffffff', fg: '#1a1a1a', menuBg: '#f5f5f5', accent: '#2e7d32', accentText: '#ffffff', link: '#1a73e8', scheme: 'light' },
    sepia: { bg: '#f4ecd8', fg: '#3b2f2f', menuBg: '#f8f2e2', accent: '#2e7d32', accentText: '#ffffff', link: '#8b4513', scheme: 'light' },
    dark: { bg: '#1e1e1e', fg: '#e4e4e4', menuBg: '#2c2c2c', accent: '#4caf50', accentText: '#2c2c2c', link: '#8ab4f8', scheme: 'dark' },
    'warm-dark': { bg: '#1d1a16', fg: '#dcd2c0', menuBg: '#2c2721', accent: '#66bb6a', accentText: '#2c2721', link: '#d4a373', scheme: 'dark' },
    amoled: { bg: '#000000', fg: '#e0e0e0', menuBg: '#181818', accent: '#4caf50', accentText: '#181818', link: '#8ab4f8', scheme: 'dark' },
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

function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
    })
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
        const accentText = custom.accentText || '#ffffff'
        const dark = isDarkHex(bg)
        return { bg, fg, menuBg, menuFg, accent, accentText, link: accent, scheme: dark ? 'dark' : 'light' }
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

function getFontSpec(settings) {
    let fontFace = ''
    let font = FONT_FAMILIES[settings.fontFamily] || FONT_FAMILIES.serif
    if (settings.fontFamily === 'custom') {
        if (settings.customFontCSS && settings.customFontName?.trim()) {
            const safeName = settings.customFontName.trim().replace(/["\\]/g, '')
            fontFace = settings.customFontCSS
            font = `"${safeName}", serif`
        } else if (settings.customFontDataUrl) {
            fontFace = `@font-face { font-family: "ReaderCustomFont"; src: url("${settings.customFontDataUrl}"); }`
            font = '"ReaderCustomFont", serif'
        } else if (settings.customFontName?.trim()) {
            const safeName = settings.customFontName.trim().replace(/["\\]/g, '')
            font = `"${safeName}", serif`
        }
    }
    return { fontFace, font }
}

function getReaderCSS(settings) {
    const t = getThemeColors(settings)
    const { fontFace, font } = getFontSpec(settings)
    const darkImgCSS = t.scheme === 'dark'
        ? (settings.darkImages === 'invert'
            ? 'img, svg image { filter: invert(1) hue-rotate(180deg) !important; }'
            : settings.darkImages === 'dim'
                ? 'img, svg image { filter: brightness(0.8) !important; }'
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
    coverObjectUrls = []
    toolbarsVisible = true
    contextBook = null
    lastDrawerTab = 'toc'
    drawerScrollTops = {}
    drawerOpenedByHover = false

    async init() {
        this.settings = await getSettings()
        this.applyThemeUI()
        this.bindEvents()
        this.registerServiceWorker()
        this.handleLaunchQueue()
        await this.renderLibrary()
        await this.syncFromHash()
    }

    getBookIdFromHash() {
        const match = location.hash.match(/^#\/book\/([^/?#]+)/)
        return match ? decodeURIComponent(match[1]) : null
    }

    async syncFromHash() {
        const id = this.getBookIdFromHash()
        if (id) {
            if (this.currentBookId !== id) {
                const record = await getBook(id)
                if (record) {
                    await this.openBook(id, { updateHash: false })
                } else {
                    history.replaceState(null, '', location.pathname + location.search)
                }
            }
        } else if (this.currentBookId) {
            await this.closeReader({ updateHash: false })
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

    async requestPersistentStorage() {
        if (!navigator.storage?.persist) return
        try {
            const already = await navigator.storage.persisted?.()
            if (!already) await navigator.storage.persist()
        } catch (err) {
            console.warn('Persistent storage request failed:', err)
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

    showToast(msg) {
        const el = $('#toast')
        el.textContent = msg
        el.classList.add('show')
        clearTimeout(this._toastTimer)
        this._toastTimer = setTimeout(() => el.classList.remove('show'), 2600)
    }

    bindEvents() {
        const fileInput = $('#file-input')
        const onAddClick = () => {
            this.requestPersistentStorage()
            fileInput.click()
        }
        $('#add-book-btn').addEventListener('click', onAddClick)
        $('#empty-add-btn').addEventListener('click', onAddClick)

        $('#library-settings-btn').addEventListener('click', () => this.openSheet())
        const aboutDialog = $('#about-dialog')
        $('#about-btn').addEventListener('click', () => aboutDialog.showModal())
        $('#about-close-btn').addEventListener('click', () => aboutDialog.close())
        aboutDialog.addEventListener('click', e => {
            if (e.target === aboutDialog) aboutDialog.close()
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
        $('#fullscreen-btn').addEventListener('click', () => {
            if (document.fullscreenElement) {
                document.exitFullscreen?.().catch(() => {})
            } else {
                document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {})
            }
        })
        $('#settings-btn').addEventListener('click', () => this.openSheet())
        $('#drawer-close-btn').addEventListener('click', () => this.closeModals())
        $('#overlay').addEventListener('click', () => this.closeModals())
        $('#overlay').addEventListener('mouseenter', () => {
            if (this.drawerOpenedByHover && $('#toc-drawer').classList.contains('show')) {
                this.closeModals()
            }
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
                const current = getThemeColors(this.settings)
                const existingCustom = getCustomTheme(this.settings)
                const prevLabel = existingCustom?.name || THEME_LABELS[resolveTheme(this.settings.theme)] || 'Theme'
                this.updateSettings({
                    theme: 'custom-draft',
                    customDraft: {
                        name: `Custom ${prevLabel}`,
                        bg: current.bg,
                        fg: current.fg,
                        menuBg: current.menuBg,
                        menuFg: current.menuFg,
                        accent: current.accent,
                        accentText: current.accentText,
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
                const list = (this.settings.customThemes || []).map(t =>
                    t.id === id ? { ...t, ...patch } : t)
                this.updateSettings({ customThemes: list })
            }
        }

        $('#custom-name').addEventListener('input', e => updateActiveCustom({ name: e.target.value }))
        $('#custom-bg').addEventListener('input', e => updateActiveCustom({ bg: e.target.value }))
        $('#custom-fg').addEventListener('input', e => updateActiveCustom({ fg: e.target.value }))
        $('#custom-menu').addEventListener('input', e => updateActiveCustom({ menuBg: e.target.value }))
        $('#custom-menu-fg').addEventListener('input', e => updateActiveCustom({ menuFg: e.target.value }))
        $('#custom-accent').addEventListener('input', e => updateActiveCustom({ accent: e.target.value }))
        $('#custom-accent-text').addEventListener('input', e => updateActiveCustom({ accentText: e.target.value }))

        $('#custom-save-btn').addEventListener('click', () => {
            if (this.settings.theme === 'custom-draft') {
                const draft = this.settings.customDraft || {}
                const id = `${Date.now().toString(36)}`
                const saved = {
                    id,
                    name: (draft.name || '').trim() || 'Custom',
                    bg: draft.bg || '#f4ecd8',
                    fg: draft.fg || '#3b2f2f',
                    menuBg: draft.menuBg || draft.bg || '#f8f2e2',
                    menuFg: draft.menuFg || draft.fg || '#3b2f2f',
                    accent: draft.accent || '#2e7d32',
                    accentText: draft.accentText || '#ffffff',
                }
                const list = [...(this.settings.customThemes || []), saved]
                this.updateSettings({ theme: `custom:${id}`, customThemes: list })
                this.showToast(`Saved "${saved.name}"`)
            } else if (this.settings.theme?.startsWith('custom:')) {
                this.showToast('Theme updated')
            }
        })

        $('#custom-delete-btn').addEventListener('click', () => {
            if (!this.settings.theme?.startsWith('custom:')) return
            const id = this.settings.theme.slice(7)
            const target = (this.settings.customThemes || []).find(t => t.id === id)
            if (!confirm(`Delete theme "${target?.name || 'Custom'}"?`)) return
            const list = (this.settings.customThemes || []).filter(t => t.id !== id)
            this.updateSettings({ theme: 'system', customThemes: list })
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
            this.updateSettings({ fontSize: Math.max(6, this.settings.fontSize - 1) }))
        bindStepperInput('#font-size-val', 'fontSize', 6, 64)
        $('#font-inc').addEventListener('click', () =>
            this.updateSettings({ fontSize: Math.min(64, this.settings.fontSize + 1) }))

        $('#ui-font-dec').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.max(6, (this.settings.uiFontSize || 16) - 1) }))
        bindStepperInput('#ui-font-size-val', 'uiFontSize', 6, 48)
        $('#ui-font-inc').addEventListener('click', () =>
            this.updateSettings({ uiFontSize: Math.min(48, (this.settings.uiFontSize || 16) + 1) }))

        $('#book-size-dec').addEventListener('click', () => {
            const cur = this.settings.bookSize || DEFAULT_SETTINGS.bookSize
            const step = cur > 20 ? 5 : 1
            this.updateSettings({ bookSize: Math.max(3, +(cur - step).toFixed(1)) })
        })
        bindStepperInput('#book-size-val', 'bookSize', 3, 120, 1)
        $('#book-size-inc').addEventListener('click', () => {
            const cur = this.settings.bookSize || DEFAULT_SETTINGS.bookSize
            const step = cur >= 20 ? 5 : 1
            this.updateSettings({ bookSize: Math.min(120, +(cur + step).toFixed(1)) })
        })

        $('#lh-dec').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.max(1.1, +(this.settings.lineHeight - 0.1).toFixed(1)) }))
        bindStepperInput('#lh-val', 'lineHeight', 1.1, 2.2, 1)
        $('#lh-inc').addEventListener('click', () =>
            this.updateSettings({ lineHeight: Math.min(2.2, +(this.settings.lineHeight + 0.1).toFixed(1)) }))

        $('#ls-dec').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.max(-0.04, +((this.settings.letterSpacing || 0) - 0.02).toFixed(2)) }))
        bindStepperInput('#ls-val', 'letterSpacing', -0.04, 0.2, 2)
        $('#ls-inc').addEventListener('click', () =>
            this.updateSettings({ letterSpacing: Math.min(0.2, +((this.settings.letterSpacing || 0) + 0.02).toFixed(2)) }))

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
            this.updateSettings({ fontWeight: Math.max(300, (this.settings.fontWeight || 400) - 100) }))
        bindStepperInput('#fw-val', 'fontWeight', 300, 700)
        $('#fw-inc').addEventListener('click', () =>
            this.updateSettings({ fontWeight: Math.min(700, (this.settings.fontWeight || 400) + 100) }))

        $('#ps-dec').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.max(0, +((this.settings.paragraphSpacing ?? 0.5) - 0.1).toFixed(1)) }))
        bindStepperInput('#ps-val', 'paragraphSpacing', 0, 2, 1)
        $('#ps-inc').addEventListener('click', () =>
            this.updateSettings({ paragraphSpacing: Math.min(2, +((this.settings.paragraphSpacing ?? 0.5) + 0.1).toFixed(1)) }))

        $('#mw-dec').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.max(400, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) - 40) }))
        bindStepperInput('#mw-val', 'maxWidth', 400, 1600)
        $('#mw-inc').addEventListener('click', () =>
            this.updateSettings({ maxWidth: Math.min(1600, (this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth) + 40) }))

        $('#mh-dec').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.max(400, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) - 40) }))
        bindStepperInput('#mh-val', 'maxHeight', 400, 2400)
        $('#mh-inc').addEventListener('click', () =>
            this.updateSettings({ maxHeight: Math.min(2400, (this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight) + 40) }))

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

        $('#mx-dec').addEventListener('click', () =>
            this.updateSettings({ marginX: Math.max(0, (this.settings.marginX ?? DEFAULT_SETTINGS.marginX) - 1) }))
        bindStepperInput('#mx-val', 'marginX', 0, 25)
        $('#mx-inc').addEventListener('click', () =>
            this.updateSettings({ marginX: Math.min(25, (this.settings.marginX ?? DEFAULT_SETTINGS.marginX) + 1) }))

        $('#my-dec').addEventListener('click', () =>
            this.updateSettings({ marginY: Math.max(0, (this.settings.marginY ?? DEFAULT_SETTINGS.marginY) - 1) }))
        bindStepperInput('#my-val', 'marginY', 0, 25)
        $('#my-inc').addEventListener('click', () =>
            this.updateSettings({ marginY: Math.min(25, (this.settings.marginY ?? DEFAULT_SETTINGS.marginY) + 1) }))

        const fontSelect = $('#font-select')
        fontSelect.addEventListener('change', e => {
            const val = e.target.value
            if (val === 'serif' || val === 'sans' || val === 'mono') {
                this.updateSettings({
                    fontFamily: val,
                    customFontName: '',
                    customFontDataUrl: null,
                    customFontCSS: null,
                })
            } else if (val.startsWith('saved:')) {
                const id = val.slice(6)
                const found = (this.settings.customFonts || []).find(f => f.id === id)
                if (!found) return
                this.updateSettings({
                    fontFamily: 'custom',
                    customFontName: found.name,
                    customFontDataUrl: found.dataUrl || null,
                    customFontCSS: found.css || null,
                })
            } else if (val.startsWith('sys:')) {
                this.updateSettings({
                    fontFamily: 'custom',
                    customFontName: val.slice(4),
                    customFontDataUrl: null,
                    customFontCSS: null,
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
                customFontName: e.target.value,
                lastSystemFont: e.target.value,
                customFontDataUrl: null,
                customFontCSS: null,
            })
        })

        $('#saved-font-delete-btn').addEventListener('click', () => {
            const val = fontSelect.value
            if (!val.startsWith('saved:')) return
            const id = val.slice(6)
            const list = this.settings.customFonts || []
            const target = list.find(f => f.id === id)
            if (!target) return
            if (!confirm(`Delete saved font "${target.name}"?`)) return
            const nextList = list.filter(f => f.id !== id)
            this.updateSettings({
                customFonts: nextList,
                fontFamily: 'serif',
                customFontName: '',
                customFontDataUrl: null,
                customFontCSS: null,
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
                const dataUrl = await blobToDataURL(file)
                const name = file.name.replace(/\.[^.]+$/, '')
                const existing = (this.settings.customFonts || []).filter(f => f.name !== name)
                const entry = { id: Date.now().toString(36), name, dataUrl, css: null }
                await this.updateSettings({
                    fontFamily: 'custom',
                    customFontName: name,
                    customFontDataUrl: dataUrl,
                    customFontCSS: null,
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

        $('#menu-side-picker').addEventListener('click', e => {
            const btn = e.target.closest('[data-menu-side]')
            if (!btn) return
            this.updateSettings({ menuSide: btn.dataset.menuSide })
        })

        // Edge hover & swipe to open drawer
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

        // Keyboard arrow adjustment for focused steppers (buttons only, not number inputs)
        $('#settings-sheet').addEventListener('keydown', e => {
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
            await updateBookProgress(book.id, { completed: !book.completed })
            await this.renderLibrary()
        })
        $('#ctx-remove-btn').addEventListener('click', async () => {
            const book = this.contextBook
            this.closeContextMenu()
            if (!book) return
            if (confirm(`Remove "${book.title}" from your library?`)) {
                await deleteBook(book.id)
                await this.renderLibrary()
            }
        })
        document.addEventListener('click', e => {
            if (!e.target.closest('#book-context-menu')) this.closeContextMenu()
        })
        $('#library-main').addEventListener('scroll', () => this.closeContextMenu(), { passive: true })

        document.addEventListener('keydown', e => this.handleKeydown(e))
        window.addEventListener('hashchange', () => this.syncFromHash())
        window.addEventListener('resize', () => {
            this.updateAppBarLayout()
            this.applyRendererLayout()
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
                this.view?.renderer?.setStyles?.(getReaderCSS(this.settings))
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
        $('#ctx-completed-btn').textContent = book.completed ? 'Mark as unread' : 'Mark as completed'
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

    applyThemeUI() {
        const custom = getCustomTheme(this.settings)
        const isCustom = Boolean(custom)
        const t = getThemeColors(this.settings)
        const root = document.documentElement
        if (isCustom) {
            root.dataset.theme = t.scheme === 'dark' ? 'dark' : 'light'
            root.style.setProperty('--bg', t.bg)
            root.style.setProperty('--text', t.fg)
            root.style.setProperty('--surface-elevated', t.menuBg)
            root.style.setProperty('--surface', t.bg)
            root.style.setProperty('--menu-text', t.menuFg)
            root.style.setProperty('--text-muted', `color-mix(in srgb, ${t.menuFg} 68%, ${t.menuBg})`)
            root.style.setProperty('--border', `color-mix(in srgb, ${t.menuFg} 18%, transparent)`)
            root.style.setProperty('--active-bg', `color-mix(in srgb, ${t.menuFg} 12%, transparent)`)
            root.style.setProperty('--accent', t.accent)
            root.style.setProperty('--accent-text', t.accentText)
        } else {
            root.dataset.theme = resolveTheme(this.settings.theme)
            root.style.removeProperty('--bg')
            root.style.removeProperty('--text')
            root.style.removeProperty('--surface-elevated')
            root.style.removeProperty('--surface')
            root.style.removeProperty('--menu-text')
            root.style.removeProperty('--text-muted')
            root.style.removeProperty('--border')
            root.style.removeProperty('--active-bg')
            root.style.removeProperty('--accent')
            root.style.removeProperty('--accent-text')
        }
        const { fontFace, font } = getFontSpec(this.settings)
        root.style.setProperty('--reader-font', font)
        let fontStyleEl = document.getElementById('custom-font-style')
        if (!fontStyleEl) {
            fontStyleEl = document.createElement('style')
            fontStyleEl.id = 'custom-font-style'
            document.head.append(fontStyleEl)
        }
        fontStyleEl.textContent = fontFace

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
            $('#custom-menu').value = t.menuBg
            $('#custom-menu-fg').value = t.menuFg
            $('#custom-accent').value = t.accent
            $('#custom-accent-text').value = t.accentText
            $('#custom-delete-btn').classList.toggle('hidden', this.settings.theme === 'custom-draft')
        }
        const uiSize = this.settings.uiFontSize || DEFAULT_SETTINGS.uiFontSize
        root.style.fontSize = `${uiSize}px`
        const padT = Math.min(1, Math.max(0, (uiSize - 16) / (48 - 16)))
        root.style.setProperty('--btn-pad-y', `${(0.38 - padT * 0.18).toFixed(3)}rem`)
        root.style.setProperty('--btn-pad-x', `${(0.75 - padT * 0.25).toFixed(3)}rem`)
        const bookSize = this.settings.bookSize || DEFAULT_SETTINGS.bookSize
        root.style.setProperty('--book-size', `${bookSize}rem`)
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
        const my = this.settings.marginY > 25 ? DEFAULT_SETTINGS.marginY : (this.settings.marginY ?? DEFAULT_SETTINGS.marginY)
        setStepperVal('#mx-val', this.settings.marginX ?? DEFAULT_SETTINGS.marginX, DEFAULT_SETTINGS.marginX)
        setStepperVal('#my-val', my, DEFAULT_SETTINGS.marginY)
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
            opt.textContent = `${f.name} (${f.css ? 'Google' : 'File'})`
            if (this.settings.fontFamily === 'custom' && f.name === this.settings.customFontName
                && (this.settings.customFontDataUrl || this.settings.customFontCSS)) {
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

            // Download every font file URL and inline it as a data URL so Google is never contacted again
            const urls = [...new Set([...css.matchAll(/url\((https:\/\/[^)]+)\)/g)].map(m => m[1]))]
            if (!urls.length) throw new Error('No font files found')
            for (const url of urls) {
                const fontRes = await fetch(url)
                if (!fontRes.ok) continue
                const dataUrl = await blobToDataURL(await fontRes.blob())
                css = css.split(url).join(dataUrl)
            }

            const existing = (this.settings.customFonts || []).filter(f => f.name !== finalName)
            const entry = { id: Date.now().toString(36), name: finalName, dataUrl: null, css }
            await this.updateSettings({
                fontFamily: 'custom',
                customFontName: finalName,
                customFontDataUrl: null,
                customFontCSS: css,
                customFonts: [...existing, entry],
            })
            $('#custom-font-name').value = finalName
            this.showToast(`Saved "${finalName}" offline`)
        } catch (err) {
            console.error(err)
            this.showToast(`Could not load "${parsedName || 'font'}" from Google Fonts`)
        }
    }

    applyRendererLayout() {
        if (!this.view?.renderer) return
        const mx = this.settings.marginX ?? DEFAULT_SETTINGS.marginX
        const myPct = this.settings.marginY > 25 ? DEFAULT_SETTINGS.marginY : (this.settings.marginY ?? DEFAULT_SETTINGS.marginY)
        const myPx = Math.round(window.innerHeight * myPct / 100)
        const mw = this.settings.maxWidth || DEFAULT_SETTINGS.maxWidth
        const mh = this.settings.maxHeight || DEFAULT_SETTINGS.maxHeight
        const cols = this.settings.maxColumns || DEFAULT_SETTINGS.maxColumns
        this.view.renderer.setAttribute('flow', this.settings.flow)
        this.view.renderer.setAttribute('gap', `${mx}%`)
        this.view.renderer.setAttribute('margin', `${myPx}px`)
        this.view.renderer.setAttribute('max-inline-size', `${mw}px`)
        this.view.renderer.setAttribute('max-block-size', `${mh}px`)
        this.view.renderer.setAttribute('max-column-count', `${cols}`)
        if (this.settings.animated) this.view.renderer.setAttribute('animated', '')
        else this.view.renderer.removeAttribute('animated')
    }

    async updateSettings(patch) {
        this.settings = { ...this.settings, ...patch }
        await saveSettings(this.settings)
        this.applyThemeUI()
        if (this.view?.renderer) {
            this.view.renderer.setStyles?.(getReaderCSS(this.settings))
            if (patch.flow !== undefined || patch.marginX !== undefined || patch.marginY !== undefined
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
            let coverDataUrl = null
            try {
                const coverBlob = await extractCoverBlob(book)
                if (coverBlob && coverBlob.size > 0) {
                    coverDataUrl = await blobToDataURL(coverBlob)
                }
            } catch { /* ignore missing cover */ }
            book.destroy?.()

            const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
            await saveBook({
                id,
                title,
                author,
                coverDataUrl,
                importVersion: IMPORT_VERSION,
                fileBlob: file,
                fileName: file.name,
                addedAt: Date.now(),
                lastOpenedAt: Date.now(),
                progressFraction: 0,
                lastCfi: null,
                locationLabel: '',
            })

            await this.renderLibrary()
            this.showToast(`Added "${title}"`)
            if (openAfter) {
                await this.openBook(id)
            }
        } catch (err) {
            console.error(err)
            this.showToast(`Could not open ${file.name}`)
        }
    }

    async renderLibrary() {
        this.coverObjectUrls.forEach(url => URL.revokeObjectURL(url))
        this.coverObjectUrls = []

        const books = await getAllBooks()
        const grid = $('#book-grid')
        const empty = $('#empty-state')
        grid.innerHTML = ''

        if (!books.length) {
            empty.classList.remove('hidden')
            return
        }
        empty.classList.add('hidden')

        for (const book of books) {
            const card = document.createElement('article')
            card.className = 'book-card'

            let longPressTimer = null
            let longPressed = false
            let pressX = 0
            let pressY = 0

            card.addEventListener('contextmenu', e => {
                e.preventDefault()
                this.openContextMenu(book, e.clientX, e.clientY)
            })

            card.addEventListener('touchstart', e => {
                if (e.touches.length !== 1) return
                longPressed = false
                pressX = e.touches[0].clientX
                pressY = e.touches[0].clientY
                longPressTimer = setTimeout(() => {
                    longPressed = true
                    this.openContextMenu(book, pressX, pressY)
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
                this.openBook(book.id)
            })

            const coverWrap = document.createElement('div')
            coverWrap.className = 'book-cover-wrap'

            const coverSrc = (book.coverDataUrl?.startsWith('data:image/') ? book.coverDataUrl : null)
                || (book.coverBlob && book.coverBlob.size > 0 && book.coverBlob.type?.startsWith('image/') ? URL.createObjectURL(book.coverBlob) : null)

            if (coverSrc) {
                if (coverSrc.startsWith('blob:')) this.coverObjectUrls.push(coverSrc)
                const img = document.createElement('img')
                img.src = coverSrc
                img.alt = book.title
                img.onerror = () => {
                    img.remove()
                    const fb = document.createElement('div')
                    fb.className = 'book-cover-fallback'
                    fb.innerHTML = `<div class="fallback-title"></div><div class="fallback-author"></div>`
                    fb.querySelector('.fallback-title').textContent = book.title
                    fb.querySelector('.fallback-author').textContent = book.author
                    coverWrap.prepend(fb)
                }
                coverWrap.append(img)
            } else {
                const fb = document.createElement('div')
                fb.className = 'book-cover-fallback'
                fb.innerHTML = `
                    <div class="fallback-title"></div>
                    <div class="fallback-author"></div>
                `
                fb.querySelector('.fallback-title').textContent = book.title
                fb.querySelector('.fallback-author').textContent = book.author
                coverWrap.append(fb)
            }

            const pct = Math.round((book.progressFraction || 0) * 100)
            if (this.settings.showLibraryProgress && pct > 0) {
                const bar = document.createElement('div')
                bar.className = 'book-progress-bar'
                bar.innerHTML = `<div class="book-progress-fill" style="width:${pct}%"></div>`
                coverWrap.append(bar)
            }

            if (book.completed) {
                const badge = document.createElement('div')
                badge.className = 'book-completed-badge'
                badge.title = 'Completed'
                badge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>`
                coverWrap.append(badge)
            }

            const info = document.createElement('div')
            info.className = 'book-info'
            info.innerHTML = `
                <div class="book-title"></div>
                <div class="book-meta">
                    <span class="book-author"></span>
                    ${this.settings.showLibraryProgress ? `<span>${pct}%</span>` : ''}
                </div>
            `
            info.querySelector('.book-title').textContent = book.title
            info.querySelector('.book-author').textContent = book.author || 'Unknown'

            card.append(coverWrap, info)
            grid.append(card)
        }
    }

    async openBook(id, { updateHash = true } = {}) {
        const record = await getBook(id)
        if (!record) return

        this.currentBookId = id
        this.currentCfi = record.lastCfi || null
        this.currentBookmarks = Array.isArray(record.bookmarks) ? [...record.bookmarks] : []
        this.renderBookmarks()
        this.updateBookmarkButton()
        $('#search-results').innerHTML = ''
        $('#search-input').value = ''
        if (updateHash && this.getBookIdFromHash() !== id) {
            location.hash = `#/book/${encodeURIComponent(id)}`
        }
        await updateBookProgress(id, { lastOpenedAt: Date.now() })

        $('#library-view').classList.remove('active')
        $('#reader-view').classList.add('active')
        this.setToolbarsVisible(false)

        const container = $('#reader-container')
        container.innerHTML = ''
        const view = document.createElement('foliate-view')
        container.append(view)
        this.view = view

        const file = record.fileBlob instanceof File
            ? record.fileBlob
            : new File([record.fileBlob], record.fileName || 'book.epub')

        await view.open(file)

        view.addEventListener('load', e => this.onSectionLoad(e))
        view.addEventListener('relocate', e => this.onRelocate(e))

        this.applyRendererLayout()
        view.renderer.setStyles?.(getReaderCSS(this.settings))

        // Restore last reading position or start at beginning
        if (record.lastCfi) {
            await view.init({ lastLocation: record.lastCfi })
        } else {
            await view.init({})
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
        let coverSrc = (record.coverDataUrl?.startsWith('data:image/') ? record.coverDataUrl : null)
            || (record.coverBlob && record.coverBlob.size > 0 && record.coverBlob.type?.startsWith('image/') ? URL.createObjectURL(record.coverBlob) : null)
        if (!coverSrc && (record.importVersion || 0) < IMPORT_VERSION) {
            extractCoverBlob(book).then(async blob => {
                const dataUrl = blob ? await blobToDataURL(blob) : null
                await updateBookProgress(id, { coverDataUrl: dataUrl, importVersion: IMPORT_VERSION })
                if (dataUrl && this.currentBookId === id) drawerCover.src = dataUrl
            }).catch(() => {})
        }
        if (coverSrc) {
            if (coverSrc.startsWith('blob:')) this.coverObjectUrls.push(coverSrc)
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
                this.view.goTo(href).catch(err => console.error(err))
                this.closeModals()
            })
            tocContainer.append(this.tocView.element)
        } else {
            tocContainer.innerHTML = '<p style="padding:12px;color:var(--text-muted)">No table of contents.</p>'
        }
    }

    onSectionLoad({ detail: { doc } }) {
        doc.addEventListener('keydown', e => this.handleKeydown(e))

        // Touch swipe & tap-zone navigation inside the book document
        let touchStartX = 0
        let touchStartY = 0
        let touchStartViewportX = 0
        let touchStartTime = 0

        doc.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return
            touchStartX = e.touches[0].screenX
            touchStartY = e.touches[0].screenY
            const rect = doc.defaultView?.frameElement?.getBoundingClientRect()
            touchStartViewportX = rect ? rect.left + e.touches[0].clientX : e.touches[0].clientX
            touchStartTime = Date.now()
        }, { passive: true })

        doc.addEventListener('touchend', e => {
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

            // Horizontal swipe in paginated mode
            if (this.settings.flow === 'paginated' && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 500) {
                if (dx < 0) this.view.goRight()
                else this.view.goLeft()
            }
        }, { passive: true })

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

    handleReaderClick(viewportX, viewportY) {
        const ratioY = viewportY / window.innerHeight
        if (ratioY < 0.15 || ratioY > 0.85) {
            this.setToolbarsVisible(!this.toolbarsVisible)
            return
        }
        const ratioX = viewportX / window.innerWidth
        if (ratioX < 0.25) {
            this.view.goLeft()
        } else if (ratioX > 0.75) {
            this.view.goRight()
        } else {
            this.setToolbarsVisible(!this.toolbarsVisible)
        }
    }

    onRelocate({ detail }) {
        const { fraction, location, tocItem, pageItem, cfi } = detail
        this.currentCfi = cfi || null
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
            const atEnd = (fraction || 0) >= 0.99
                || (location?.total > 0 && location?.current >= location.total)
            const updates = {
                progressFraction: fraction || 0,
                lastCfi: cfi || null,
                locationLabel: loc,
                lastOpenedAt: Date.now(),
            }
            if (atEnd) updates.completed = true
            updateBookProgress(this.currentBookId, updates)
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
        if (tabName === 'search') return $('#search-results')
        return null
    }

    switchDrawerTab(tabName) {
        const prevEl = this.getDrawerScrollEl(this.lastDrawerTab)
        if (prevEl) this.drawerScrollTops[this.lastDrawerTab] = prevEl.scrollTop

        this.lastDrawerTab = tabName
        document.querySelectorAll('.drawer-tab').forEach(btn => {
            const active = btn.dataset.tab === tabName
            btn.classList.toggle('active', active)
            btn.setAttribute('aria-selected', String(active))
        })
        $('#toc-view').classList.toggle('hidden', tabName !== 'toc')
        $('#bookmarks-view').classList.toggle('hidden', tabName !== 'bookmarks')
        $('#search-view').classList.toggle('hidden', tabName !== 'search')

        const nextEl = this.getDrawerScrollEl(tabName)
        if (nextEl && this.drawerScrollTops[tabName] != null) {
            nextEl.scrollTop = this.drawerScrollTops[tabName]
        }
    }

    updateBookmarkButton() {
        const active = Boolean(this.currentCfi && this.currentBookmarks.some(b => b.cfi === this.currentCfi))
        $('#bookmark-btn')?.classList.toggle('bookmarked', active)
        document.querySelectorAll('#bookmarks-view .bookmark-item').forEach(el => {
            el.classList.toggle('active', Boolean(this.currentCfi && el.dataset.cfi === this.currentCfi))
        })
    }

    async toggleBookmark() {
        if (!this.currentBookId || !this.currentCfi) return
        const idx = this.currentBookmarks.findIndex(b => b.cfi === this.currentCfi)
        if (idx >= 0) {
            if (!confirm('Remove this bookmark?')) return
            this.currentBookmarks.splice(idx, 1)
            this.showToast('Bookmark removed')
        } else {
            this.currentBookmarks.unshift({
                cfi: this.currentCfi,
                chapter: this.currentChapter || '',
                fraction: this.currentFraction || 0,
                createdAt: Date.now(),
            })
            this.showToast('Bookmarked')
        }
        await updateBookProgress(this.currentBookId, { bookmarks: this.currentBookmarks })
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
            if (this.currentCfi && bm.cfi === this.currentCfi) row.classList.add('active')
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
                if (!confirm(`Remove bookmark "${baseText}"?`)) return
                this.currentBookmarks = this.currentBookmarks.filter(b => b.cfi !== bm.cfi)
                await updateBookProgress(this.currentBookId, { bookmarks: this.currentBookmarks })
                this.updateBookmarkButton()
                this.renderBookmarks()
            })
            row.addEventListener('click', () => {
                this.view?.goTo(bm.cfi).catch(err => console.error(err))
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
                            this.view?.goTo(sub.cfi).catch(err => console.error(err))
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

    openDrawer(tab = null) {
        this.switchDrawerTab(tab || this.lastDrawerTab || 'toc')
        $('#overlay').classList.remove('transparent')
        $('#overlay').classList.add('show')
        $('#toc-drawer').classList.add('show')
        requestAnimationFrame(() => this.updateDrawerHeaderClamp())
    }

    openSheet() {
        $('#overlay').classList.add('transparent', 'show')
        $('#settings-sheet').classList.add('show')
    }

    closeModals() {
        this.drawerOpenedByHover = false
        const activeEl = this.getDrawerScrollEl(this.lastDrawerTab)
        if (activeEl) this.drawerScrollTops[this.lastDrawerTab] = activeEl.scrollTop
        $('#overlay').classList.remove('show', 'transparent')
        $('#toc-drawer').classList.remove('show')
        $('#settings-sheet').classList.remove('show')
    }

    async closeReader({ updateHash = true } = {}) {
        this.closeModals()
        this.view?.close?.()
        this.view = null
        this.tocView = null
        this.currentBookId = null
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
}

const app = new FoliatePWA()
app.init()
