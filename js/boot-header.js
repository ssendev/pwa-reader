try {
    var b = JSON.parse(localStorage.getItem('foliate-ui-boot') || 'null')
    if (b && b.showSync) {
        var sb = document.getElementById('library-sync-btn')
        if (sb) {
            sb.classList.remove('hidden')
            if (b.syncUnsynced) sb.classList.add('sync-unsynced')
        }
    }
    var ab = document.querySelector('.app-bar')
    if (ab && ab.clientWidth) {
        if (ab.scrollWidth > ab.clientWidth) ab.classList.add('compact-add')
        if (ab.scrollWidth > ab.clientWidth) {
            ab.classList.add('compact-brand')
            if (ab.scrollWidth > ab.clientWidth) ab.classList.remove('compact-brand')
        }
    }
} catch (e) {}
