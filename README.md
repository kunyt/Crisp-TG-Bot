# Crisp TG Bot

让 [Crisp](https://crisp.chat) 客服系统通过 Telegram 话题群快速回复访客：每个 Crisp 会话对应群里的一个话题，客服在话题里直接回复即可。

## 功能

- 每个 Crisp 会话自动创建一个 TG 话题，置顶访客信息（邮箱、电话、位置、设备、自定义数据，兼容 V2Board 套餐/流量字段）
- 访客的文字、图片、文件、音频转发到话题；客服在话题内回复文字/图片发回访客，加粗、斜体、删除线、代码和链接会转成 Crisp 的 Markdown 格式（下划线等无法对应的格式按纯文本发送）
- 客服编辑已发出的消息时会提示「修改不会同步给访客」；`/info` 重新置顶访客信息时会取消旧的置顶
- 发送成功打 👌 反应，失败在话题内明确提示，不会静默丢消息
- 访客消息不丢：转发到 TG 成功后才在 Crisp 标记已读；RTM 断线或程序重启期间的访客消息，重连后自动从 Crisp 补发（带「补发」标记，按指纹去重），转发失败的每 5 分钟重试
- 群内限流时（Telegram 限制单群约 20 条/分钟），同一会话积压的文字合并为一条发送，积压过多会在日志中告警
- 可选同步在 Crisp 后台的客服回复到话题，多人协作不丢上下文
- 关键词自动回复（带冷却），以及兼容 OpenAI 协议的 AI 回复（可配模型、接口地址、上下文轮数）
- AI 默认「草稿模式」：回答先发到话题，客服点按钮确认后才发给访客；可配屏蔽词、单次长度、每会话每小时与每日调用上限
- 人工客服回复后自动暂停该会话 AI，避免人机抢答
- 话题内命令：`/ai` 开关 AI、`/info` 刷新访客信息、`/close` 结束会话并关闭话题
- Crisp 中标记已解决时自动关闭话题，访客再来消息自动重开；话题被误删会自动重建
- 默认只有群管理员能回复访客、使用命令和按钮，也可用 `admins` 指定用户；非管理员或在无会话的话题里发言会收到提示，不会静默丢弃
- 不同会话的客服回复并行处理（同一话题内保持顺序），发图慢不会卡住其他会话
- 访客发来的文件链接只接受 http/https，并显示真实域名，防止伪装链接

## 技术栈

| 部分 | 选型 |
| --- | --- |
| 运行时 | Node.js 26 LTS，ESM + TypeScript 7（strict，编译目标 ES2025） |
| Telegram | [grammY](https://grammy.dev) 1.48，runner 按话题并行处理，auto-retry 与 throttler 插件处理限流 |
| Crisp | 官方 [node-crisp-api](https://github.com/crisp-im/node-crisp-api) 12.1，自带 RTM 的鉴权、断线重连与事件类型 |
| AI | 官方 `openai` SDK 7.69，任何兼容 OpenAI 协议的服务都可用 |
| 存储 | Node 内置 `node:sqlite`，无原生编译依赖 |
| 测试 | Vitest 5.1 |

## 部署

部署前请先完成下文「准备工作」：拿到 Bot Token、建好开启话题的群（Bot 是管理员），并在 Crisp 安装好插件。

有两种部署方式，用同一个安装脚本：

| | 轮询模式（默认） | 站点模式（`--domain`） |
| --- | --- | --- |
| 收消息方式 | 机器人主动连接 Telegram（长轮询）和 Crisp（WebSocket） | Telegram 和 Crisp 把消息推送（Webhook）到你的域名 |
| 需要 | 能访问外网即可，不开放端口 | 域名解析到服务器、Nginx、HTTPS 证书 |
| 目录 | `/opt`、`/etc`、`/var/lib` | `/www/wwwroot/<域名>`、`/data/wwwlogs`，与 OneinStack 一致，均可用参数修改 |
| 适合 | 单独的机器人服务器 | 已有 OneinStack / LNMP 环境、想像普通站点一样管理 |

站点模式下 Crisp 推送失败会自动重试，不依赖一条长连接；两种模式在程序启动时都会从 Crisp 补发停机期间的访客消息。

### Debian 13：轮询模式

**首次安装**

```bash
sudo apt-get install -y git
git clone https://github.com/kunyt/Crisp-TG-Bot.git && cd Crisp-TG-Bot
sudo deploy/debian/install.sh                 # 安装 Node.js、构建程序、注册服务
sudo nano /etc/crisp-tg-bot/config.yml        # 填写 Token、群 ID、Crisp 插件信息
sudo systemctl start crisp-tg-bot
journalctl -u crisp-tg-bot -f                 # 查看日志
```

启动成功后，日志里依次出现 `Crisp credentials verified`、`Logged in to Telegram`、`Crisp RTM connected`、`Telegram polling started`。随后在网站上用访客身份发一条消息，确认群里自动建了话题；在话题里回复一条，确认访客能收到。

安装脚本会：
- 从 nodejs.org 下载 Node.js 26 LTS，先校验发布者 GPG 签名（公钥取自 GitHub 上的 nodejs/release-keys），再校验 SHA256。Debian 13 仓库自带的 Node 20 缺少 `node:sqlite`，所以不能用；
- 以 `nobody` 用户、禁用依赖安装脚本（`--ignore-scripts`）在 `/opt/crisp-tg-bot.new` 构建，成功后才替换 `/opt/crisp-tg-bot`；
- 生成加固过的 `crisp-tg-bot.service`：以临时用户（`DynamicUser`）运行，配置文件仅 root 可读，通过 `LoadCredential` 交给服务；数据保存在 `/var/lib/crisp-tg-bot`。

**升级**

```bash
cd Crisp-TG-Bot && git pull
sudo deploy/debian/install.sh
```

再次运行脚本就是升级，配置文件不会被覆盖：
- 新版本构建成功后才替换，旧版本保留在 `/opt/crisp-tg-bot.prev`；
- 构建失败时，正在运行的版本不受影响；
- 重启后 15 秒内服务没能稳定运行，会自动回滚到旧版本。

升级前请看一眼 [docs/AUDIT.md](docs/AUDIT.md) 末尾的「升级注意事项」。从 3.0 早期版本升级时要注意两点：默认只有群管理员能回复访客；AI 默认先生成草稿，客服确认后才发送。

**回滚**

```bash
sudo deploy/debian/install.sh --rollback
```

在当前版本和 `/opt/crisp-tg-bot.prev` 之间切换，并重启服务。

**服务管理**

| 操作 | 命令 |
| --- | --- |
| 查看状态 | `systemctl status crisp-tg-bot` |
| 查看日志 | `journalctl -u crisp-tg-bot -f`（最近一小时：`journalctl -u crisp-tg-bot --since -1h`） |
| 修改配置后生效 | `sudo systemctl restart crisp-tg-bot` |
| 停止 / 禁止开机启动 | `sudo systemctl stop crisp-tg-bot` / `sudo systemctl disable crisp-tg-bot` |

退出码说明：
- **退出码 1**：运行中出现致命错误，systemd 会自动重启。例如 Telegram 轮询停止（Token 被吊销、同一个 Bot 在别处也在运行），或者与 Crisp 实时通道断开超过 5 分钟。
- **退出码 2**：配置错误，不会自动重启。例如缺少必填项、Crisp 插件密钥失效、数据库来自更新的版本。请按日志提示修正后执行 `sudo systemctl start crisp-tg-bot`。

额外的环境变量可以写在 `/etc/crisp-tg-bot/env`，每行一个 `KEY=value`，优先级高于配置文件。这个文件里如果放了 Token 或密钥，请执行 `sudo chmod 600 /etc/crisp-tg-bot/env`。

同一份数据只能有一个实例在运行：服务运行时，不要再在同一个数据目录上手动执行 `npm start`。第二个实例会因为数据库被占用而拒绝启动，避免每条访客消息被转发两次。

**网络受限的服务器**
- 服务器配置了 IPv6 但不通：在配置里设置 `bot.forceIPv4: true`。
- 访问 nodejs.org、GitHub 或 npm 困难：可以指定镜像，签名校验照常进行，只是换了下载来源。`sudo` 默认会清空环境变量，所以要用 `sudo env ...` 传入：

  ```bash
  sudo env NODE_MIRROR=https://npmmirror.com/mirrors/node \
       NODE_RELEASE_KEYS_URL=https://<可访问的地址>/pubring.kbx \
       npm_config_registry=https://registry.npmmirror.com \
       deploy/debian/install.sh
  ```

**卸载**

```bash
sudo systemctl disable --now crisp-tg-bot
sudo rm -rf /opt/crisp-tg-bot /opt/crisp-tg-bot.prev /etc/systemd/system/crisp-tg-bot.service /etc/crisp-tg-bot
sudo systemctl daemon-reload
# 数据（会话库与备份）在 /var/lib/private/crisp-tg-bot，确认不再需要后再删除
```

### Debian 13：站点模式（域名 + Webhook，适合 OneinStack 环境）

**首次安装**

1. 把域名（例如 `bot.example.com`）解析到服务器，确认 Nginx 已在运行（OneinStack 装在 `/usr/local/nginx`）。
2. 安装：

   ```bash
   sudo apt-get install -y git
   git clone https://github.com/kunyt/Crisp-TG-Bot.git && cd Crisp-TG-Bot
   sudo deploy/debian/install.sh --domain bot.example.com
   ```

   默认的位置如下，都可以用参数修改：

   | 内容 | 默认位置 | 参数 |
   | --- | --- | --- |
   | 程序、配置、数据 | `/www/wwwroot/bot.example.com/`（`app/`、`config.yml`、`data/`） | `--dir` |
   | 日志 | `/data/wwwlogs/bot.example.com_bot.log`（程序）、`bot.example.com_nginx.log`（访问） | `--log-dir` |
   | Nginx 站点配置 | `/usr/local/nginx/conf/vhost/bot.example.com.conf` | `--nginx-vhost` |
   | 证书 | `/usr/local/nginx/conf/ssl/bot.example.com.crt` / `.key`（OneinStack 的位置） | `--ssl-cert` / `--ssl-key` |
   | 本机监听端口 | `127.0.0.1:3000`（只监听本机，由 Nginx 转发） | `--port` |
   | 服务名 | `crisp-tg-bot-bot.example.com` | `--name` |

   其他参数：`--nginx-bin` 指定 nginx 程序，`--no-nginx` 不写 Nginx 配置（自己配置反向代理），`--user` 指定运行服务的系统用户（默认 `crisp-tg-bot`）。完整说明：`deploy/debian/install.sh --help`。

3. 申请证书。如果证书已经在上表的位置（例如用 OneinStack 的 `vhost.sh` 申请过），跳过这一步。否则脚本会先写一个只有 HTTP 的站点配置，并打印 acme.sh 的申请命令，类似：

   ```bash
   ~/.acme.sh/acme.sh --issue -d bot.example.com -w /www/wwwroot/bot.example.com/public
   ~/.acme.sh/acme.sh --install-cert -d bot.example.com \
     --key-file /usr/local/nginx/conf/ssl/bot.example.com.key \
     --fullchain-file /usr/local/nginx/conf/ssl/bot.example.com.crt \
     --reloadcmd '/usr/local/nginx/sbin/nginx -s reload'
   sudo deploy/debian/install.sh --domain bot.example.com   # 再运行一次，改为 HTTPS 配置
   ```

4. 填写配置并启动：

   ```bash
   sudo nano /www/wwwroot/bot.example.com/config.yml   # Token、群 ID、Crisp 插件信息
   sudo systemctl start crisp-tg-bot-bot.example.com
   tail -f /data/wwwlogs/bot.example.com_bot.log
   ```

   配置文件里的 `server` 部分不用改：模式、域名和端口由服务自动传入。

5. 在 Crisp 设置推送地址。日志中会打印一行 `Crisp Web Hook URL ...`：

   ```bash
   sudo grep 'Crisp Web Hook URL' /data/wwwlogs/bot.example.com_bot.log | tail -1
   ```

   打开 [Crisp Marketplace](https://marketplace.crisp.chat/) 中你的插件，在 Web Hooks 设置里为 Production 添加这个地址，勾选事件 `message:send`、`message:received`、`session:set_state`、`session:set_email`、`session:set_phone`、`session:set_nickname`、`session:set_subject`、`session:set_data`、`session:set_segments`。再把插件 Web Hooks 的签名密钥（signing secret）填到 `config.yml` 的 `server.crispSigningSecret`，然后重启服务。填了之后，没有正确签名的请求一律拒绝。

   Telegram 的推送地址由程序自动设置为 `https://bot.example.com/telegram`，并用由 Token 派生的密钥校验，不需要手动操作。

启动成功后，日志里依次出现 `Crisp credentials verified`、`Logged in to Telegram`、`Accepting Crisp Web Hooks`、`Webhook server listening`、`Telegram webhook set to`。之后按轮询模式的方法测试一遍收发。如果 Telegram 推送失败（证书或解析有问题），程序每 10 分钟检查一次，并在日志里给出 Telegram 返回的错误。

**升级、回滚和管理**

```bash
cd Crisp-TG-Bot && git pull
sudo deploy/debian/install.sh --domain bot.example.com              # 升级
sudo deploy/debian/install.sh --domain bot.example.com --rollback   # 回滚
```

首次安装时用的参数保存在 `/etc/crisp-tg-bot/sites/<域名>.conf`，以后只需要带 `--domain`。升级的方式和轮询模式一样：构建成功才替换，旧版本保存在 `app.prev/`，重启后 15 秒内服务不稳定或 `http://127.0.0.1:端口/healthz` 不响应就自动回滚。站点配置每次都会重新生成，`nginx -t` 不通过时恢复原来的配置。

服务管理命令与轮询模式相同，把服务名换成 `crisp-tg-bot-<域名>`；日志在 `/data/wwwlogs/<域名>_bot.log`（每天轮转，保留 14 天，只有 root 和 adm 组可读，因为里面有 Crisp 推送地址），额外的环境变量写在站点目录下的 `env` 文件。同一台服务器可以用不同的域名和端口安装多份。

**从轮询模式改为站点模式**

```bash
sudo systemctl disable --now crisp-tg-bot
sudo deploy/debian/install.sh --domain bot.example.com
sudo cp /etc/crisp-tg-bot/config.yml /www/wwwroot/bot.example.com/config.yml
sudo cp /var/lib/private/crisp-tg-bot/sessions.sqlite3 /www/wwwroot/bot.example.com/data/
sudo chown crisp-tg-bot: /www/wwwroot/bot.example.com/data/sessions.sqlite3
sudo systemctl start crisp-tg-bot-bot.example.com
```

然后按上面第 5 步设置 Crisp 推送地址。改回轮询模式时，停掉站点服务、启动原来的服务即可，程序会自动取消 Telegram 的推送地址。

**卸载**

```bash
sudo systemctl disable --now crisp-tg-bot-bot.example.com
sudo rm -f /etc/systemd/system/crisp-tg-bot-bot.example.com.service /etc/logrotate.d/crisp-tg-bot-bot.example.com \
  /usr/local/nginx/conf/vhost/bot.example.com.conf /etc/crisp-tg-bot/sites/bot.example.com.conf
sudo systemctl daemon-reload && sudo /usr/local/nginx/sbin/nginx -s reload
# 程序、配置和数据在 /www/wwwroot/bot.example.com，确认不再需要后再删除
```

### 手动运行（其他系统）

需要 Node.js 26 或更高版本。

```bash
npm ci
cp config.yml.example config.yml && nano config.yml
npm run build && npm start      # 开发时可用 npm run dev
```

数据默认保存在 `./data`（会话库 `sessions.sqlite3` 和每日备份 `backups/`），可以用 `DATA_DIR` 修改。程序退出后不会自动重启，请交给 systemd、pm2 等进程管理工具，并按上面的退出码约定处理：1 需要重启，2 不要重启。

### 备份

程序每天把数据库完整备份到数据目录下的 `backups/sessions-日期.sqlite3`，保留最近 7 份；轮询模式部署时位于 `/var/lib/crisp-tg-bot/backups/`，站点模式位于 `/www/wwwroot/<域名>/data/backups/`。备份用 SQLite 的 `VACUUM INTO` 生成，运行中也是一致的。请不要直接复制正在使用的 `sessions.sqlite3`，WAL 模式下可能得到不完整的副本。

从备份恢复（轮询模式；站点模式把目录换成 `/www/wwwroot/<域名>/data`、服务名换成 `crisp-tg-bot-<域名>`，最后执行 `sudo chown crisp-tg-bot: sessions.sqlite3`）：

```bash
sudo systemctl stop crisp-tg-bot
cd /var/lib/crisp-tg-bot
sudo cp backups/sessions-2026-12-04.sqlite3 sessions.sqlite3   # 换成要恢复的日期
sudo rm -f sessions.sqlite3-wal sessions.sqlite3-shm
sudo systemctl start crisp-tg-bot                              # systemd 会自动修正文件属主
```

数据库带有结构版本号：回滚到旧版程序时如果数据库已被新版升级，程序会拒绝启动并提示，而不是写坏数据。

## 配置

所有选项见 [config.yml.example](config.yml.example)。常用环境变量（优先级高于配置文件）：

| 变量 | 说明 |
| --- | --- |
| `BOT_TOKEN` / `BOT_GROUPID` | Bot Token 与话题群 ID（`-100` 开头） |
| `BOT_ADMINS` | 允许回复的 TG 用户 ID，逗号分隔；留空为群管理员 |
| `BOT_ALLOW_ALL_MEMBERS` | `true` 时群内所有成员都能回复（旧版行为，不推荐） |
| `BOT_HEADER_FIELDS` | 话题顶部展示的访客信息，逗号分隔，见配置示例 |
| `BOT_FORCE_IPV4` | `true` 时所有连接只走 IPv4（服务器 IPv6 不通时使用） |
| `CRISP_ID` / `CRISP_KEY` / `CRISP_WEBSITE` | Crisp 插件 ID、Key 与网站 ID |
| `CRISP_OPERATOR_NAME` | 访客看到的客服名，`{name}` 替换为 TG 昵称 |
| `EASYIMAGES_API_URL` / `EASYIMAGES_API_TOKEN` | 图床，用于把客服图片发给访客 |
| `AUTOREPLY` | YAML 映射：`"关键词1\|关键词2": "回复"` |
| `OPENAI_APIKEY` / `OPENAI_BASEURL` / `OPENAI_MODEL` | AI 回复 |
| `OPENAI_DEFAULT_ENABLED` | 新会话是否默认开启 AI（默认 `false`） |
| `OPENAI_MODE` | `draft`（默认，客服确认后发送）或 `auto`（直接发送） |
| `OPENAI_BLOCKED_WORDS` | 回答含这些词时只生成草稿，逗号分隔 |
| `OPENAI_MAX_TOKENS` / `OPENAI_MAX_INPUT_CHARS` | 单次回答长度上限 / 访客消息截断长度 |
| `OPENAI_SESSION_HOURLY_LIMIT` / `OPENAI_DAILY_LIMIT` | 每会话每小时 / 全局每天的 AI 调用上限，0 为不限 |
| `OPENAI_PAYLOAD` | 系统提示词 |
| `DATA_DIR` / `SESSION_EXPIRE_DAYS` / `LOG_LEVEL` | 数据目录、会话过期天数、日志级别 |
| `SERVER_MODE` | `polling`（默认）或 `webhook`；站点模式安装时自动设置 |
| `SERVER_PUBLIC_URL` / `SERVER_LISTEN` / `SERVER_PORT` | Webhook 模式的对外 https 地址、本机监听地址（默认 `127.0.0.1`）与端口（默认 3000） |
| `SERVER_CRISP_SIGNING_SECRET` | Crisp 插件 Web Hooks 签名密钥 |
| `APP_TIMEZONE` | 时区，如 `Asia/Shanghai`；补发消息的原时间和 AI 每日上限按它计算，留空用服务器时区 |

## 隐私与权限

- 访客的邮箱、电话、位置、设备和自定义数据会显示在 TG 群里，群内所有成员（包括以后加入的）都能看到。用 `headerFields` 只保留必要的字段，并在 Telegram 群设置中把「新成员可见历史消息」关闭。
- 开启 AI 后，访客消息会发送到所配置的 AI 服务商。请在网站的隐私政策中说明这一点，必要时只对部分会话开启 AI。
- 客服发给访客的图片会上传到图床，成为可公开访问的链接；图床请使用 https。

## 准备工作

### 申请 Telegram Bot Token

1. 私聊 [@BotFather](https://t.me/BotFather)，发送 `/newbot`
2. 设置名字与以 `bot` 结尾的 username，获得形如 `123456789:AAE...` 的 token

### 创建 Telegram 话题群

1. 创建群聊并拉入 Bot
2. 在群设置中开启话题（Topics），将 Bot 设为管理员，并授予「管理话题」「置顶消息」权限
3. 把负责回复访客的客服设为群管理员（或在 `admins` 中列出），普通成员只能查看

### 申请 Crisp 插件

1. 注册 [Crisp](https://app.crisp.chat/initiate/signup)，网站 ID 可在 `https://app.crisp.chat/settings/website/<网站ID>/` 中找到
2. 前往 [Crisp Marketplace](https://marketplace.crisp.chat/)（需单独注册），New Plugin → Private
3. 申请 Production Token，添加以下读写权限：
   - `website:conversation:sessions`
   - `website:conversation:messages`
   - `website:conversation:states`（`/close` 与自动关闭话题需要）
4. 保存后获得 ID 与 Key，点击 Install Plugin on Website

## 目录

```
src/
├── index.ts       入口与优雅退出
├── app.ts         组装：校验凭据 → 打开存储 → 订阅 Crisp 事件 → 启动轮询或 Webhook
├── server.ts      Webhook 模式的 HTTP 服务（Telegram 密钥、Crisp 签名校验）
├── config.ts      YAML + 环境变量配置与校验
├── crisp.ts       官方 SDK 的薄封装（REST + RTM / Web Hooks）
├── bridge.ts      核心转发逻辑（Crisp ⇄ Telegram）
├── telegram.ts    grammY 处理器：客服回复、/ai /info /close、AI 开关与草稿按钮
├── access.ts      客服权限（群管理员 / admins 白名单）
├── store.ts       node:sqlite 会话存储与访客消息投递记录
├── backlog.ts     TG 发送队列积压监控
├── markdown.ts    TG 消息格式 → Crisp Markdown
├── mutex.ts       按会话串行的 FIFO 锁
├── ai.ts / autoreply.ts / images.ts / formatting.ts / logger.ts
test/              Vitest 用例
deploy/debian/     Debian 13 安装脚本：systemd 服务，站点模式另生成 Nginx 配置
```

## 开发

```bash
npm ci
npm run typecheck
npm test
```

CI 在 Node.js 26 上检查运行时依赖漏洞（`npm run audit`）、运行类型检查、测试与构建，并在 `debian:trixie` 容器中实际运行安装脚本（含升级与回滚目录检查；站点模式生成的 Nginx 配置用 `nginx -t` 校验）。CI 中的 Actions 固定到具体提交，由 Dependabot 每周提交更新。

## 许可

MIT
