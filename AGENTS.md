# Agent Guidelines


- Always increment the `CACHE_NAME` version in `sw.js` (e.g., `foliate-pwa-v150` -> `foliate-pwa-v151`) whenever making changes to the app so the service worker updates cached assets.
- Any sync schema, model, or protocol changes (e.g., fields in `deviceStates`, book metadata, `CollectionHashes`/`rootHash`, or RPC messages) must always be updated in both the reader (`js/sync-model.js`, `js/sync.js`) and the Rust sync gateway (`sync-gateway/src/model.rs`, `sync-gateway/src/gateway.rs`), and must bump `PROTOCOL_VERSION` in both `js/sync-model.js` and `sync-gateway/src/model.rs` whenever the wire format or state hash calculation changes.
- Only use theme colors and foreground/background combinations that are defined and previewed in `.custom-theme-preview` (`css/style.css` / `index.html`) — never introduce unstyled browser defaults or arbitrary/hardcoded color combinations.
