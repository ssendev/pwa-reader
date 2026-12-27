# Reader

An offline-first e-book reader Progressive Web App (PWA) powered by [`foliate-js`](https://github.com/johnfactotum/foliate-js) and [`iroh`](https://iroh.computer), built with vanilla HTML, CSS, and ES modules (no build step required).

## Features

- **Formats**: EPUB, MOBI, AZW/AZW3, FB2, and CBZ.
- **Offline-first**: Books, covers, reading progress, bookmarks, custom themes, and fonts are stored locally in IndexedDB; the app shell is cached via Service Worker.
- **Installable PWA**: Works on Android (Chrome → *Add to Home screen / Install app*) and desktop browsers.
- **Customizable reading**:
  - Built-in themes (System, Light, Sepia, Dark, Warm Dark, AMOLED) plus unlimited saved custom themes (Page, Menu, and Accent colors).
  - System fonts, local font file import (`.ttf`/`.otf`/`.woff`/`.woff2`), and one-time offline Google Fonts import.
  - Configurable UI/book font size, font weight, line/letter/paragraph spacing, alignment, hyphenation, independent X/Y margins, max width/height, 1–4 columns, paginated or scrolled layout, and dark-mode image dimming/inversion.
- **Navigation**: Tap/swipe page turns, keyboard shortcuts (`ArrowLeft`/`ArrowRight`, `Ctrl + +/-/0`, `Ctrl+Alt + +/-/0`, `Escape`), Table of Contents, bookmarks, full-text search, and `#/book/<id>` hash URLs.
- **P2P Device Sync (Iroh)**: End-to-end encrypted peer-to-peer sync via [Iroh](https://iroh.computer) (compiled to WASM in `sync-wasm/`). Pair devices with a QR code or copyable code in Settings → Sync. Auto-syncs reading progress (tracked per device with pre-sync position recovery and Undo), bookmarks, and covers; full book files are transferred only on click & confirmation.

## Running Locally

Serve the directory with any static HTTP server:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`. Pre-built Iroh WASM artifacts are committed in `sync-wasm/pkg/`, so no build step is required to run locally. To rebuild the WASM module after editing `sync-wasm/src/lib.rs`, run `./sync-wasm/build.sh` (requires Rust with `wasm32-unknown-unknown` and `wasm-bindgen`).

## Always-On Sync Gateway

`sync-gateway/` contains a headless Rust binary (`ebookreader-gateway`) that acts as an always-on Iroh sync hub. It automatically downloads new books and covers from paired devices, honors cross-device delete requests, forwards updates between online devices, and stores its state and books in `$XDG_DATA_HOME/ebookreader-gateway` (default `~/.local/share/ebookreader-gateway`). Browser peers automatically recognize gateways and prefer syncing through them, falling back to direct peer-to-peer connections only when all gateways are offline.

### Building

```bash
cd sync-gateway
cargo build --release
```

### Usage

```bash
# Show Endpoint ID, XDG data directory, paired peers, and downloaded books
./target/release/ebookreader-gateway status

# Start the gateway (automatically prints a pairing code when no peers are paired yet)
./target/release/ebookreader-gateway run

# Generate a fresh pairing code (writes it to the gateway DB when `run` is already running,
# or listens directly for pairing when transport flags such as --ws-addr / --use-n0-relay are passed)
./target/release/ebookreader-gateway print-pair-code
```

Optional global flags:
- `--data-dir <PATH>` — override the XDG data directory
- `--name <NAME>` — set the device name advertised to paired peers
- `--relay-url <URL>` — enable Iroh transport using a custom Iroh relay URL
- `--use-n0-relay` — enable Iroh transport using n0's default public relays (Iroh is disabled if neither `--relay-url` nor `--use-n0-relay` is passed)

## Credits

Powered by [`foliate-js`](https://github.com/johnfactotum/foliate-js) and [`iroh`](https://iroh.computer).

## License

[MIT](LICENSE)
