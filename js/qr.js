import qrcode from './vendor/qrcode.mjs'

let jsQRPromise = null
async function loadJsQR() {
    if (!jsQRPromise) {
        jsQRPromise = import('./vendor/jsqr.mjs').then(m => m.default)
    }
    return jsQRPromise
}

/**
 * Render a QR code as a crisp, scalable SVG string (black on white quiet zone
 * so it scans reliably regardless of dark/AMOLED app themes).
 */
export function renderQrSvg(text, errorCorrection = 'M') {
    const qr = qrcode(0, errorCorrection)
    qr.addData(text, 'Byte')
    qr.make()
    const count = qr.getModuleCount()
    const margin = 4
    const size = count + margin * 2
    const paths = []
    for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) {
                paths.push(`M${c + margin},${r + margin}h1v1h-1z`)
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="Sync QR code"><rect width="${size}" height="${size}" fill="var(--menu-bg)"/><path d="${paths.join('')}" fill="var(--menu-text)"/></svg>`
}

/**
 * Start camera QR scanning into `videoEl`. Uses native BarcodeDetector when
 * available and falls back to bundled jsQR on Firefox/Safari.
 * Returns a `stop()` cleanup function.
 */
export async function startQrScanner(videoEl, { onCode, onError }) {
    if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera access is not available in this browser')
    }

    const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
    })

    let stopped = false
    let rafId = null
    let detector = null
    let jsQR = null

    if ('BarcodeDetector' in window) {
        try {
            const formats = await window.BarcodeDetector.getSupportedFormats?.()
            if (!formats || formats.includes('qr_code')) {
                detector = new window.BarcodeDetector({ formats: ['qr_code'] })
            }
        } catch {
            detector = null
        }
    }
    if (!detector) {
        jsQR = await loadJsQR()
    }

    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })

    videoEl.srcObject = stream
    videoEl.setAttribute('playsinline', 'true')
    await videoEl.play()

    let lastScan = 0
    const scanLoop = async ts => {
        if (stopped) return
        if (ts - lastScan >= 150 && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
            lastScan = ts
            try {
                if (detector) {
                    const barcodes = await detector.detect(videoEl)
                    const hit = barcodes.find(b => b.rawValue)
                    if (hit && !stopped) {
                        stop()
                        onCode(hit.rawValue)
                        return
                    }
                } else if (jsQR) {
                    const scale = Math.min(1, 720 / Math.max(videoEl.videoWidth, videoEl.videoHeight))
                    const w = Math.max(1, Math.round(videoEl.videoWidth * scale))
                    const h = Math.max(1, Math.round(videoEl.videoHeight * scale))
                    if (canvas.width !== w || canvas.height !== h) {
                        canvas.width = w
                        canvas.height = h
                    }
                    ctx.drawImage(videoEl, 0, 0, w, h)
                    const imgData = ctx.getImageData(0, 0, w, h)
                    const result = jsQR(imgData.data, w, h, { inversionAttempts: 'dontInvert' })
                    if (result?.data && !stopped) {
                        stop()
                        onCode(result.data)
                        return
                    }
                }
            } catch (err) {
                if (!stopped) onError?.(err)
            }
        }
        if (!stopped) rafId = requestAnimationFrame(scanLoop)
    }

    const stop = () => {
        if (stopped) return
        stopped = true
        if (rafId != null) cancelAnimationFrame(rafId)
        for (const track of stream.getTracks()) track.stop()
        videoEl.srcObject = null
    }

    rafId = requestAnimationFrame(scanLoop)
    return stop
}
