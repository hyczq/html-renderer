# HTML 渲染器（自托管版）

把一段 HTML（粘贴 / 上传文件 / 远程 URL 抓取）变成**可设置有效期和访问密码的预览链接**的自托管小服务，并提供凭密钥访问的编辑页、账号体系与历史记录。

**零第三方运行时依赖 · 文件即数据 · 内容级去重 · Docker 一键部署**

[![CI](https://github.com/hyczq/html-renderer/actions/workflows/ci.yml/badge.svg)](https://github.com/hyczq/html-renderer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## 项目特色

- **零第三方运行时依赖**：只用 Node.js 标准库，无需 `npm install`，没有数据库、Redis 或对象存储。
- **文件即数据**：页面、用户、索引全部是 JSON/HTML 文件；备份就是打包 `data/`，迁移就是复制目录。
- **内容级去重**：按 SHA-256 存储正文，多用户相同 HTML 只保留一份，链接与编辑密钥仍各自独立。
- **自托管可控**：数据完全留在自己的服务器；Docker Compose 一条命令启动，也可直接 `node server.js` 运行。
- **安全默认**：预览页独立域名隔离（可配置）、CSP sandbox 兜底、主站 CSP 限制 `base-uri` / `object-src` / `form-action`、SSRF 防护、按 IP 限流、scrypt 密码哈希、HMAC 签名 Cookie、`sessionEpoch` 会话吊销、恢复码找回、原子写与串行化写锁。
- **移动端友好**：响应式布局、刘海屏安全区域、触控尺寸与输入防缩放，文本响应与静态资源 gzip 压缩省流量，共享主题资源按内容哈希版本化并支持长缓存与弱 ETag / 304 协商。
- **统一视觉**：首页、我的页面、登录与编辑页共享 `public/theme.css` 设计令牌与组件（顶栏 / 卡片 / 按钮 / 表单），布局不再各自分叉。
- **完整体验**：深色模式、编辑链接、我的页面、搜索/筛选/排序/分页、状态筛选、收藏、批量管理、创建后调整有效期、到期提醒、HTML 导出/复制、示例模板与快捷键。
- **可验证**：58 项测试覆盖核心流程、预览隔离、Cookie 安全、SSRF 边界、索引重建、blob 回收、账号安全、有效期调整、状态筛选、收藏、批量操作、访问统计、登录回跳、编辑页草稿比较、自定义编码、版本历史、标签、并发单次切换与异常兜底，CI 在 Node 18/20/22/24 上回归。

## 功能

| 功能 | 说明 |
|---|---|
| 🌐 从 URL | 服务端抓取远程 HTML 并保存（GitHub raw / 任意静态页） |
| 📝 粘贴代码 | 直接保存粘贴的 HTML |
| 🧩 示例模板 | 首页“粘贴代码”提供空白页 / 个人主页 / 产品落地页模板，一键填入后继续修改 |
| 📤 上传文件 | 浏览器读取 `.html/.htm` 后提交（≤ `MAX_PASTE_BYTES`，默认 20 MB） |
| ⏳ 灵活有效期 | 生成时可选单次 / 1 天 / 7 天 / 30 天 / 1 年 / 永久，默认 7 天；创建后可在编辑页或“我的页面”随时调整；到期自动删除 |
| 🔒 访问密码 | 可选开启；支持系统生成 6 位密码或自定义 6-64 位密码，可随时重置或关闭；解锁页支持显示/隐藏密码并提示 12 小时免重复输入 |
| 🔗 预览链接 | `GET /p/<code>` 返回存储的 HTML；配置预览域后主站只做 302 跳转；支持 Web Share API 时生成结果可直接分享 |
| 🛡️ 预览隔离 | 独立预览域名只提供只读页面与密码解锁，不暴露账号 API；仅密码链接写路径限定的短期解锁 Cookie |
| 🧭 404 页面 | 不存在的链接返回与全站一致的样式化提示，支持返回首页 / 上一页 |
| ✏️ 编辑链接 | `GET /edit/<code>#key=<editKey>`，凭密钥读取/保存（查询参数 `?key=` 仍兼容）；支持复制当前 HTML、下载 `.html` 文件与历史版本恢复 |
| 🕘 版本历史 | 每次保存内容变化时保留最近 10 个历史版本；恢复历史版本会替换当前内容，当前版本自动进入历史 |
| 💾 本地草稿 | 编辑页将未保存内容自动写入浏览器 `localStorage`；重新打开时提示恢复或丢弃，保存成功后清除 |
| 👤 注册/登录 | 用户名 + 密码，scrypt 哈希，30 天签名 Cookie 会话；登录页支持同源 `next` 回跳 |
| 🛡️ 账号安全 | 修改密码、退出所有设备、一次性恢复码找回、注销账号并删除页面 |
| 📁 我的页面 | 登录后 `/my` 查看全部历史链接，支持按名称/code/标签搜索、按类型/状态/标签筛选、统计卡快捷筛选、收藏、按创建时间/名称/到期时间/最近更新/收藏优先/访问最多/最近访问排序、复制、编辑、标签、调整有效期、重置密码、删除、批量管理与即将到期提醒 |
| 📊 访问统计 | 预览成功后累计访问次数，我的页面显示“访问 N 次”并支持按访问最多排序 |
| 🧹 批量管理 | 我的页面可进入批量模式，对已加载页面批量复制预览链接、批量收藏、调整有效期或删除；仅作用于本人链接，单次最多 200 条 |
| 🏷️ 页面命名 | 生成时可填名称（留空自动取 HTML `<title>` / URL 域名），之后可随时重命名 |
| 🔖 页面标签 | 每条链接可设置最多 5 个标签（1-24 位中英文/数字/下划线/短横线）；标签显示在我的页面并参与搜索 |
| 🔗 自定义编码 | 生成时可指定 4-32 位字母或数字作为链接 code，例如 `/p/demo2026`；全局唯一，重名会被拒绝 |
| ♻️ SHA-256 去重 | 同一用户相同内容在有效期档位相同、未设密码/单次访问时复用原链接，不重复建记录 |
| 🧩 内容级存储 | HTML 按 hash 存 `blobs/<sha256>.html`，不同用户相同内容也只存一份 |
| 🌙 深色模式 | 跟随系统主题，记忆在 localStorage |
| 📱 移动端适配 | 响应式布局、安全区域、触控尺寸优化、输入不触发 iOS 缩放 |

生成时可在弹窗中填写自定义编码（4-32 位字母或数字），该编码会成为链接的 `code` 与预览路径；与已有链接（包括随机 code）冲突时生成失败，不会覆盖。填写自定义编码时会跳过自动复用，确保按指定路径创建新链接。编码区分大小写，服务端按 Linux 大小写敏感文件系统设计。

### 去重规则

- **同一登录用户**重复生成相同内容 → 在有效期档位相同、且都未设置密码/单次访问时，返回**同一个 code / editKey**（`reused: true`），不新增记录。
- **不同用户**生成相同内容 → 各自有独立的 code 与 editKey（编辑权限互不影响），但 HTML 正文在 `blobs/` 中**只存一份**。
- **匿名用户**：同一浏览器（`hr_aid` Cookie）重复生成相同内容 → 复用同一链接；不同浏览器之间不共享（避免泄露 editKey）。

## 链接有效期与访问密码

生成链接时可以选择有效期：

| 档位 | 行为 |
|---|---|
| 单次 | 首次成功打开后立即失效；聊天软件的链接预览也可能消耗；7 天内未访问也会自动过期 |
| 1 天 / 7 天 / 30 天 / 1 年 | 从创建时开始计时，到期自动删除 |
| 永久 | 不自动过期，仍可手动删除 |

默认选择 **7 天**。过期链接由后台清扫任务删除（默认每分钟一次，启动时也会清理），正文在最后一个引用释放后回收。已设置密码的链接在 **我的页面 → 🔒 密码** 或编辑页的“有效期与访问密码”面板中重置；重置后旧密码和旧解锁 Cookie 立即失效。

已创建链接的有效期可在 **我的页面 → 🕒 有效期** 或编辑页的“有效期与访问密码 → 调整有效期”中修改。所有档位都会从保存时刻重新计时（因此选择相同档位可用于续期）；改为“永久”会清除到期时间；改为“单次”会重新启用首次访问后失效的保护。已过期或已被单次访问消耗的链接无法通过调整有效期复活。登录用户可操作自己的链接，匿名用户凭编辑密钥操作，接口同样按 IP 限流。

在“我的页面”点击 **批量** 进入批量模式，可勾选当前已加载的页面（支持全选已加载）、批量复制预览链接、批量收藏/取消收藏、批量调整有效期或批量删除。批量操作只影响当前登录用户自己的链接，其他用户或不存在的 code 会被跳过并在结果中提示；距离到期不超过 3 天的普通链接会显示“即将到期”徽标，便于优先处理。“3 天内到期”和“已收藏”统计卡可直接点击，快速应用对应状态筛选。

全站复制失败时（剪贴板权限被拒绝或 `execCommand` 被阻止），会自动弹出一个只读文本框并全选内容，方便手动复制；统计卡使用原生 `button`，支持键盘触发并保留当前筛选状态。

共享主题资源 `/theme.css`、`/theme.js` 按内容哈希生成 `?v=` 版本参数，并设置 `Cache-Control: public, max-age=31536000, immutable`；更新代码后页面会引用新版本 URL，避免旧缓存导致样式或脚本不同步。

“我的页面”还提供状态筛选（全部状态 / 即将到期 / 已加密 / 永久 / 单次 / 已收藏）和“3 天内到期”“已收藏”统计卡。状态筛选与类型、搜索、排序、分页可以组合使用；账户总统计始终按全部页面计算，不随筛选变化。到期提醒与统计不计入单次链接（单次链接单独显示“单次”徽标）。每条链接右上角的星标可收藏/取消收藏，收藏状态保存在账号记录中。

每条链接会显示累计访问次数（含 304 缓存命中，HEAD 探测不计数）与最近访问时间。普通链接的访问计数和时间先聚合在内存，在打开“我的页面”、过期清扫或服务关闭时批量落盘；单次链接在首次成功预览时直接记录。这样既能让访问统计可见，又避免每次预览都同步写盘；进程被强制终止时，尚未落盘的普通链接计数可能丢失。

“我的页面”中每条链接可设置最多 5 个标签；标签以 `#标签` 形式显示，点击即可按该标签搜索，也可用标签下拉框按标签精确筛选。搜索框同时匹配名称、code、类型和标签；清空标签即可移除。

登录页支持 `?next=` 同源回跳：会话过期时，`/my` 与 `/settings` 会带上目标路径，登录/注册成功后返回原页面；`next` 只接受同源路径，外部地址会被忽略并回到 `/my`。

访问密码有两种设置方式：

- **系统生成**：6 位数字，创建后只显示一次，适合随手分享；
- **自定义**：6-64 位，适合需要自己记住或统一管理的场景。

密码使用独立 salt 的 scrypt 哈希保存，不会明文落盘。解锁 Cookie 有效期 12 小时，只作用于当前链接路径。解锁页提供密码显示/隐藏按钮，并提示解锁成功后本设备 12 小时内无需重复输入。6 位数字密码仅提供轻量保护，服务同时按 IP 限制解锁尝试次数（10 分钟内 8 次）。

首页生成结果在浏览器支持 Web Share API 时显示“分享链接”按钮，可直接调起系统分享；用户取消分享不会回退，其他失败会提示并复制链接。不支持该 API 的浏览器不显示此按钮，仍可使用“复制全部信息”。

## 快速开始

### 本地运行

要求 Node.js >= 18，无需 `npm install`（没有任何第三方依赖）。

```bash
DATA_DIR=./data PORT=3000 npm start
# 打开 http://localhost:3000
```

> `DATA_DIR` 默认是 `/data`（为容器设计）。本地运行请显式指定可写目录，否则可能因权限失败。

### Docker Compose

```bash
cp .env.example .env          # 可选：修改 BRAND_NAME、PREVIEW_ORIGIN 等
mkdir -p data/pastes
sudo chown -R 10001:10001 data   # 容器内以 uid 10001 运行
docker compose up -d --build
curl http://127.0.0.1:8899/healthz   # -> ok
```

默认映射 `8899:3000`，数据落在 `./data`（bind mount，随宿主机备份）。若修改 `docker-compose.yml` 中的端口映射，请同步调整访问地址。

服务器本地差异（如额外端口、资源限制）建议放在 `docker-compose.override.yml`：Compose 会自动合并，该文件已被 `.gitignore` 忽略，整目录部署也不会覆盖它。

### 反向代理

建议放在 Caddy / Nginx 之后并启用 HTTPS。以 Caddy 为例：

```caddyfile
example.com {
    reverse_proxy 127.0.0.1:8899
}
```

反代场景保持 `TRUST_PROXY=1`，并确保反代传递 `X-Forwarded-Proto`，这样会话 Cookie 会在 HTTPS 下带 `Secure`、限流能取到真实客户端 IP，同源写请求的 Origin 协议校验也能通过。

### 预览隔离（强烈建议）

预览页会执行用户提供的任意 HTML/JS，因此必须和账号体系分开。配置 `PREVIEW_ORIGIN` 后：

- 主站 `/p/<code>` 不再渲染 HTML，只返回 `302` 到预览域；
- 预览域只提供 `GET/HEAD /p/<code>` 与密码解锁表单 `POST /p/<code>`，其他路径一律 `404`；
- 预览域不读取账号会话、不暴露 `/api/*`；仅密码链接会写入一个 `Path=/p/<code>` 的短期 HttpOnly 解锁 Cookie；
- 会话 Cookie 是 host-only 的，不会被发送到预览子域。

条件允许时建议使用**不同注册域**（例如 `example-preview.com`）；至少也要用独立子域。独立子域已能阻断读取主站会话，不同注册域还能避免子域写父域 Cookie 的副作用。`PREVIEW_ORIGIN` 必须指向与主站不同的域名，不能填主站自身。

以 Caddy 为例，把两个域名都反代到同一个服务：

```caddyfile
example.com {
    reverse_proxy 127.0.0.1:8899
}

preview.example.com {
    reverse_proxy 127.0.0.1:8899
}
```

`.env` 中设置：

```bash
PREVIEW_ORIGIN=https://preview.example.com
```

Nginx 同理，需要保留原始 `Host` 并传递协议：

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

应用会按 Host 分流，并按协议校验同源写请求。

> 不要用「同域名不同端口」代替独立域名：Cookie 不按端口隔离，端口方案不能真正隔离会话。
>
> 如果暂时没有独立域名，应用会默认给预览页加 `CSP sandbox`（不透明源），阻断同源读取 `/api/my` 等接口；但部分依赖 `localStorage` 或同源 API 的 HTML 可能无法正常运行。要完整兼容并彻底隔离，请配置 `PREVIEW_ORIGIN`。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `/data` | 数据目录（本地运行请改成 `./data`） |
| `BRAND_NAME` | `HTML 渲染器` | 页面标题/品牌名 |
| `MAX_PASTE_BYTES` | `20971520` | 单页最大字节数（20 MB） |
| `mem_limit` | `512m`（compose） | 容器内存上限；20 MB 单页上限需要 ≥ 512 MB 内存，若下调 `MAX_PASTE_BYTES` 可按比例降低 |
| `TRUST_PROXY` | `1`（compose） | 是否信任 `X-Forwarded-For` / `CF-Connecting-IP` / `X-Forwarded-Host` / `X-Forwarded-Proto`；直接暴露公网时设为 `0` |
| `FETCH_TIMEOUT_MS` | `12000` | 抓取远程 URL 的总超时（毫秒，所有重定向共享） |
| `URL_FETCH_ENABLED` | `1` | 是否允许从 URL 抓取；设为 `0` 可关闭该功能 |
| `FETCH_ALLOWED_PORTS` | `80,443` | URL 抓取允许的端口白名单，逗号分隔 |
| `BLOB_GC_GRACE_MS` | `600000` | 无引用 blob 的延迟回收时间（毫秒） |
| `LINK_DEFAULT_EXPIRY` | `7d` | 新建链接默认有效期：`once` / `1d` / `7d` / `30d` / `1y` / `never` |
| `LINK_SWEEP_INTERVAL_MS` | `60000` | 过期链接清扫间隔（毫秒，最小 1000） |
| `PREVIEW_ORIGIN` | 空 | 预览页独立 Origin，例如 `https://preview.example.com`；强烈建议设置 |
| `PREVIEW_SANDBOX` | 未设置 `PREVIEW_ORIGIN` 时 `1` | 是否给预览页加 CSP sandbox（`1/0`）；独立域名下默认 `0` 以保持页面兼容；未配置 `PREVIEW_ORIGIN` 时禁止设为 `0` |

## 数据目录

```
data/
  secret.key                 # 会话签名密钥（首次启动生成，勿删）
  users/u_<id>.json          # 用户（scrypt 哈希 + salt）
  index/users.json           # 用户名 → userId
  index/user-pastes/<id>.json# 旧版用户索引；启动时忽略，可由 pastes/ 重建
  pastes/<code>.json         # 链接记录（唯一事实来源：code/editKey/hash/大小/时间）
  blobs/<sha256>.html        # HTML 正文，按内容哈希去重
```

旧版本的 `pastes/<code>.json`（内嵌 `html`）会在启动时自动迁移到 `blobs/`。

服务启动时也会把没有被任何 paste 引用的孤儿 blob 加入延迟回收队列；如果存在无法加载的 paste 记录则跳过自动回收，避免误删仍待恢复的正文。

备份：直接打包整个 `data/` 即可；容器本身无状态，可随时重建。

## HTTP API

错误统一以 HTTP 200 + `{"success":false,"error":"..."}` 返回；未登录返回 `needLogin:true`。

| 方法 | 路径 | 入参 | 返回 |
|---|---|---|---|
| POST | `/generate` | `{"type":"code","code":"<html>","name":"可选","alias":"可选自定义编码","expiry":"7d","passwordMode":"none|auto|custom","password":"自定义密码"}`（URL 类型用 `url`） | `{"success":true,"code":"...","editKey":"...","expiry":"7d","expiresAt":"...","singleUse":false,"passwordProtected":false,"password":"仅自动生成时返回"}` |
| GET | `/p/:code` | — | 原始 HTML；配置 `PREVIEW_ORIGIN` 后主站返回 302 到预览域 |
| GET | `/edit/:code#key=` | — | 编辑页（`?key=` 仍兼容） |
| GET | `/api/get?code=` | `X-Edit-Key` 请求头（或 `key` 查询参数） | `{"success":true,"html":"...","history":[{"hash":"...","size":123,"savedAt":"..."}]}` |
| POST | `/api/save` | `{"code":"...","key":"...","html":"...","name":"可选"}` | 保存内容/名称；内容变化时旧版本进入历史，返回 `hash/size/updatedAt/history` |
| POST | `/api/restore` | `{"code":"...","key":"可选","hash":"..."}` | 登录所有者或持 editKey 恢复历史版本，当前版本进入历史 |
| POST | `/api/register` | `{"username":"...","password":"..."}` | 注册并登录 |
| POST | `/api/login` | 同上 | 登录 |
| POST | `/api/logout` | — | 退出当前设备 |
| POST | `/api/password` | `{"oldPassword":"...","newPassword":"..."}` | 修改密码并吊销旧会话 |
| POST | `/api/logout-all` | — | 退出所有设备，吊销全部会话 |
| POST | `/api/recovery-codes` | `{"password":"..."}` | 生成 10 个一次性恢复码 |
| POST | `/api/recover` | `{"username":"...","code":"...","newPassword":"..."}` | 用恢复码重置密码并登录 |
| POST | `/api/account/delete` | `{"password":"...","confirmUsername":"..."}` | 注销账号并删除页面 |
| GET | `/api/me` | — | 当前用户 |
| GET | `/api/my?offset=&limit=&q=&type=&status=&tag=&sort=` | — | `{total, matched, sort, status, tag, tags, stats, items:[{code,editKey,size,createdAt,lastViewedAt,...}]}`；`tags` 为账户标签及数量；`status=all|expiring|password|permanent|once|starred`；`tag` 为精确标签筛选；`sort=newest|oldest|name|expiring|updated|starred|views|viewed`（默认 `newest`）；`stats` 含 `count/bytes/expiring/passwordProtected/singleUse/starred` |
| POST | `/api/delete` | `{"code":"..."}` | 删除自己的记录，返回更新后的 `stats` |
| POST | `/api/batch` | `{"action":"delete|expiry|star","codes":["..."],"expiry":"action=expiry 时必填","starred":"action=star 时必填"}` | 批量删除、调整有效期或收藏/取消收藏自己的链接；最多 200 个 code，返回 `requested/affected/skipped/stats` |
| POST | `/api/star` | `{"code":"...","starred":true|false}` | 收藏/取消收藏自己的链接 |
| POST | `/api/rename` | `{"code":"...","name":"...","key":"可选"}` | 重命名（登录所有者或持 key 均可） |
| POST | `/api/link/password` | `{"code":"...","key":"可选","action":"generate|set|remove","password":"自定义时必填"}` | 设置/重置/关闭访问密码；`generate` 返回一次性明文 `password` |
| POST | `/api/link/expiry` | `{"code":"...","key":"可选","expiry":"once|1d|7d|30d|1y|never"}` | 登录所有者或持 editKey 调整有效期，从当前时间重新计时并返回最新有效期字段 |
| POST | `/api/link/tags` | `{"code":"...","key":"可选","tags":["工作","demo"]}` | 登录所有者或持 editKey 设置/清空链接标签；最多 5 个 |
| GET | `/healthz` | — | `ok` |

页面路由：`GET /`（首页）、`GET /login`（登录/注册）、`GET /my`（我的页面）、`GET /settings`（账号安全）、`GET /recover`（恢复码找回）。

## 快捷操作

| 快捷键 | 位置 | 作用 |
|---|---|---|
| `Ctrl/⌘ + Enter` | 首页 | 快速生成 |
| `Ctrl/⌘ + S` | 编辑页 | 保存修改 |
| `Tab` | 编辑页代码框 | 插入两个空格（不跳出输入框） |
| `/` | 我的页面 | 聚焦搜索框 |

编辑页会显示当前字节数（接近配置上限时变色警告），有未保存修改时关闭页面会提示，并支持复制当前 HTML、下载 `.html` 文件、本地草稿自动保存与历史版本恢复；保存内容变化时旧版本自动进入历史（最多 10 个），恢复后当前版本也会保留。重新打开编辑页时若发现不同草稿，会先暂停编辑并提示恢复或丢弃，保存成功后只清理本标签写入的草稿。草稿存储按 code 与编辑密钥指纹隔离，只保存在当前浏览器。首页“粘贴代码”提供空白页 / 个人主页 / 产品落地页示例模板。「我的页面」支持服务端全量搜索（名称 / code / 标签 / 类型）、按「全部 / 代码 / URL」筛选、按状态筛选、按创建时间/名称/到期时间/最近更新/收藏优先排序、分页加载、弹窗内联重命名、标签编辑与批量管理；占用空间统计会同时计入历史版本 blob（按 hash 去重）。

## 项目结构

```
server.js                 # 进程入口：初始化 + 监听 + 优雅退出
src/
  config.js               # 环境变量、数据目录、页面模板
  http.js                 # 请求体读取、JSON/文本/HTML 响应、异步 gzip
  rate-limit.js           # 进程内滑动窗口限流
  store.js                # 文件存储、内存索引、blob 引用计数、原子写/写锁
  auth.js                 # scrypt 密码、sessionEpoch 会话、恢复码
  fetch-html.js           # 远程 URL 抓取：DNS 固定、SSRF 防护、端口白名单
  handlers.js             # 业务处理器（生成/读取/保存/重命名/删除等）
  app.js                  # 路由、CSP、预览 ETag/304
  bootstrap.js            # 建目录、密钥、旧数据迁移
public/                   # index / edit / login / my / settings / recover / 404 页面、theme.css/theme.js 与 avatar.svg
test/api.test.js          # 端到端冒烟测试（node:test）
scripts/doctor.js         # 数据自检：缺失 blob / hash 不一致 / 孤儿 blob
scripts/reset-password.js # 管理员重置密码并吊销会话
Dockerfile
docker-compose.yml
deploy.sh                 # tar over ssh 部署脚本（需自行设置 HOST）
.env.example
SECURITY.md
CONTRIBUTING.md
CODE_OF_CONDUCT.md
.github/                  # CI、Issue / PR 模板
```

## 开发与测试

```bash
npm test
npm run doctor             # 数据自检（只读）
npm run doctor -- --fix-orphans  # 索引加载无错误时清理孤儿 blob
npm run reset-password -- <username> <newPassword>  # 管理员重置密码并吊销会话
```

测试会启动真实 HTTP 服务并使用临时数据目录，覆盖：健康检查、gzip 压缩、匿名/登录生成、自定义编码与唯一性、预览、读取、保存与版本历史恢复、去重、并发去重、注册登录、我的页面搜索/排序（含最近更新/收藏优先/访问最多/最近访问）/状态筛选、收藏、标签搜索与标签筛选、重命名、删除、有效期调整、批量删除/批量有效期/批量收藏/批量复制文本、访问次数统计、登录 next 回跳安全、编辑页草稿比较、并发单次切换、SSRF 拦截、IPv6 私网边界、端口白名单、重启索引重建、blob 引用计数/回收、旧数据迁移、改密/退出所有设备/恢复码/注销账号。CI 在 Node 18/20/22/24 上运行。

## 部署脚本

`deploy.sh` 通过 `tar over ssh` 把当前目录（排除 `data/`、`.git`、`.env`）同步到服务器并执行 `docker compose up -d --build`：

```bash
HOST=root@your-server ./deploy.sh
# 可选：KEY=~/.ssh/id_ed25519 REMOTE_DIR=/opt/html-renderer
```

脚本不再内置任何服务器地址或密钥路径，请通过环境变量传入。

> `.env` 不会随部署脚本上传。如需自定义 `BRAND_NAME` 等配置，请在服务器上的 `REMOTE_DIR` 下自行创建 `.env`（可从 `.env.example` 复制）。

## 安全注意

预览页会执行任意 HTML/JS。请配置 `PREVIEW_ORIGIN` 使用独立预览域名，**不要**在该域名下放置登录态或敏感 Cookie；应用会保证预览域只读、无账号 API；密码链接只写路径限定的短期解锁 Cookie。未配置独立域名时，预览页默认使用 `CSP sandbox` 不透明源作为兜底。完整威胁模型与加固清单见 [SECURITY.md](SECURITY.md)。

其他要点：

- 密码使用 `crypto.scrypt`（N=16384）加盐哈希，会话 Cookie 为 `HttpOnly; SameSite=Lax`，HTTPS 下自动加 `Secure` 并使用 `__Host-` 前缀（host-only，降低子域 Cookie 注入风险）。改密、退出所有设备、恢复码重置都会递增 `sessionEpoch`，已有 token 立即失效；改密和管理员重置还会清空旧恢复码。
- 恢复码在「账号安全」页面生成，只显示一次；每个恢复码只能使用一次。没有恢复码时，管理员可用 `npm run reset-password -- <username> <newPassword>` 重置并吊销旧会话。
- 编辑密钥等同密码；匿名用户丢失后无法找回，登录用户可在「我的页面」查看。code 为 8 位、editKey 为 16 位，均由加密随机数生成。
- URL 抓取做 SSRF 防护：DNS 只解析一次并固定到已校验 IP（防 DNS 重绑定），拦截 IPv4/IPv6 私网、回环、链路本地、元数据、NAT64、6to4、Teredo 等地址；默认只允许 80/443 端口，逐跳复验重定向，最多 5 跳、所有重定向共享 12 秒总超时、解压后默认 20 MB（下载压缩体积上限 8 MB）；可用 `URL_FETCH_ENABLED=0` 完全关闭。
- 按 IP 限流：生成（登录用户 200 次/小时、匿名 60 次/小时，身份分桶）、保存 300 次/小时、登录注册 30 次/15 分钟。
- 数据备份只需打包 `data/`，但请妥善保管 `secret.key`。

## 贡献

欢迎提交 Issue 和 Pull Request。参与前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)；安全漏洞请按 [SECURITY.md](SECURITY.md) 的流程私下报告，不要公开提交 Issue。

## License

[MIT](LICENSE)
