const CACHE_NAME = 'foliate-pwa-v425'
const CUSTOM_FONT_CACHE = 'foliate-custom-font'
const DB_NAME = 'foliate-pwa-db'
const CSP_HEADER = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' blob:; img-src 'self' blob: data:; font-src 'self' blob: data: https://fonts.gstatic.com; media-src 'self' blob: data:; frame-src blob:; worker-src 'self'; connect-src 'self' blob: data: https: wss: ws:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none';"

const PRECACHE_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './css/style.css',
    './js/boot.js',
    './js/boot-header.js',
    './js/db.js',
    './js/app.js',
    './js/sync.js',
    './js/gw-transport.js',
    './js/sync-model.js',
    './js/qr.js',
    './js/vendor/qrcode.mjs',
    './js/vendor/jsqr.mjs',
    './sync-wasm/pkg/ebookreader_sync_wasm.js',
    './sync-wasm/pkg/ebookreader_sync_wasm_bg.wasm',
    './icons/icon.svg',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './foliate-js/view.js',
    './foliate-js/paginator.js',
    './foliate-js/fixed-layout.js',
    './foliate-js/epub.js',
    './foliate-js/epubcfi.js',
    './foliate-js/mobi.js',
    './foliate-js/fb2.js',
    './foliate-js/comic-book.js',
    './foliate-js/progress.js',
    './foliate-js/overlayer.js',
    './foliate-js/search.js',
    './foliate-js/footnotes.js',
    './foliate-js/text-walker.js',
    './foliate-js/ui/tree.js',
]

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => Promise.all(
                PRECACHE_URLS.map(url =>
                    fetch(url, { cache: 'reload' }).then(res => cache.put(url, res))
                )
            ))
            .then(() => self.skipWaiting())
    )
})

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys =>
            Promise.all(keys
                .filter(key => key !== CACHE_NAME && key !== CUSTOM_FONT_CACHE)
                .map(key => caches.delete(key)))
        ).then(() => self.clients.claim())
    )
})

function readRecordFromDB(storeName, key) {
    return new Promise(resolve => {
        let req
        try {
            req = indexedDB.open(DB_NAME)
        } catch {
            return resolve(null)
        }
        req.onerror = () => resolve(null)
        req.onsuccess = () => {
            const db = req.result
            if (!db.objectStoreNames.contains(storeName)) {
                db.close()
                return resolve(null)
            }
            try {
                const tx = db.transaction(storeName, 'readonly')
                const getReq = tx.objectStore(storeName).get(key)
                getReq.onsuccess = () => {
                    db.close()
                    resolve(getReq.result || null)
                }
                getReq.onerror = () => {
                    db.close()
                    resolve(null)
                }
            } catch {
                db.close()
                resolve(null)
            }
        }
    })
}

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

function dataUrlToResponse(dataUrl) {
    const commaIdx = dataUrl.indexOf(',')
    if (commaIdx === -1) return null
    const header = dataUrl.slice(5, commaIdx)
    const isBase64 = header.endsWith(';base64')
    const mimeType = (isBase64 ? header.slice(0, -7) : header) || 'image/jpeg'
    const data = dataUrl.slice(commaIdx + 1)
    let bytes
    try {
        if (isBase64) {
            const binary = atob(data)
            bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        } else {
            bytes = new TextEncoder().encode(decodeURIComponent(data))
        }
    } catch {
        return null
    }
    return new Response(bytes, {
        headers: {
            'Content-Type': mimeType,
            'Cache-Control': IMMUTABLE_CACHE_CONTROL,
        },
    })
}

function coverRecordToResponse(rec) {
    if (!rec) return null
    if (rec.blob && rec.blob.size > 0) {
        return new Response(rec.blob, {
            headers: {
                'Content-Type': rec.mimeType || rec.blob.type || 'image/webp',
                'Cache-Control': IMMUTABLE_CACHE_CONTROL,
            },
        })
    }
    if (rec.dataUrl?.startsWith('data:image/')) {
        return dataUrlToResponse(rec.dataUrl)
    }
    return null
}

async function serveBookCover(key) {
    const direct = coverRecordToResponse(await readRecordFromDB('coverBlobs', key))
    if (direct) return direct

    const book = await readRecordFromDB('books', key)
    if (book?.coverHash && book.coverHash !== key) {
        const byHash = coverRecordToResponse(await readRecordFromDB('coverBlobs', book.coverHash))
        if (byHash) return byHash
    }
    if (book?.coverDataUrl?.startsWith('data:image/')) {
        const res = dataUrlToResponse(book.coverDataUrl)
        if (res) return res
    }
    if (book?.coverBlob && book.coverBlob.size > 0 && book.coverBlob.type?.startsWith('image/')) {
        return new Response(book.coverBlob, {
            headers: {
                'Content-Type': book.coverBlob.type,
                'Cache-Control': IMMUTABLE_CACHE_CONTROL,
            },
        })
    }

    return new Response(null, { status: 404 })
}

