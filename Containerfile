# Stage 1: Download & verify runtime assets, install production npm deps & Playwright headless shell
FROM debian:bookworm-slim AS builder

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

ARG NODE_VERSION=22.14.0
ARG NODE_SHA256=69b09dba5c8dcb05c4e4273a4340db1005abeafe3927efda2bc5b249e80437ec
ARG FIREFOX_URL=https://ftp.mozilla.org/pub/firefox/releases/84.0.2/linux-x86_64/en-US/firefox-84.0.2.tar.bz2
ARG FIREFOX_SHA256=4d987bc87b56dfd2518e162401496c247750ca0a18d8c9072c9ad1ecbd67cbb9
ARG NOVNC_URL=https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz
ARG NOVNC_SHA256=5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates xz-utils bzip2 gcc libc6-dev libx11-dev libxtst-dev \
 && mkdir -p /out/usr/local/bin /out/opt/legacy /out/opt/novnc /tmp/dl \
 && cd /tmp/dl \
 && curl -fsSL -o node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "$NODE_SHA256  node.tar.xz" | sha256sum -c - \
 && tar -xJf node.tar.xz -C /usr/local --strip-components=1 \
 && cp /usr/local/bin/node /out/usr/local/bin/node \
 && curl -fsSL -o firefox.tar.bz2 "$FIREFOX_URL" \
 && echo "$FIREFOX_SHA256  firefox.tar.bz2" | sha256sum -c - \
 && tar xjf firefox.tar.bz2 -C /out/opt/legacy \
 && rm -rf /out/opt/legacy/firefox/crashreporter* /out/opt/legacy/firefox/minidump-analyzer \
           /out/opt/legacy/firefox/pingsender /out/opt/legacy/firefox/updater* \
           /out/opt/legacy/firefox/precomplete /out/opt/legacy/firefox/removed-files \
           /out/opt/legacy/firefox/icons \
 && mkdir -p /out/opt/legacy/firefox/distribution \
 && echo '{"policies":{"DisableAppUpdate":true,"DisableTelemetry":true,"DisableFirefoxStudies":true}}' \
      > /out/opt/legacy/firefox/distribution/policies.json \
 && curl -fsSL -o novnc.tar.gz "$NOVNC_URL" \
 && echo "$NOVNC_SHA256  novnc.tar.gz" | sha256sum -c - \
 && tar xzf novnc.tar.gz --strip-components=1 -C /out/opt/novnc noVNC-1.6.0/core noVNC-1.6.0/vendor \
 && rm -rf /tmp/dl

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/native-typer.c ./server/native-typer.c
RUN gcc -O2 -s -Wall -Wextra -o /out/usr/local/bin/native-typer server/native-typer.c -lX11 -lXtst \
 && npm ci --omit=dev \
 && ./node_modules/.bin/playwright-core install --only-shell chromium \
 && rm -rf /ms-playwright/ffmpeg-* \
           /app/node_modules/@img/sharp-wasm32 \
           /app/node_modules/playwright-core/lib/vite \
 && find /ms-playwright -path '*/locales/*.pak' ! -name 'en-US.pak' ! -name 'zh-TW.pak' ! -name 'zh-CN.pak' ! -name 'ja.pak' ! -name 'ko.pak' -delete \
 && find /app/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -iname 'README*' -o -iname 'CHANGELOG*' \) -delete \
 && chmod -R 755 /ms-playwright

