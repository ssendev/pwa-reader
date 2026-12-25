const CACHE_NAME = 'foliate-pwa-v401'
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

function readBookFromDB(bookId) {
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
            if (!db.objectStoreNames.contains('books')) {
                db.close()
                return resolve(null)
            }
            try {
                const tx = db.transaction('books', 'readonly')
                const getReq = tx.objectStore('books').get(bookId)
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
            'Cache-Control': 'public, max-age=31536000, immutable',
        },
    })
}

async function serveBookCover(bookId) {
    const book = await readBookFromDB(bookId)
    let response = null
    if (book?.coverDataUrl?.startsWith('data:image/')) {
        response = dataUrlToResponse(book.coverDataUrl)
    } else if (book?.coverBlob && book.coverBlob.size > 0 && book.coverBlob.type?.startsWith('image/')) {
        response = new Response(book.coverBlob, {
            headers: {
                'Content-Type': book.coverBlob.type,
                'Cache-Control': 'public, max-age=31536000, immutable',
            },
        })
    }

    return response || new Response(null, { status: 404 })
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

    const coverMatch = url.pathname.match(/\/covers\/([^/]+)$/)
    if (coverMatch) {
        const bookId = decodeURIComponent(coverMatch[1])
        event.respondWith(serveBookCover(bookId))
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
