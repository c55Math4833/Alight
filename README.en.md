# Alight

[繁體中文](README.md) | [简体中文](README.zh-CN.md) | **English**

Self-hosted remote browser: runs Chromium (Ruffle) and Firefox 84 (NPAPI Flash) on the server, allowing you to browse and operate web pages remotely from a phone or desktop browser (installable as a PWA).

> [!WARNING]
> Due to licensing restrictions, this project and its public container image **do not** include proprietary Adobe Flash Player binaries; you must provide the plugin file yourself. When using Native Flash (Firefox 84 compatibility environment), **do not expose this service directly to the public internet**. Deploy it behind a private VPN or an authenticated reverse proxy.

---

## Screenshots

| Sign-In Page | Settings Menu |
| :---: | :---: |
| <img src="docs/0.avif" alt="Alight sign-in page" width="320"> | <img src="docs/2.avif" alt="Alight settings menu" width="320"> |

| Desktop Native Flash | Mobile Trackpad Mode | Mobile CJK Input Bar |
| :---: | :---: | :---: |
| <img src="docs/3.avif" alt="Desktop Native Flash view" width="260"> | <img src="docs/4.avif" alt="Mobile Native Flash trackpad mode" width="220"> | <img src="docs/5.avif" alt="Mobile Native Flash CJK input bar" width="220"> |

---

## System Requirements

- **Architecture**: x86_64 (the Flash compatibility environment only supports x86_64)
- **Container Runtime**: Podman or Docker
- **Shared Memory**: At least 1 GB of shared memory (`--shm-size=1g`)

---

## Native Flash Preparation

Due to licensing restrictions, **this project does not include** proprietary Adobe Flash Player binaries. To use the core **Native Flash** feature, prepare the plugin file first:

1. Obtain a compatible **Linux x86_64 NPAPI `libflashplayer.so`** (recommended: `32.0.0.371`, the final release without the 2021-01-12 kill switch).  
   **Reference checksums (`32.0.0.371` Linux x86_64 NPAPI)**:
     - `libflashplayer.so`  
       SHA-256: `4c56d694fd6d3c4b66e88cdb6504882348a0e14bf939d90362da2902347db538`
     - `flashplayer32_0r0_371_linux.x86_64.tar.gz`  
       SHA-256: `62c1a22af9d3e8cf3f3a219100482d8e274343641bf575cfb312ba1ee50389fd`
2. Place the file on your server (for example `/path/to/libflashplayer.so`) and mount it to `/data/flash/libflashplayer.so` inside the container in the deployment steps below to automatically enable Native Flash.
3. If you do not have the plugin file yet, you can still start the container right away to test using the built-in open-source Ruffle emulator.

---

## Quick Start

### Step 1: Start the Container (Choose One)

#### Option 1: Run Directly with Podman / Docker

Start the service with the default configuration (for Docker, replace `podman` with `docker`):

```sh
# Starts with Chromium + Ruffle by default.
# To enable Native Flash, add the commented -v mount below (with your actual file path):
#   -v /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro \

podman run -d \
  --name alight \
  --init \
  --shm-size=1g \
  -p 127.0.0.1:8848:8848 \
  -v alight-data:/data \
  -e ALIGHT_PASSWORD=your_custom_password \
  ghcr.io/c55math4833/alight:latest
```

#### Option 2: Use Docker Compose

1. Create `compose.yaml`:

```yaml
services:
  alight:
    image: ghcr.io/c55math4833/alight:latest
    container_name: alight
    init: true
    restart: unless-stopped
    shm_size: 1gb
    ports:
      - "127.0.0.1:8848:8848"
    environment:
      - ALIGHT_PASSWORD=your_custom_password
      - ALIGHT_TRUST_PROXY=0
    volumes:
      - alight-data:/data
      # To enable Native Flash, uncomment the line below and set your local path to libflashplayer.so:
      # - /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro

volumes:
  alight-data:
```

