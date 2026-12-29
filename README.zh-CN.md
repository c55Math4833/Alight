# Alight

[繁體中文](README.md) | **简体中文** | [English](README.en.md)

自托管远程浏览器：在服务器端运行 Chromium (Ruffle) 与 Firefox 84 (NPAPI Flash)，通过手机或电脑浏览器（支持安装为 PWA）远程操作网页。

> [!WARNING]
> 基于授权原因，本项目与公开镜像**不包含** Adobe Flash Player 专有二进制文件，需由用户自行准备插件文件。启用原生 Flash（Firefox 84 兼容环境）时，**请勿直接将服务暴露于公网**，建议部署在专用 VPN 或具备身份验证的反向代理后方。

---

## 界面预览

| 登录界面 | 设置菜单 |
| :---: | :---: |
| <img src="docs/0.avif" alt="Alight 登录界面" width="320"> | <img src="docs/2.avif" alt="Alight 设置菜单" width="320"> |

| 桌面版原生 Flash | 移动版触控板模式 | 移动版中文输入栏 |
| :---: | :---: | :---: |
| <img src="docs/3.avif" alt="桌面版原生 Flash 界面" width="260"> | <img src="docs/4.avif" alt="移动版原生 Flash 触控板模式" width="220"> | <img src="docs/5.avif" alt="移动版原生 Flash 中文输入栏" width="220"> |

---

## 系统要求

- **硬件架构**：x86_64（Flash 兼容环境仅支持 x86_64）
- **容器环境**：Podman 或 Docker
- **共享内存**：需配置至少 1 GB 共享内存（`--shm-size=1g`）

---

## 原生 Flash 事前准备

基于授权原因，**本项目不包含** Adobe Flash Player 专有二进制文件。如需使用本项目主打的**原生 Flash**功能，请先自行准备插件文件：

1. 获取兼容的 **Linux x86_64 NPAPI `libflashplayer.so`**（建议 `32.0.0.371`，最后一版无 2021-01-12 停用机制）。  
   **参考校验信息（`32.0.0.371` Linux x86_64 NPAPI）**：
     - `libflashplayer.so`  
       SHA-256：`4c56d694fd6d3c4b66e88cdb6504882348a0e14bf939d90362da2902347db538`
     - `flashplayer32_0r0_371_linux.x86_64.tar.gz`  
       SHA-256：`62c1a22af9d3e8cf3f3a219100482d8e274343641bf575cfb312ba1ee50389fd`
2. 将该文件放在服务器本地路径（例如 `/path/to/libflashplayer.so`），在下方部署步骤中挂载至容器内的 `/data/flash/libflashplayer.so` 即可自动启用。
3. 若尚未准备插件文件，仍可直接先启动容器测试，系统会自动使用内置的开源 Ruffle 模拟器。

---

## 快速开始

### 步骤 1：启动容器（二选一）

#### 方式一：容器命令直接运行

先以默认配置启动服务（如使用 Docker，将 `podman` 替换为 `docker` 即可）：

```sh
# 默认仅启动 Chromium + Ruffle；
# 如需启用原生 Flash，请在启动命令中补上下方被注释的 -v 挂载参数（并替换为实际文件路径）：
#   -v /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro \

podman run -d \
  --name alight \
  --init \
  --shm-size=1g \
  -p 127.0.0.1:8848:8848 \
  -v alight-data:/data \
  -e ALIGHT_PASSWORD=请在此输入自定义密码 \
  ghcr.io/c55math4833/alight:latest
```

#### 方式二：使用 Docker Compose

1. 创建 `compose.yaml`：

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
      - ALIGHT_PASSWORD=请在此输入自定义密码
      - ALIGHT_TRUST_PROXY=0
    volumes:
      - alight-data:/data
      # 如需启用原生 Flash，请取消下方注释并改为本地 libflashplayer.so 的实际路径：
      # - /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro

volumes:
  alight-data:
