# 参考资料索引

本目录存放 `relay-swarm` 的外部知识阅读笔记与工程参考。它们是设计与讨论的输入，不是性能保证，也不代表本仓库已经复现上游实现或实验结果。

| 文档 | 内容 | 来源与核对方式 |
| --- | --- | --- |
| [`swarm-scaling-laws.md`](./swarm-scaling-laws.md) | Paradigm《Swarm Scaling Laws》的核心结论、缩放公式、适用边界与反模式 | 原文全文与 Appendix A 阅读笔记；2026-12-19 核对，未复现实验 |
| [`nanoclimb.md`](./nanoclimb.md) | nanoclimb 的架构、Two-Gate Referee、数值目标、预算、隔离、平台限制与可复用思想 | 固定 commit `bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43`（v0.4.0）源码阅读；未运行其测试或 benchmark |
| [`swarm-scaling.md`（skill reference）](../../skills/relay-swarm/references/swarm-scaling.md) | 给协调者读的简短操作原则与“不要过度声称”清单 | 基于以上两份资料整理，并标出 `relay-swarm` 本地策略与上游能力的差距 |

## 使用约定

- 引用上游数字时保留实验条件、样本限制与不确定性陈述，不把单 benchmark 结果写成普适定律。
- 区分三类陈述：**上游原文/源码事实**、**对 relay-swarm 的建议**、**relay-swarm 当前已实现的策略**。
- `targetAggressiveness`、`backtrackProb`、`target-generator` 和 `HeuristicStallJudge` 属于本仓库自己的策略与实现；在它们被独立对照验证前，应称为本地混合/实验策略，而不是 nanoclimb 或文章结论的等价复现。
- 本目录不替代代码、测试和正式验证记录；功能行为以源码与测试结果为准。
