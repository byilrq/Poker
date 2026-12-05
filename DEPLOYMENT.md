# PokerClaw 部署与管理

## Hysteria2 接入

PokerClaw 的网站入口是 `http://127.0.0.1:8080`。现有 Hysteria2 使用 TCP 443 和已配置的 TLS 证书，通过 `masquerade.proxy.url` 转发到该入口，并保留请求 Host。

1. 解压安装包，进入包含 `poker.sh` 的目录。
2. 运行 `sudo bash poker.sh`。选择「安装部署或更新」和「Hysteria2 本地接入」，输入域名。
3. 确认脚本显示 HTTP 8080 和公网 HTTPS 各项检查结果。

如果 8080 空闲，Node.js 直接监听 8080。对于已有的一域名一虚拟主机的回环 Nginx 8080，安装器会备份并仅修改同名虚拟主机，使其通过 HTTP 将扑克路由转给 Node.js 的回环端口 8788。保留这个虚拟主机的其他明确路由。若这个站点的默认路由会反代回自身的 8080，安装器只在该站点修复循环转发。发现第三方占用了专用端口或配置无法确认时，脚本会停止并报告原因。

证书有效时直接复用。域名没有证书时，脚本会尝试通过空闲的 TCP 80 申请或复用已验证的 `/var/www/acme`。拆除或改变其他 TCP 80 站点不会作为申请的前提。如果证书申请成功后 Hysteria2 尚未引用证书，请使用原有 h.sh 管理菜单。扑克安装器仅检查 Hysteria2 转发，Hysteria2 的 TCP 443、UDP、证书引用和服务的启停均由 h.sh 管理。

## 运行命令

- 安装或更新：`sudo bash poker.sh install wow.xyrq.de`。
- 重启：`sudo bash poker.sh restart`。
- 查看状态：`sudo bash poker.sh status`。
- 修复本地接入：`sudo bash poker.sh repair`，使用已保存的域名重新部署并验证。
- 卸载：通过菜单三确认，或执行 `sudo bash poker.sh uninstall --yes`。数据库保留。如果使用了专用 Nginx 接入，卸载会恢复该域名原来的配置。
- 独立网站：安装菜单选「独立网站模式」，沿用单独监听端口的部署方式。

## 线上验证

```bash
ss -lntp 'sport = :8080'
curl --noproxy '*' -f -H 'Host: wow.xyrq.de' http://127.0.0.1:8080/healthz
curl -f https://wow.xyrq.de/api/public
curl -f https://wow.xyrq.de/poker/api/table
```

公网验证使用正常证书校验。浏览器通过同源 HTTP 请求轮询牌局，代码未切换到 WebSocket。私人桌按要求免 PIN。当前公开配置下，知道 `/poker` 路径的人都可以操作闲的牌局和使用设置管理功能。