function extractErfbAsset(bytes, targetIdx) {
    if (!bytes || bytes.length < 12) return null
    if (bytes[0] !== 0x45 || bytes[1] !== 0x52 || bytes[2] !== 0x46 || bytes[3] !== 0x42 || bytes[4] !== 1) {
        return null
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const assetCount = view.getUint16(6, false)
    if (targetIdx < 0 || targetIdx >= assetCount) return null
    const cssLen = view.getUint32(8, false)
    let pos = 12 + cssLen
    if (pos > bytes.byteLength) return null
    const decoder = new TextDecoder()
    for (let i = 0; i <= targetIdx; i++) {
        if (pos + 2 > bytes.byteLength) return null
        const mimeLen = view.getUint16(pos, false)
        pos += 2
        if (pos + mimeLen + 4 > bytes.byteLength) return null
        const mimeStart = pos
        pos += mimeLen
        const dataLen = view.getUint32(pos, false)
        pos += 4
        if (pos + dataLen > bytes.byteLength) return null
        if (i === targetIdx) {
            const mimeType = decoder.decode(bytes.subarray(mimeStart, mimeStart + mimeLen))
            return {
                mimeType: mimeType || 'font/woff2',
                bytes: bytes.subarray(pos, pos + dataLen),
            }
        }
        pos += dataLen
    }
    return null
}

async function serveFontAsset(blobHash, assetIdx) {
    const rec = await readRecordFromDB('fontBlobs', blobHash)
    if (!rec) return new Response(null, { status: 404 })

    if (assetIdx === null) {
        if (rec.blob && rec.blob.size > 0) {
            return new Response(rec.blob, {
                headers: {
                    'Content-Type': rec.mimeType || rec.blob.type || 'application/octet-stream',
                    'Cache-Control': IMMUTABLE_CACHE_CONTROL,
                },
            })
        }
        if (typeof rec.payload === 'string' && rec.payload.startsWith('data:')) {
            const res = dataUrlToResponse(rec.payload)
            if (res) return res
        }
        return new Response(null, { status: 404 })
    }

    if (!rec.blob || rec.blob.size === 0) return new Response(null, { status: 404 })
    try {
        const bytes = new Uint8Array(await rec.blob.arrayBuffer())
        const asset = extractErfbAsset(bytes, assetIdx)
        if (!asset) return new Response(null, { status: 404 })
        return new Response(asset.bytes, {
            headers: {
                'Content-Type': asset.mimeType,
                'Cache-Control': IMMUTABLE_CACHE_CONTROL,
            },
        })
    } catch {
        return new Response(null, { status: 404 })
    }
}

function withSecurityHeaders(request, response) {
    if (!response || response.type === 'opaque') return response
    const isHtml = request.mode === 'navigate'
        || (response.headers.get('content-type') || '').includes('text/html')
    if (!isHtml) return response
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', CSP_HEADER)
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    })
}

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return
    const url = new URL(event.request.url)
    if (url.origin !== self.location.origin) return

    if (url.pathname.endsWith('/custom-font.css')) {
        event.respondWith(
            caches.open(CUSTOM_FONT_CACHE)
                .then(cache => cache.match('./custom-font.css'))
                .then(cached => cached || new Response('', {
                    headers: { 'Content-Type': 'text/css; charset=utf-8' },
                }))
        )
        return
    }

    const fontMatch = url.pathname.match(/\/fonts\/([^/]+)(?:\/(\d+))?$/)
    if (fontMatch) {
        const blobHash = decodeURIComponent(fontMatch[1])
        const assetIdx = fontMatch[2] !== undefined ? Number(fontMatch[2]) : null
        event.respondWith(serveFontAsset(blobHash, assetIdx))
        return
    }

    const coverMatch = url.pathname.match(/\/covers\/([^/]+)$/)
    if (coverMatch) {
        const key = decodeURIComponent(coverMatch[1])
        event.respondWith(serveBookCover(key))
        return
    }

    event.respondWith(
        caches.match(event.request).then(cached => {
            if (cached) return withSecurityHeaders(event.request, cached)
            return fetch(event.request).then(response => {
                if (response && response.status === 200 && response.type === 'basic') {
                    const copy = response.clone()
                    caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy))
                }
                return withSecurityHeaders(event.request, response)
            })
        })
    )
})
