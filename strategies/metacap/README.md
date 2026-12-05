# Metacap（紧凶）

本目录使用 [v16_squeeze_C_metacap 决赛版](https://github.com/lucashsu007-create/fullhouse-hackathon-write-up-repo/tree/8b98ee3efce3b224177609352258dc86db901cce/hero_bots/bot_v16_squeeze_C_metacap)。`upstream.py` 是作者发布的原始策略，随附 MIT 许可。

- `index.mjs` 只传递自己的底牌、公共牌、筹码及公开动作。加注金额映射到闲 Poker 的小盲挡位，牌桌引擎负责验证。
- `worker.mjs` 和 `bridge.py` 复用常驻 Python 进程。为满足单手出牌预算，桥接层限制每次胜率采样时间，超时或运行环境缺失时由本地紧凶策略继续出牌。
- 全局对手记忆开关同时控制 Metacap 的原生对手观察。画像按桌、观察者和对手 ID 存储在 SQLite。每手结算后由服务器写入整手公开行动的统计，决策进程读取已结算画像和本手行动。首次启动会导入旧 `metacap-memory.json`。
- 安装器会创建 `.venv` 并根据 `requirements.txt` 安装依赖。也可以将 `METACAP_PYTHON` 指向已安装依赖的 Python 可执行文件。