2. Start the service:

```sh
podman compose up -d
# or with Docker
docker compose up -d
```

---

### Step 2: Sign In and Configure Native Flash

1. Open `http://127.0.0.1:8848` (or your HTTPS remote URL below) in a browser and sign in with your password.
2. Open the top-right `⋮` menu and go to the **Flash** section:
   - **Mode Switch**: Choose between Native Flash / Ruffle / Off, or click "Open with Native Flash" at any time.
   - **Trusted Sites**: To prevent untrusted pages from launching Native Flash automatically or accidentally, only domains in the trusted list are permitted by default (manage them in the menu or confirm when prompted).
   - **Remember Site**: Native Flash clears temporary profiles after each session by default; to keep logins, HTTP cache, and Flash storage for specific game sites, click "Remember" on the toolbar or add the domain in the menu.

---

## Key Features

- **Native Flash Support (Core)**: Built-in Firefox 84 + Xvfb + noVNC + SOCKS5 isolated runtime supporting AS3 and TCP socket Flash games, complete with a Trusted Sites allowlist, per-site persistence, and switchable open-source Ruffle emulation.
- **Desktop / Mobile Keyboard Modes**: Switch between Auto / Desktop / Mobile in the menu. Desktop mode forwards raw physical key events and hides keyboard icons; Mobile mode displays a visible compose bar in both stream and Native Flash views for smooth mobile IME (Chinese/Japanese/Korean) input.
- **Dual Viewing Modes**: Mirror mode (strips page JS and supports data-saver image compression) and Stream mode (real-time screencast with trackpad gestures).

---

## Password Configuration

Alight supports three login password modes:

1. **Custom Password**: Set `ALIGHT_PASSWORD=your_password` at startup.
2. **Hashed Password**: Set `ALIGHT_PASSWORD_HASH` (scrypt hash format). Takes precedence over `ALIGHT_PASSWORD` and never prints the password to logs.
3. **Auto-Generated Password**: If neither variable is set, a random password is generated on startup and printed in the container logs:
   ```sh
   podman logs alight | grep "login password"
   ```

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `ALIGHT_PASSWORD` | Empty | Plaintext login password. Auto-generated if omitted. |
| `ALIGHT_PASSWORD_HASH` | Empty | scrypt password hash (takes precedence over `ALIGHT_PASSWORD`). |
| `ALIGHT_TRUST_PROXY` | `0` | Set to `1` when behind a reverse proxy that sets `X-Forwarded-For` (e.g. Nginx, Caddy, `tailscale serve`) so login rate-limiting sees the real client IP. |
| `ALIGHT_PORT` | `8848` | Port the server listens on inside the container. |
| `ALIGHT_HOST` | `0.0.0.0` | Bind address inside the container. |
| `ALIGHT_DATA_DIR` | `/data` | Data storage directory inside the container. |
| `ALIGHT_STREAM_QUALITY` | `70` | Stream mode JPEG quality (0–100). |

---

## Data Persistence

- All profiles, bookmarks, history, Native Flash plugin (`/data/flash/`), trusted sites, remembered site data, session keys, and downloads are stored in `/data`.
- Use a named volume (`-v alight-data:/data`) so all data and login sessions survive container rebuilds and updates.

---

## Remote Access (HTTPS / PWA)

By default, Alight binds only to `127.0.0.1:8848`. Remote access from other devices requires **HTTPS** (login cookies enforce the `Secure` attribute, and PWA installation / clipboard access also require HTTPS):

- **Via Reverse Proxy**: Place Alight behind a TLS-enabled reverse proxy such as Nginx or Caddy, and set `ALIGHT_TRUST_PROXY=1`.
- **Via Tailscale Serve (Example)**:
  ```sh
  tailscale serve --bg --https=8848 http://127.0.0.1:8848
  ```
  Also set `ALIGHT_TRUST_PROXY=1` in the container environment.
