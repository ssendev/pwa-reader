# Reader

An offline-first e-book reader Progressive Web App (PWA) powered by [`foliate-js`](https://github.com/johnfactotum/foliate-js), built with vanilla HTML, CSS, and ES modules (no build step required).

## Features

- **Formats**: EPUB, MOBI, AZW/AZW3, FB2, and CBZ.
- **Offline-first**: Books, covers, reading progress, bookmarks, custom themes, and fonts are stored locally in IndexedDB; the app shell is cached via Service Worker.
- **Installable PWA**: Works on Android (Chrome → *Add to Home screen / Install app*) and desktop browsers.
- **Customizable reading**:
  - Built-in themes (System, Light, Sepia, Dark, Warm Dark, AMOLED) plus unlimited saved custom themes (Page, Menu, and Accent colors).
  - System fonts, local font file import (`.ttf`/`.otf`/`.woff`/`.woff2`), and one-time offline Google Fonts import.
  - Configurable UI/book font size, font weight, line/letter/paragraph spacing, alignment, hyphenation, independent X/Y margins, max width/height, 1–4 columns, paginated or scrolled layout, and dark-mode image dimming/inversion.
- **Navigation**: Tap/swipe page turns, keyboard shortcuts (`ArrowLeft`/`ArrowRight`, `Ctrl + +/-/0`, `Ctrl+Alt + +/-/0`, `Escape`), Table of Contents, bookmarks, full-text search, and `#/book/<id>` hash URLs.

## Running Locally

Serve the directory with any static HTTP server:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`.

## Credits

Powered by [`foliate-js`](https://github.com/johnfactotum/foliate-js).

## License

[MIT](LICENSE)
