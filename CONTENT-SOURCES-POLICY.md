# Content Sources & Usage Policy

## 1. Nature of the Software

**Super TV PC Edition** is a local desktop media player and catalog interface. This repository and its release packages **do not host, store, retransmit, or sell any audiovisual streams, movies, series, or live TV channels**.

## 2. Categories of Content Sources

### A. User-Provided Sources (Primary Use)
Users may manually configure their own media sources inside the application:
- **Xtream Codes** servers (host, username, password entered by the user)
- **M3U / M3U8** playlists (remote URLs or local files provided by the user)
- **Custom API / JSON** endpoints (with optional user-supplied API Key / Bearer Token)

All user-configured sources are stored strictly locally on the user's machine (`custom-sources.json` / local app data) and are **never committed to this repository or bundled in release packages**.

### B. External / Public Directories & Metadata APIs
Certain optional features query third-party public endpoints directly from the user's device:
- **Public IPTV & Radio directories** (e.g., publicly listed open streams and radio directories).
- **Public Artwork / Metadata fallback APIs** (IMDb suggestion endpoint, Jikan/MyAnimeList, TVMaze, iTunes Search) used solely to fetch lightweight cover thumbnails when a user's list item lacks a poster image.
- **Inherited Upstream Connectors:** Legacy connectors inherited from the upstream XuperTV webOS codebase (such as MovieZone/TvPlus catalog adapters) act strictly as client-side HTTP parsers/bridges to external third-party servers not operated or controlled by this project.

## 3. Authorization & User Responsibility

- This project **does not grant any copyright or distribution license** for third-party audiovisual streams.
- Users are solely responsible for ensuring that every playlist, server, API, or stream they load or view is **properly authorized** and complies with applicable copyright laws and the Terms of Service of the respective content provider in their jurisdiction.
- Distributors or forks who wish to ship a strictly BYO (Bring-Your-Own-Playlist) build may disable or remove inherited external catalog connectors before redistribution.

## 4. Takedown & Compliance Inquiries

If you are a rights holder or service operator and believe any default endpoint, connector, or reference in this repository should be updated or removed, please open an issue at:
https://github.com/Jeremy200045/XuperTV-webOS-Desktop/issues
