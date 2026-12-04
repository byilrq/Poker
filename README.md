# 闲 Poker 部署包

上传整个目录到新 VPS。后端入口是 `server.mjs`，`strategies/` 包含机器人牌风、加权范围和快速牌力计算，`public/` 包含网页、回放和头像。程序使用 Node.js 内置的 SQLite，直接运行无需安装 npm 依赖。

机器人设置保留均衡、紧凶、松凶三种牌风，也可为单只机器人选择 [Deep CFR（均衡）](strategies/fullhouse/README.md) 或 [Metacap（紧凶）](strategies/metacap/README.md)。原先设为自适应的机器人从下一手起用均衡。Deep CFR 在六人桌运行并使用本地权重，其他桌型使用所选本地策略的均衡牌风。

大厅和私人桌的本地规则统一使用加权范围＋混合策略，两桌共用机器人牌风及对手记忆开关。对手记忆默认开启，从各桌的下一手起生效。本地规则策略只使用该桌的历史样本。

## 配置

在部署目录执行 `cp .env.example .env`，给 `.env` 设置一个新的 `PRIVATE_PIN`。通过 HTTPS 访问时设置 `COOKIE_SECURE=1`。云模型为可选项，可以部署后在私人桌设置里配置；全新部署默认使用本地策略。

## Docker Compose

安装 Docker 与 Compose 后，在部署目录启动：

```sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

服务监听 VPS 的 `127.0.0.1:8787`，数据保存在 Compose 的 `poker-data` 持久卷。公开访问时，在 Nginx 或其他反代中转发到这个端口。若使用 `/poker/` 路径，可把 `deploy/poker.nginx` 放进站点的 `server` 块，并将其中的端口改成 8787，同时在 `.env` 设置 `COOKIE_PATH=/poker/`。

## Linux systemd

在使用 systemd 的 VPS 上准备 `/usr/bin/node`（Node.js 22.13 或更高版本，带 `node:sqlite`）、`curl` 和 Python 3 的 venv 支持。Debian 和 Ubuntu 可安装 `python3-venv`。安装脚本会为 Metacap 创建独立虚拟环境并安装 `eval7`。在已填写 `.env` 的部署目录执行：

```sh
sudo sh deploy/install.sh
```

脚本把程序安装到 `/opt/xian-poker`，启动 `xian-poker` 服务，使用回环端口 8788。数据库和凭据密钥存放在 `/var/lib/xian-poker`。在 Nginx 站点的 `server` 块加入 `deploy/poker.nginx`，为新域名配置 HTTPS 后访问 `/poker/`。服务日志可用 `sudo journalctl -u xian-poker -n 50 --no-pager` 查看。

可选的 systemd 数据库备份脚本位于 `deploy/backup.sh`，需要 `sqlite3` 命令。安装同目录的备份服务和定时器后，启用 `xian-poker-backup.timer` 即可每日生成数据库快照。

## 全新安装与数据迁移

空数据目录会自动创建 SQLite 库，大厅和私人桌数据从初始状态开始。需要延续旧 VPS 的玩家、资金曲线、牌谱和设置时，先停旧服务再备份数据目录，恢复时保留新服务用户对数据目录的读写权限。若恢复已加密保存的 Cloudflare 凭据，把隐藏文件 `.cloudflare-key` 与 SQLite 数据一起迁移。部署包中的 `.env.example` 用于填写新机器配置，现网 `.env` 及凭据单独保存。

大厅机器人的资金曲线保留总资金的全部结算记录。余额变化按每次实际买入划分批次，默认显示当前批次，也可以切换查看此前的批次。首次升级时从已保留的大厅牌谱恢复可用的买入及结算数据。

纯机器人大厅中，任一机器人本次买入的余额变化达到 +10,000 后，下一手全桌按正常买入规则重新买入，余额充足时每席 2,000。历史买入批次、总资金和累计战绩继续保留。

纯机器人大厅的行动间隔为 1 秒，每手结算停留 3 秒后自动开下一手。有真人参与时，机器人行动间隔使用大厅设置，弃牌结算停留 2 秒，摊牌结算停留 6 秒。已上桌的真人也可以提前点击「下一手」。新真人确认上桌时，优先替换可预约机器人中总资金最低的一席。私人桌在真人手牌旁提供摊牌胜率估算。
