# Stage 1: Download & verify external runtime assets (keeps curl/xz/bzip2 out of final image)
FROM ubuntu:24.04 AS assets

ENV DEBIAN_FRONTEND=noninteractive

ARG NODE_VERSION=22.14.0
ARG NODE_SHA256=69b09dba5c8dcb05c4e4273a4340db1005abeafe3927efda2bc5b249e80437ec
ARG FIREFOX_URL=https://ftp.mozilla.org/pub/firefox/releases/84.0.2/linux-x86_64/en-US/firefox-84.0.2.tar.bz2
ARG FIREFOX_SHA256=4d987bc87b56dfd2518e162401496c247750ca0a18d8c9072c9ad1ecbd67cbb9
ARG NOVNC_URL=https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz
ARG NOVNC_SHA256=5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates xz-utils bzip2 \
 && mkdir -p /out/usr/local /out/opt/legacy/flash /out/opt/novnc /tmp/dl \
 && cd /tmp/dl \
 && curl -fsSL -o node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "$NODE_SHA256  node.tar.xz" | sha256sum -c - \
 && tar -xJf node.tar.xz -C /out/usr/local --strip-components=1 \
 && rm -rf /out/usr/local/include /out/usr/local/share/man /out/usr/local/share/doc \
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
 && tar xzf novnc.tar.gz --strip-components=1 -C /out/opt/novnc noVNC-1.6.0/core noVNC-1.6.0/vendor

# Stage 2: Minimal runtime image on Ubuntu 24.04 LTS (Noble)
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=zh_TW.UTF-8 \
    LANGUAGE=zh_TW:zh:en_US:en \
    LC_ALL=zh_TW.UTF-8 \
    NODE_ENV=production \
    ALIGHT_DATA_DIR=/data \
    ALIGHT_PORT=8848 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Layer 1: System runtime libraries, Xvfb/x11vnc/proxychains, CJK fonts, and non-root user
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates python3 libcurl4t64 \
      locales libxkbcommon-x11-0 x11-xserver-utils \
      xvfb x11vnc x11-apps xdotool proxychains4 libxtst6 \
      libdbus-glib-1-2 libgtk2.0-0t64 libgtk-3-0t64 libasound2t64 libxt6t64 \
      fonts-noto-cjk \
 && locale-gen zh_TW.UTF-8 en_US.UTF-8 \
 && update-locale LANG=zh_TW.UTF-8 LC_ALL=zh_TW.UTF-8 \
 && mkdir -p /usr/share/licenses \
 && cp /usr/share/doc/fonts-noto-cjk/copyright /usr/share/licenses/fonts-noto-cjk-OFL.txt \
 && find /usr/share/fonts/opentype/noto -type f ! -name 'NotoSansCJK-Regular.ttc' -delete \
 && fc-cache -f \
 && useradd -u 1001 -m -d /home/pwuser -s /bin/bash pwuser \
 && mkdir -p /etc/adobe /data /ms-playwright \
 && printf 'AutoUpdateDisable=1\nSilentAutoUpdateEnable=0\nEOLUninstallDisable=1\nLocalStorageLimit=6\nThirdPartyStorage=1\n' > /etc/adobe/mms.cfg \
 && chown -R pwuser:pwuser /data \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /tmp/* /var/tmp/*

# Layer 2: Pre-verified Node.js, Firefox 84, and noVNC from builder stage
COPY --from=assets /out/usr/local /usr/local
COPY --from=assets /out/opt /opt

WORKDIR /app

# Layer 3: Production npm dependencies + Playwright Chromium headless shell (no duplicate full browser or runtime npm)
COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN npm ci --omit=dev \
 && ./node_modules/.bin/playwright install --only-shell --with-deps chromium \
 && { apt-get purge -y --auto-remove fonts-unifont fonts-tlwg-* 2>/dev/null || true; } \
 && find /ms-playwright -path '*/locales/*.pak' ! -name 'en-US.pak' ! -name 'zh-TW.pak' ! -name 'zh-CN.pak' -delete \
 && chmod -R 755 /ms-playwright \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /root/.npm /tmp/* /var/tmp/*

# Layer 4: Application source (fast rebuilds when only app code changes)
COPY --chown=pwuser:pwuser . .
RUN node scripts/patch-ruffle.js && node scripts/make-icons.js && rm -rf /tmp/*

USER pwuser
VOLUME /data
EXPOSE 8848

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ALIGHT_PORT||8848)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
