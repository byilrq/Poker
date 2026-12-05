# 闲 Poker

适用于 Ubuntu 和 Debian 的手机及桌面德州扑克网站。

- 大厅使用域名根路径 `/`。
- 私人桌正式地址为 `/poker`，固定真人席位为「闲 #0001」。旧地址 `/Poker` 会自动跳转。
- 大厅和私人桌以 HTTPS 同源请求同步牌局。私人桌辅助模式的桌内提示可以直接执行。
- SQLite 数据位于 `/var/lib/xian-poker`。程序更新、重启和卸载保留数据库。

`/poker` 没有登录或 PIN。任何能够访问该网址的人都能操作闲的牌局和私人桌设置，包括确认重置。大厅页面没有私人桌入口。

解压后运行 `sudo bash poker.sh`，选择安装并输入域名。更多信息见 [部署说明](DEPLOYMENT.md)、[变更清单](CHANGELOG.md)和[测试结果](TEST-RESULTS.md)。
