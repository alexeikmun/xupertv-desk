# Third-Party Notices & Trademarks

This document lists the third-party software components distributed with or referenced by **Super TV PC Edition** (`v2.5.0`), along with their versions, licenses, origins, and trademark notices.

## 1. Upstream Base

| Component | License | Notes |
| --- | --- | --- |
| **XuperTV webOS** (upstream base) | MIT (original code) | Original webOS application architecture adapted for desktop execution. Third-party assets, trademarks, and external components are excluded from the MIT scope. |

## 2. Runtime & Packaged Application Dependencies

| Component | Version | License | Origin / Repository |
| --- | --- | --- | --- |
| **Electron** | `45.3.2` | MIT | https://github.com/electron/electron (`data/LICENSE.electron.txt`) |
| **Chromium / V8 / Node.js** (bundled in Electron) | Bundled with Electron `45.3.2` | BSD / MIT / Apache-2.0 / others | Full notices in `data/LICENSES.chromium.html` |
| **shaka-player** | `5.3.7` | Apache-2.0 | https://github.com/shaka-project/shaka-player |
| **hls.js** | `1.7.4` | Apache-2.0 | https://github.com/video-dev/hls.js |
| **mpegts.js** | `1.8.2` | Apache-2.0 | https://github.com/xqq/mpegts.js |
| **ffmpeg-static** (wrapper package) | `5.3.0` | GPL-3.0-or-later | https://github.com/eugeneware/ffmpeg-static |
| **FFmpeg** (external executable binary) | Windows: `9.0.2-essentials_build` (gyan.dev)<br>Linux/macOS: `b6.1.1` (`ffmpeg-static`) | GNU GPL v3.0 | See [FFMPEG-COMPLIANCE.md](./FFMPEG-COMPLIANCE.md) and `data/resources/app/service/ffmpeg-LICENSE.txt` |

> **Apache-2.0 Notice:** `shaka-player`, `hls.js`, and `mpegts.js` are distributed unmodified under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0).

## 3. Graphical Assets & Trademarks

- **No Affiliation:** Super TV PC Edition is an independent desktop client project. It is **not affiliated with, endorsed by, or sponsored by** LG Electronics / webOS, Google (Shaka Player / Chromium), XuperTV, MovieZone, TvPlus, IMDb, TVMaze, MyAnimeList/Jikan, Apple/iTunes, or any television network, studio, or streaming provider.
- **Inherited Assets:** Legacy third-party branding (such as the inherited LG/webOS header logo) was removed in `v2.5.0`. Any remaining references to external service names (e.g., MovieZone, TvPlus, Xtream Codes, DLNA) are used strictly for descriptive/interoperability identification of connectors or protocols.
- **Dynamic Artwork:** Posters, thumbnails, and channel icons displayed at runtime are loaded dynamically from user-configured sources or public metadata APIs and are **not** redistributed inside this repository. All copyrights and trademarks in such artwork remain the property of their respective owners.
- **MIT Exclusion:** As stated in [LICENSE](./LICENSE), the MIT license does not grant any right to use or redistribute third-party trademarks, logos, or copyrighted artwork.
