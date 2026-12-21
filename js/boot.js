try {
    var b = JSON.parse(localStorage.getItem('foliate-ui-boot') || 'null')
    if (b) {
        var r = document.documentElement
        if (b.theme) r.dataset.theme = b.theme
        if (b.vars) {
            for (var k in b.vars) r.style.setProperty(k, b.vars[k])
        }
        if (b.uiFontSize) r.style.fontSize = b.uiFontSize + 'px'
        if (b.hasCustomFont) {
            var l = document.createElement('link')
            l.rel = 'stylesheet'
            l.href = './custom-font.css'
            document.head.appendChild(l)
        }
        if (b.themeColor) {
            var m = document.querySelector('meta[name="theme-color"]')
            if (m) m.setAttribute('content', b.themeColor)
        }
    }
} catch (e) {}
