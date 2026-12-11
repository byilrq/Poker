# Fullhouse Deep CFR

本目录移植了 Advit Arora 的 [Fullhouse Bot](https://github.com/advitrocks9/fullhouse-bot/tree/e504793d480b1b975f25258d25939b45c6dbd5a4)，遵循随附的 MIT 许可。牌桌仍由闲 Poker 发牌、验证动作和结算筹码。

- `index.mjs` 采样策略动作，并按小盲步长转换为合法的加注至金额（该映射导出为 `tokenToMove()`，训练侧 `train/` 复用同一个函数）。
- `features.mjs` 从机器人自己的底牌、公共牌和公开行动编码特征，筹码按大盲归一化。0-50 是原项目那 51 维；**51-58 是我们加的对手特征段**（`INPUT_DIM=59`，定义见 `train/README.md` 的 C-M3 节）。
- `model.mjs` 用 Node.js 推理。运行时无需安装 Python、NumPy 或模型服务。**输入维由 `weights.bin` 文件大小反解**，所以 51 维旧权重在 59 维特征下照样能跑（忽略尾部新特征，行为与扩维前逐字节相同）。
- `weights.bin` 将原始 `data/deep_cfr_model.npz` 和 `data/preflop_equity.npz` 依照 `model.mjs` 中张量顺序拼接为小端 Float32，保留原始权重。SHA-256 为 `fca16e755be8be3b5e1fa237ad2438fd4df0917c2f605a0e47932e5f56a8e9b9`。
- `MODEL-META.json` 记录这份权重的输入维、是否已把对手特征训进模型、以及重训导出的尺寸公式（`(133221+768+256·inputDim)·4`）。与 `weights.bin` 同批备份、同批回滚。
- `short-stack.json` 保留原项目最多 12 大盲时的翻前推入和跟注范围。
- `preflop.json` 是本项目自训的翻前 CFR+ 查表（`preflop-cfr.mjs` 导出，A 计划）；`POKER_PF_TABLE=off` 可禁用回退网络。
