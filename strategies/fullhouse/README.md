# Fullhouse Deep CFR

本目录移植了 Advit Arora 的 [Fullhouse Bot](https://github.com/advitrocks9/fullhouse-bot/tree/e504793d480b1b975f25258d25939b45c6dbd5a4)，遵循随附的 MIT 许可。牌桌仍由闲 Poker 发牌、验证动作和结算筹码。

- `index.mjs` 采样策略动作，并按小盲步长转换为合法的加注至金额。
- `features.mjs` 从机器人自己的底牌、公共牌和公开行动编码 51 个特征，筹码按大盲归一化。
- `model.mjs` 用 Node.js 推理。运行时无需安装 Python、NumPy 或模型服务。
- `weights.bin` 将原始 `data/deep_cfr_model.npz` 和 `data/preflop_equity.npz` 依照 `model.mjs` 中张量顺序拼接为小端 Float32，保留原始权重。SHA-256 为 `fca16e755be8be3b5e1fa237ad2438fd4df0917c2f605a0e47932e5f56a8e9b9`。
- `short-stack.json` 保留原项目最多 12 大盲时的翻前推入和跟注范围。
