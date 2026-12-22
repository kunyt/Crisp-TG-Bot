# Crisp TG Bot

让 [Crisp](https://crisp.chat) 客服系统通过 Telegram 话题群快速回复访客：每个 Crisp 会话对应群里的一个话题，客服在话题里直接回复即可。

## 功能

- 每个 Crisp 会话自动创建一个 TG 话题，置顶访客信息（邮箱、电话、位置、设备、自定义数据，兼容 V2Board 套餐/流量字段）
- 访客的文字、图片、文件、音频转发到话题（包括附在文字消息里的截图）；客服在话题内回复文字/图片发回访客，加粗、斜体、删除线、代码和链接会转成 Crisp 的 Markdown 格式（下划线等无法对应的格式按纯文本发送）
- 客服编辑已发出的消息时会提示「修改不会同步给访客」；`/info` 重新置顶访客信息时会取消旧的置顶
- 发送成功打 👌 反应，失败在话题内明确提示，不会静默丢消息
- 访客消息不丢：转发到 TG 成功后才在 Crisp 标记已读；RTM 断线或程序重启期间的访客消息，重连后自动从 Crisp 补发（带「补发」标记，按指纹去重），转发失败的每 5 分钟重试
- 群内限流时（Telegram 限制单群约 20 条/分钟），同一会话积压的文字合并为一条发送，积压过多会在日志中告警
- 可选同步在 Crisp 后台的客服回复到话题（静默消息，不响铃），多人协作不丢上下文
- 关键词自动回复（带冷却），以及兼容 OpenAI 协议的 AI 回复（可配模型、接口地址、上下文轮数）
- AI 默认「草稿模式」：回答先发到话题，客服点按钮确认后才发给访客；可配屏蔽词、单次长度、每会话每小时与每日调用上限
- 人工客服回复后自动暂停该会话 AI，避免人机抢答
- 话题内命令：`/ai` 开关 AI、`/info` 刷新访客信息、`/close` 结束会话并关闭话题、`/delete` 结束会话并删除话题（需点按钮确认；Crisp 中的聊天记录保留）
- Crisp 中标记已解决时自动关闭话题（提示为静默消息，不响铃），访客再来消息自动重开
- 在 Telegram 里删掉的话题不会被 Crisp 的回复、标记已解决或资料更新重新拉起；只有访客再发消息时才新建话题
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

机器人主动连接 Telegram（长轮询）和 Crisp（WebSocket），不需要域名、Nginx 和证书，也不开放任何端口。

### 环境要求

| 项目 | 要求 |
| --- | --- |
| 系统 | 使用 systemd 的 Linux（Debian、Ubuntu、Rocky 等），systemd 247 或更高 |
| Node.js | 26 或更高，带 npm（需要内置的 `node:sqlite`；Debian 13 仓库里的 Node 20 不够用，请从 nodejs.org 或 NodeSource 安装） |
| Git | 用于下载和更新代码 |
| 网络 | 能访问 `api.telegram.org`、`api.crisp.chat`，以及所用的 AI 接口和图床 |

下面以安装到 `/opt/crisp-tg-bot` 为例。换成其他目录时，命令和服务文件中的路径要一起改。

### 安装步骤

以下命令都用 root 执行。

**1. 创建运行用户**

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin crisp-tg-bot
```

**2. 下载代码并构建**

```bash
git clone https://github.com/kunyt/Crisp-TG-Bot.git /opt/crisp-tg-bot
cd /opt/crisp-tg-bot
npm ci --ignore-scripts
npm run build
```

`--ignore-scripts` 禁止依赖包在安装时执行脚本（以 root 安装时更安全，本项目也不需要）。npm 下载慢时，可以先执行 `npm config set registry https://registry.npmmirror.com`。

**3. 填写配置**

```bash
cp config.yml.example config.yml
chmod 600 config.yml
nano config.yml        # 填写 Token、群 ID、Crisp 插件信息
```

配置文件只需要 root 能读：服务启动时由 systemd 交给机器人。

**4. 创建数据目录**

```bash
install -d -m 700 -o crisp-tg-bot -g crisp-tg-bot /opt/crisp-tg-bot/data
```

**5. 注册并启动服务**

```bash
cp deploy/crisp-tg-bot.service /etc/systemd/system/
command -v node        # 和服务文件中 ExecStart 的 node 路径不一致时，修改服务文件
systemctl daemon-reload
systemctl enable --now crisp-tg-bot
```

**6. 查看日志**

```bash
journalctl -u crisp-tg-bot -f
```

启动成功后，日志里依次出现 `Crisp credentials verified`、`Logged in to Telegram`、`Crisp RTM connected`、`Telegram polling started`。

**7. 测试**

在网站上用访客身份发一条消息，确认群里自动建了话题；在话题里回复一条，确认访客能收到。

### 升级

```bash
cd /opt/crisp-tg-bot
git pull
npm ci --ignore-scripts
npm run build
systemctl restart crisp-tg-bot
journalctl -u crisp-tg-bot -f
```

升级前请看一眼 [docs/AUDIT.md](docs/AUDIT.md) 末尾的「升级注意事项」。从审计修复之前的版本（`6b8a939` 之前）升级时要注意两点：默认只有群管理员能回复访客；AI 默认先生成草稿，客服确认后才发送。之前用一键安装脚本部署的，迁移方法也在那里。

**回滚到上一个版本**

```bash
cd /opt/crisp-tg-bot
git log --oneline -5           # 找到要回到的版本
git checkout <版本号>
npm ci --ignore-scripts && npm run build
systemctl restart crisp-tg-bot
```

回到最新版本时执行 `git checkout main && git pull`，然后重新构建。

**升级 npm（可选）**

npm 11 和 12 都可以使用，CI 使用 12.2.3。安装时出现的 `npm notice New major version of npm available` 只是提示，不是报错。需要升级时用 root 执行：

```bash
npm install -g npm@12.2.3
npm -v
```

npm 12 默认不执行依赖包的安装脚本，本项目不受影响。

### 服务管理

| 操作 | 命令 |
| --- | --- |
| 查看状态 | `systemctl status crisp-tg-bot` |
| 查看日志 | `journalctl -u crisp-tg-bot -f`（最近一小时：`journalctl -u crisp-tg-bot --since -1h`） |
| 修改配置后生效 | `systemctl restart crisp-tg-bot` |
| 停止 / 禁止开机启动 | `systemctl stop crisp-tg-bot` / `systemctl disable crisp-tg-bot` |

退出码说明：
- **退出码 1**：运行中出现致命错误，systemd 会自动重启。例如 Telegram 轮询停止（Token 被吊销、同一个 Bot 在别处也在运行），或者与 Crisp 实时通道断开超过 5 分钟。
- **退出码 2**：配置错误，不会自动重启。例如缺少必填项、Crisp 插件密钥失效、数据库来自更新的版本。请按日志提示修正后执行 `systemctl start crisp-tg-bot`。

同一份数据只能有一个实例在运行：服务运行时，不要再在同一个目录手动执行 `npm start`。第二个实例会因为数据库被占用而拒绝启动，避免每条访客消息被转发两次。

服务器配置了 IPv6 但不通时，在配置中设置 `bot.forceIPv4: true`。

**卸载**

```bash
systemctl disable --now crisp-tg-bot
rm -f /etc/systemd/system/crisp-tg-bot.service
systemctl daemon-reload
# 程序、配置和数据在 /opt/crisp-tg-bot，确认不再需要后再删除
```

### 手动运行（开发或临时测试）

```bash
npm ci
cp config.yml.example config.yml && nano config.yml
npm run build && npm start      # 开发时可用 npm run dev
```

数据默认保存在 `./data`，可以用 `DATA_DIR` 修改。程序退出后不会自动重启，长期运行请使用上面的 systemd 服务。

### 备份

程序每天把数据库完整备份到数据目录下的 `backups/sessions-日期.sqlite3`（即 `/opt/crisp-tg-bot/data/backups/`），保留最近 7 份。备份用 SQLite 的 `VACUUM INTO` 生成，运行中也是一致的。请不要直接复制正在使用的 `sessions.sqlite3`，WAL 模式下可能得到不完整的副本。

从备份恢复：

```bash
systemctl stop crisp-tg-bot
cd /opt/crisp-tg-bot/data
cp backups/sessions-2026-12-04.sqlite3 sessions.sqlite3   # 换成要恢复的日期
rm -f sessions.sqlite3-wal sessions.sqlite3-shm
chown crisp-tg-bot:crisp-tg-bot sessions.sqlite3
systemctl start crisp-tg-bot
```

数据库带有结构版本号：回滚到旧版程序时，如果数据库已被新版升级，程序会拒绝启动并提示，而不是写坏数据。

## 配置

所有选项见 [config.yml.example](config.yml.example)。一般直接修改 `config.yml` 即可，也可以用环境变量覆盖（优先级高于配置文件）。用 systemd 运行时，执行 `systemctl edit crisp-tg-bot`，在打开的文件中写入：

```ini
[Service]
Environment=LOG_LEVEL=debug
```

保存后执行 `systemctl restart crisp-tg-bot`。不要把 Token 等密钥写在这里：服务文件所有用户都能读，密钥请放在 `config.yml`。示例服务文件已经通过 `DATA_DIR` 指定了数据目录。

常用环境变量：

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
| `APP_TIMEZONE` | 时区，如 `Asia/Shanghai`；补发消息的原时间和 AI 每日上限按它计算，留空用服务器时区 |

## 隐私与权限

- 访客的邮箱、电话、位置、设备和自定义数据会显示在 TG 群里，群内所有成员都能看到。开启话题（Topics）的群无法关闭「新成员可见历史消息」，以后加入的成员也能翻到全部记录。所以请只把可信的客服拉进群，并用 `headerFields` 只保留必要的字段。
- 开启 AI 后，访客消息会发送到所配置的 AI 服务商。请在网站的隐私政策中说明这一点，必要时只对部分会话开启 AI。
- 客服发给访客的图片会上传到图床，成为可公开访问的链接；图床请使用 https。

## 常见问题

**日志出现 `409: Conflict: terminated by other getUpdates request`，服务反复重启**

同一个 Bot Token 正在被另一个程序使用。Telegram 同一时间只允许一个程序读取 Bot 的消息，另一个程序一读，这边就被挤掉，程序退出后由 systemd 重启，两边会反复互相挤掉。常见的是旧版机器人还在运行：可能在别的服务器上，也可能是 Docker、pm2、screen 里没关掉的测试进程。

- 在本机查找：`ps aux | grep -E "node|python|bot" | grep -v grep`，以及 `systemctl list-units --all | grep -i -E "crisp|bot"`。
- 找到后停掉，并禁止开机启动，例如 `systemctl disable --now <服务名>`。否则那台机器重启后问题会再次出现。
- 找不到时，私聊 @BotFather 发送 `/revoke` 换一个 Token，旧 Token 立即失效；然后把新 Token 填进 `config.yml`，重启服务。

**客服操作提示 `your authentication token lacks a required scope permission (HTTP 403)`**

Crisp 插件 Token 缺少对应的权限，例如 `/close` 提示「结束会话失败」或 `/delete` 提示「删除失败」，就是缺少 `website:conversation:states` 的写权限。

- 在 Crisp Marketplace 打开插件 → Tokens，为当前使用的 Token 补上「准备工作」中列出的权限，读和写都要勾选。Production Token 改权限后需要等 Crisp 重新审核。
- 改完仍然报 403 时，在插件页面重新点一次 Install Plugin on Website，让网站确认新的权限。
- 检查其他功能有没有受影响：`journalctl -u crisp-tg-bot --since today | grep -i -E "403|scope"`。

**启动后日志停在 `Crisp credentials verified` 之前，或程序以退出码 2 退出**

这是配置问题，例如 Token、群 ID 或 Crisp 插件信息填错了。按日志里的提示修改 `config.yml`，然后执行 `systemctl start crisp-tg-bot`。

## 准备工作

### 申请 Telegram Bot Token

1. 私聊 [@BotFather](https://t.me/BotFather)，发送 `/newbot`
2. 设置名字与以 `bot` 结尾的 username，获得形如 `123456789:AAE...` 的 token

### 创建 Telegram 话题群

1. 创建群聊并拉入 Bot
2. 在群设置中开启话题（Topics），将 Bot 设为管理员，并授予「管理话题」「置顶消息」「删除消息」权限（`/delete` 删除话题需要「删除消息」；没有这个权限时，`/delete` 只会关闭话题）
3. 把负责回复访客的客服设为群管理员（或在 `admins` 中列出），普通成员只能查看

### 申请 Crisp 插件

1. 注册 [Crisp](https://app.crisp.chat/initiate/signup)，网站 ID 可在 `https://app.crisp.chat/settings/website/<网站ID>/` 中找到
2. 前往 [Crisp Marketplace](https://marketplace.crisp.chat/)（需单独注册），New Plugin → Private
3. 申请 Production Token，添加以下读写权限：
   - `website:conversation:sessions`
   - `website:conversation:messages`
   - `website:conversation:states`（`/close`、`/delete` 需要）
4. 保存后获得 ID 与 Key，点击 Install Plugin on Website

## 目录

```
src/
├── index.ts       入口与优雅退出
├── app.ts         组装：校验凭据 → 打开存储 → 订阅 RTM → 启动轮询
├── config.ts      YAML + 环境变量配置与校验
├── crisp.ts       官方 SDK 的薄封装（REST + RTM）
├── bridge.ts      核心转发逻辑（Crisp ⇄ Telegram）
├── telegram.ts    grammY 处理器：客服回复、/ai /info /close /delete、AI 开关与草稿按钮
├── access.ts      客服权限（群管理员 / admins 白名单）
├── store.ts       node:sqlite 会话存储与访客消息投递记录
├── backlog.ts     TG 发送队列积压监控
├── markdown.ts    TG 消息格式 → Crisp Markdown
├── mutex.ts       按会话串行的 FIFO 锁
├── ai.ts / autoreply.ts / images.ts / formatting.ts / logger.ts
test/              Vitest 用例
deploy/            systemd 服务示例
```

## 开发

```bash
npm ci
npm run typecheck
npm test
```

CI 在 Node.js 26 上检查运行时依赖漏洞（`npm run audit`）、运行类型检查、测试与构建。CI 中的 Actions 固定到具体提交，由 Dependabot 每周提交更新。

## 许可

MIT