# Stage 2: Minimal runtime image on Debian 12 LTS (Bookworm)
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=zh_TW.UTF-8 \
    LANGUAGE=zh_TW:zh:en_US:en \
    LC_ALL=zh_TW.UTF-8 \
    NODE_ENV=production \
    ALIGHT_DATA_DIR=/data \
    ALIGHT_PORT=8848 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Layer 1: Minimal runtime libraries for Chromium headless shell, Firefox 84, Xvfb/x11vnc, and single-weight Noto CJK
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libcurl4 locales \
      libxkbcommon-x11-0 libxkbcommon0 \
      xvfb x11vnc x11-apps xdotool proxychains4 \
      libxtst6 libxt6 libdbus-glib-1-2 libgtk2.0-0 libgtk-3-0 libasound2 \
      libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 \
      libgbm1 libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
      fonts-noto-cjk fonts-noto-color-emoji \
 && sed -i 's/^# *\(zh_TW\.UTF-8\|zh_CN\.UTF-8\|ja_JP\.UTF-8\|ko_KR\.UTF-8\|en_US\.UTF-8\)/\1/' /etc/locale.gen \
 && locale-gen \
 && update-locale LANG=zh_TW.UTF-8 LC_ALL=zh_TW.UTF-8 \
 && mkdir -p /usr/share/licenses \
 && cp /usr/share/doc/fonts-noto-cjk/copyright /usr/share/licenses/fonts-noto-cjk-OFL.txt \
 && find /usr/share/fonts/opentype/noto -type f ! -name 'NotoSansCJK-Regular.ttc' -delete \
 && fc-cache -f \
 && useradd -u 1001 -m -d /home/pwuser -s /bin/bash pwuser \
 && mkdir -p /etc/adobe /data \
 && printf 'AutoUpdateDisable=1\nSilentAutoUpdateEnable=0\nEOLUninstallDisable=1\nLocalStorageLimit=6\nThirdPartyStorage=1\n' > /etc/adobe/mms.cfg \
 && chown -R pwuser:pwuser /data \
 && dpkg --purge --force-depends libgl1-mesa-dri libllvm15 libz3-4 systemd libsystemd-shared tk8.6 tcl8.6 libtk8.6 libtcl8.6 groff-base \
 && find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'zh_TW*' ! -name 'zh_CN*' ! -name 'ja*' ! -name 'ko*' ! -name 'en*' -exec rm -rf {} + \
 && find /usr/share/zoneinfo -mindepth 1 -maxdepth 2 -type f ! -path '*/UTC' ! -path '*/Etc/*' ! -path '*/Asia/Taipei' ! -path '*/Asia/Shanghai' ! -path '*/Asia/Hong_Kong' ! -path '*/Asia/Tokyo' ! -path '*/Asia/Seoul' ! -path '*/America/New_York' ! -path '*/America/Los_Angeles' ! -path '*/Europe/London' -delete \
 && rm -f /usr/bin/bitmap /usr/bin/bmtoa /usr/bin/atobm /usr/bin/ico /usr/bin/oclock /usr/bin/x11perf* /usr/bin/xbiff /usr/bin/xcalc /usr/bin/xclipboard /usr/bin/xclock /usr/bin/xconsole /usr/bin/xcursorgen /usr/bin/xcutsel /usr/bin/xditview /usr/bin/xedit /usr/bin/xeyes /usr/bin/xgc /usr/bin/xload /usr/bin/xlogo /usr/bin/xmag /usr/bin/xman /usr/bin/xmore /usr/bin/xwud \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* \
           /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
           /usr/share/i18n/* /usr/share/icons/* /usr/share/tcltk/* \
           /usr/share/groff/* /usr/share/bash-completion/* \
           /usr/share/mime/packages/freedesktop.org.xml /tmp/* /var/tmp/*

# Layer 2: Pre-verified Node binary, native-typer C binary, Firefox 84, noVNC, Chromium shell, and production node_modules
COPY --from=builder /out/usr/local/bin /usr/local/bin
COPY --from=builder /out/opt /opt
COPY --from=builder /ms-playwright /ms-playwright

WORKDIR /app
COPY --from=builder --chown=pwuser:pwuser /app/node_modules /app/node_modules

# Layer 3: Application source (fast rebuilds when only app code changes)
COPY --chown=pwuser:pwuser . .
RUN node scripts/patch-ruffle.js && node scripts/make-icons.js && rm -rf /tmp/*

USER pwuser
VOLUME /data
EXPOSE 8848

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ALIGHT_PORT||8848)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
