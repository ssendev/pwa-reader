const CACHE_NAME = 'foliate-pwa-v181'
const CUSTOM_FONT_CACHE = 'foliate-custom-font'

const PRECACHE_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './css/style.css',
    './js/db.js',
    './js/app.js',
    './js/sync.js',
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
            .then(cache => cache.addAll(PRECACHE_URLS))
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

    event.respondWith(
        caches.match(event.request).then(cached => {
            if (cached) return cached
            return fetch(event.request).then(response => {
                if (response && response.status === 200 && response.type === 'basic') {
                    const copy = response.clone()
                    caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy))
                }
                return response
            })
        })
    )
})
