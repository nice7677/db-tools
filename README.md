# db-tools

**English** · [한국어](README.ko.md)

A desktop MySQL / MariaDB client that brings IntelliJ IDEA's Database tools and look to a standalone app — for people who liked browsing and querying databases in IntelliJ but no longer use the IDE. Built for looking things up: browse, filter, search, query, and fix the odd row. Runs on macOS, Windows and Linux. Light and dark themes.

> db-tools is an independent project. It is not affiliated with, endorsed by, or sponsored by JetBrains. IntelliJ IDEA is a trademark of JetBrains s.r.o.

## Features

**Connections**
- **Data sources** — saved connections with Test Connection, optional TLS, several connected at once
- **Passwords in the OS keychain** — macOS Keychain, Windows Credential Manager, Secret Service on Linux; never in the settings file
- **Read-only data sources** — the backend refuses every statement that is not a read, and the server session is read-only as well

**Finding things**
- **Database tool window** — data source → schema → tables / views → columns, indexes, foreign keys; type to search the tree
- **Go to Table** — jump to a table or column by part of its name or an abbreviation (`ordit` → `order_items`)
- **Full-text search** — look for one value across many tables of a schema at once
- **DDL** — the CREATE statement of any table or view

**Table data**
- **Paging and sorting** — click a column to sort, ⌥-click to add it to the sort order; exact row count on demand
- **WHERE filter bar** — any SQL condition, with column completion and history
- **Filter by This Value / Exclude This Value** from a cell, and **Go to Referenced Row** along a foreign key
- **Result grid** — virtual scrolling, range selection, find in results, value viewer (formatted JSON, hex for binary)
- **Copy and export** — copy as TSV, CSV, JSON or SQL INSERT; export all matching rows to a CSV file

**Editing rows**
- **In the grid** — edit cells, add rows, delete rows, set NULL; changes are coloured and stay pending
- **Submit** — shows the exact SQL first, then runs it in one transaction; if one statement fails, none is applied
- Needs a primary key (or a NOT NULL unique key); views, read-only data sources and console results are not editable

**Query console**
- **Monaco editor** with table and column completion, run the statement at the caret or everything
- **Result tabs**, stop a running statement, **Explain Plan**, query history
- A confirmation before any statement that is not a read

## Safety

- Nothing you change in the grid reaches the database before **Submit**, and Submit always shows the statements first.
- Every UPDATE and DELETE the grid writes addresses exactly one row by its key.
- Paging, sorting, filtering or reloading with pending changes asks before dropping them.
- In the console, statements that change data or structure ask for confirmation.
- With **Read-only** on, the backend rejects such statements before they are sent, and every connection of the data source runs `SET SESSION TRANSACTION READ ONLY`.
- Values are handled as text end to end, so `BIGINT UNSIGNED` and wide `DECIMAL` values are never rounded.

## Install

Download the installer for your OS from [Releases](https://github.com/nice7677/db-tools/releases). The builds are not code-signed yet, so the first launch needs one extra step:

- **macOS** — it says Apple could not verify the app. Run `xattr -dr com.apple.quarantine /Applications/db-tools.app` once in Terminal, or use System Settings → Privacy & Security → **Open Anyway**.
- **Windows** — on the SmartScreen prompt choose **More info → Run anyway**.
- **Linux (AppImage)** — `chmod +x db-tools_*.AppImage`.

## Themes

Light is the default. Switch with the theme button in the toolbar (**Light / Dark / Sync with OS**). The choice is remembered.

## Keyboard shortcuts (IntelliJ defaults)

| Action | macOS | Windows / Linux |
|---|---|---|
| Toggle Database tool window | ⌘1 | Alt+1 |
| New Query Console | ⇧⌘L | Ctrl+Shift+L |
| Go to Table | ⌘O | Ctrl+N |
| Data Sources | ⌘; | Ctrl+Alt+Shift+S |
| Run statement / run all | ⌘Enter / ⇧⌘Enter | Ctrl+Enter / Ctrl+Shift+Enter |
| Find in results | ⌘F | Ctrl+F |
| Reload page | ⌘R | F5 |
| Edit cell / cancel | Enter, F2, double-click / Esc | same |
| Add row / delete row | ⌘N / ⌘⌫ | Alt+Insert / Ctrl+Y |
| Set NULL / revert selected | ⌥⌘N / ⌥⌘Z | Ctrl+Alt+N / Ctrl+Alt+Z |
| Submit changes (SQL preview) | ⌘Enter | Ctrl+Enter |
| Close tab / next tab | ⌘W / ⌃Tab | Ctrl+F4 / Ctrl+Tab |

## How it works

Built with [Tauri 2](https://tauri.app). The Rust backend talks to the server with [`mysql_async`](https://github.com/blackbeam/mysql_async) (pure Rust, TLS through rustls) — no client library to install. It only connects, reads metadata, runs one statement at a time, cancels and exports; splitting scripts, paging and building search queries happen in the UI. The UI is React + TypeScript; the editor is Monaco, bundled with the app so it works offline.

## Requirements

- A MySQL or MariaDB server. Tested against MySQL 8.4 and MariaDB 11; older versions are untested.
- For development: Rust (stable), Node.js 20+, Docker (for the test databases), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) (on Linux, `libwebkit2gtk-4.1-dev` and friends)

## Development

```bash
npm install
docker compose -f dev/docker-compose.yml up -d     # test databases: MariaDB 11 (4307), MySQL 8.4 (4308), root / dbtools
npm run tauri dev                                  # run in development mode
npm run dev                                        # UI only, in a browser with a mock backend (http://localhost:1430)
npm test                                           # frontend tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml    # backend tests (need the test databases)
npm run tauri build                                # installer for the current OS
```

Sample data lives in `dev/seed.sql` (schemas `shop` and `blog`, plus a SELECT-only account `reader` / `reader`). Build output goes to `src-tauri/target/release/bundle/`. On GitHub, `.github/workflows/build.yml` runs the tests and builds installers for macOS, Windows and Linux.

## License

[MIT](LICENSE). Third-party components bundled in the app are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