```

2. 启动服务：

```sh
podman compose up -d
# 或使用 docker
docker compose up -d
```

---

### 步骤 2：登录并配置原生 Flash

1. 在浏览器打开 `http://127.0.0.1:8848`（或通过下方 HTTPS 远程连接地址），输入设置的密码登录。
2. 点击右上角 `⋮` 菜单，进入 **Flash** 区域：
   - **模式切换**：可选择「原生 Flash / Ruffle / 不使用」，也可随时点击「用原生 Flash 打开」。
   - **信任网站列表**：为避免不可信网页自动或意外启动原生 Flash，系统默认仅允许列表内的域名打开原生 Flash（可在菜单管理，或在打开未信任网站时按提示确认加入）。
   - **记住此站**：原生 Flash 默认用完即清除临时数据；如需保留特定游戏网站的登录、缓存与存档，可点击工具栏的「记住此站」或在菜单中添加域名。

---

## 主要功能

- **原生 Flash 支持（核心）**：内置 Firefox 84 + Xvfb + noVNC + SOCKS5 隔离环境，完整支持 AS3 与 TCP Socket 的大型 Flash 游戏，搭配「信任网站列表」与「记住此站」，同时提供开源 Ruffle 模拟器可切换。
- **桌面版／移动版键盘模式**：菜单可切换「自动／桌面版／移动版」；桌面版直接发送实体按键并隐藏键盘图标，移动版在串流与原生 Flash 中显示可见输入栏，完整兼容手机中文输入法。
- **双浏览模式**：镜像模式（无网站 JS、支持省流量图片压缩）与串流模式（实时画面串流＋触控板手势）。

---

## 密码设置

Alight 提供三种登录密码验证方式：

1. **自定义密码**：启动时设置环境变量 `ALIGHT_PASSWORD=你的密码`。
2. **安全哈希密码**：设置 `ALIGHT_PASSWORD_HASH`（scrypt 哈希格式），设置后优先于明文密码，日志中不会输出密码信息。
3. **随机生成密码**：若未指定密码变量，系统会在启动时自动生成随机密码，可通过容器日志查看：
   ```sh
   podman logs alight | grep "login password"
   ```

---

## 环境变量

| 变量名称 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ALIGHT_PASSWORD` | 留空 | 登录明文密码。若未提供则自动随机生成。 |
| `ALIGHT_PASSWORD_HASH` | 留空 | 密码的 scrypt 哈希值（优先级高于明文密码）。 |
| `ALIGHT_TRUST_PROXY` | `0` | 前方有反向代理且传递 `X-Forwarded-For` 请求头（如 Nginx、Caddy、`tailscale serve`）时请设为 `1`，登录限速功能才能正确识别客户端真实 IP。 |
| `ALIGHT_PORT` | `8848` | 容器内部服务监听端口。 |
| `ALIGHT_HOST` | `0.0.0.0` | 容器内部服务监听地址。 |
| `ALIGHT_DATA_DIR` | `/data` | 容器内部数据存放路径。 |
| `ALIGHT_STREAM_QUALITY` | `70` | 画面串流 JPEG 画质（范围 0-100）。 |

---

## 数据持久化

- 所有配置文件、书签、历史记录、原生 Flash 插件（`/data/flash/`）、信任列表与记忆数据、Session 密钥及下载文件均保存在容器内的 `/data` 目录。
- 建议使用具名数据卷（`-v alight-data:/data`），容器重建或更新时可完整保留所有数据与登录状态。

---

## 远程连接（HTTPS / PWA）

默认仅监听本机 `127.0.0.1:8848`。如需从手机或其它电脑远程连接，非本机连接必须使用 **HTTPS**（登录 Cookie 强制启用 `Secure` 属性，PWA 安装与剪贴板访问同样需要 HTTPS）：

- **通过反向代理**：将服务置于 Nginx、Caddy 等具备 TLS 证书的反向代理后方，并建议设置 `ALIGHT_TRUST_PROXY=1`。
- **通过 Tailscale Serve（示例）**：
  ```sh
  tailscale serve --bg --https=8848 http://127.0.0.1:8848
  ```
  同时建议在容器环境变量中设置 `ALIGHT_TRUST_PROXY=1`。
