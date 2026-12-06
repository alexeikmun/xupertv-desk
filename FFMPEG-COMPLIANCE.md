# FFmpeg Licensing & Distribution Compliance

Super TV PC Edition bundles a prebuilt **FFmpeg** command-line executable used strictly as an **independent external process** (invoked via Node.js `child_process.spawn` for local media remuxing/transcoding in `service/ffmpeg-relay.js` and `desktop-dlna.js`). Super TV does **not** statically or dynamically link FFmpeg libraries into its MIT-licensed JavaScript code.

## 1. Applicable License

The bundled FFmpeg binaries are built with GPLv3 components (`--enable-gpl --enable-version3`) and are therefore distributed under the **GNU General Public License, Version 3 (GPLv3)**.

- Full GPLv3 license text included in this repository and in all release packages:
  `data/resources/app/service/ffmpeg-LICENSE.txt`
- Official GPLv3 text: https://www.gnu.org/licenses/gpl-3.0.en.html

## 2. Exact Distributed Binaries & Build Configurations

### Windows (`XuperTV-PC-v2.5.0-win64.zip`)
- **Path:** `data/resources/app/node_modules/ffmpeg-static/ffmpeg.exe`
- **Version:** `ffmpeg version 9.0.2-essentials_build-www.gyan.dev`
- **Upstream Build Provider:** https://www.gyan.dev/ffmpeg/builds/
- **Compiler:** `gcc 16.2.0 (Rev3, Built by MSYS2 project)`
- **Exact Build Configuration (`ffmpeg.exe -version`):**
  ```text
  --enable-gpl --enable-version3 --enable-static --disable-w32threads --disable-autodetect --enable-cairo --enable-fontconfig --enable-iconv --enable-gnutls --enable-libxml2 --enable-gmp --enable-bzlib --enable-lzma --enable-zlib --enable-libsrt --enable-libssh --enable-libzmq --enable-avisynth --enable-sdl2 --enable-libwebp --enable-libx264 --enable-libx265 --enable-libxvid --enable-libaom --enable-libopenjpeg --enable-libvpx --enable-mediafoundation --enable-libass --enable-libfreetype --enable-libfribidi --enable-libharfbuzz --enable-libvidstab --enable-libvmaf --enable-libzimg --enable-amf --enable-cuda-llvm --enable-cuvid --enable-dxva2 --enable-d3d11va --enable-d3d12va --enable-ffnvcodec --enable-libvpl --enable-nvdec --enable-nvenc --enable-vaapi --enable-openal --enable-libgme --enable-libopenmpt --enable-libopencore-amrwb --enable-libmp3lame --enable-libtheora --enable-libvo-amrwbenc --enable-libgsm --enable-libopencore-amrnb --enable-libopus --enable-libspeex --enable-libvorbis --enable-librubberband
  ```

### Linux x64 & macOS (`arm64` / `x64`) (`v2.5.0` Release Packages)
- **Paths:**
  - Linux: `SuperTV-Linux/resources/app/node_modules/ffmpeg-static/ffmpeg`
  - macOS: `Super TV.app/Contents/Resources/app/node_modules/ffmpeg-static/ffmpeg`
- **Upstream Build Provider:** `eugeneware/ffmpeg-static` release tag `b6.1.1`
  - https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1
- **License:** GPL-3.0-or-later (per `ffmpeg-static@5.3.0`).
- **Build scripts & provenance:** Published in the `eugeneware/ffmpeg-static` repository (`build/` directory for tag `b6.1.1`).

## 3. Corresponding Source Code & User Rights

Under the GNU GPLv3, you have the right to obtain the complete corresponding source code for the distributed FFmpeg binary and to replace the FFmpeg executable with your own compatible build:

- **Official FFmpeg Source Code:** https://ffmpeg.org/download.html and https://git.ffmpeg.org/ffmpeg.git
- **Windows Build Source / Recipes (gyan.dev):** https://www.gyan.dev/ffmpeg/builds/ (source archives and build scripts provided alongside each release)
- **Linux/macOS Build Source (`ffmpeg-static` b6.1.1):** https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1
- **Using a Custom FFmpeg Binary:** Users can override the bundled binary at any time by setting the `XUPER_FFMPEG_PATH` or `FFMPEG_BIN` environment variable to point to any system or custom-compiled `ffmpeg` executable.
