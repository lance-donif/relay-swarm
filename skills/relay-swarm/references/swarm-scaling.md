# Swarm Scaling 协调者操作参考

本文件面向 Codex 与多宿主 `relay-swarm` 协调者，只提炼应如何组织 relay 搜索的原则。它不是新能力声明，也不是上游实验结果的背书。

## 来源与定位

- Paradigm 文章与 Appendix A：[Swarm Scaling Laws](https://www.paradigm.xyz/writing/swarm-scaling-laws)（仓库阅读笔记：`docs/references/swarm-scaling-laws.md`）
- `nanoclimb` 上游仓库：[paradigmxyz/nanoclimb](https://github.com/paradigmxyz/nanoclimb)（仓库固定 commit 源码笔记：`docs/references/nanoclimb.md`）

这两个上游对象是**设计灵感与参考实现**，不是 `relay-swarm` 已验证等价的证明。`relay-swarm` 没有复现 nanoclimb 的全部能力，也没有在本仓库任务上复现 Paradigm 的实验数字。

## 先认清当前实现，避免误报

截至本次文档整理，按当前源码：

- **`targetAggressiveness` 与目标生成器是项目自己的确定性策略。** `src/target-generator.ts` 根据 `workerId`、`legIndex`、`totalWorkers` 选择 profile 乘数，并按 leg 衰减，再按到 `theoreticalOptimum` 的差距或基线比例生成目标。它不是 nanoclimb 的 LLM 无状态 stretch target 生成器，也不是文章中经过对照验证的系数。
- **`backtrackProb` / `topK` 是项目自己的混合探索策略。** 默认逻辑以一定概率从非最佳 Top-K（或历史）快照采样下一腿，以增加多样性；这不是 nanoclimb 的纯 greedy “始终继承全局最佳”，也不能仅凭引用文章就声称它已证明优于纯 greedy 或 isolated。应视为需要消融测试的实验性机制。
- **`HeuristicStallJudge` 是本地离线启发式。** 它按观测窗口、最佳分数、`minImprovementEpsilon` 和基于 diff 行数判定的结构/非结构比例给出 `stall_micro_tuning` / `stall_plateau`。MCP 的 `relay_commit_leg` 正常提交路径默认使用它。它不理解架构语义，不等价于 nanoclimb 的 Two-Gate 实时质性裁判；`ModelStallJudge` / `createCliJudgeBackend` 虽在源代码中存在，但没有变成 Codex 默认路径，且默认 CLI 命令是 `agy`。
- **当前 MCP 主路径没有 nanoclimb 的 host-isolated evaluator IPC 与 mid-leg promotion。** 不要向用户声称 `relay-swarm` 已支持“腿运行中途发现突破就自动全球共享”、自动 `nanocode --resume`、按上下文 5% / 墙钟 12 分钟实时裁判，或完整隔离的 HOME/OAuth 凭证。
- **`relay_commit_leg` 的 `costUsd` 由调用方提供，缺省为 0。** 它不能替代宿主对 token/美元花费的独立计量；不要把自报成本当成账单级实测；墙钟时间与实际成本也应分开报告。

## 协调者可执行原则

1. **先固定可验证目标，再扩大并行度。**
   先确认一个确定性、可重复且尽量低成本的评估命令，明确 `min`/`max`、当前基线和指标单位。先用较小 `K`（例如单腿/很小宽度）跑通初始化、评估、提交与清理，再针对困难目标扩宽。容易目标下重复打磨成本可能随 `K` 上升；不要把“并发越大越好”当作原则。当前默认 `concurrency` 是运行时默认值，不是普遍最优宽度。

2. **每一腿只交接干净工件与数值目标。**
   新 leg 应从干净的只读快照/已验证最佳工件生成隔离工作区，只提供应保留的 artifact 文件、当前已验证分数、评估命令与数值目标。不要把上一腿的聊天 prose、自述推理、调参脚本、sweep 日志、TSV 历史、失败分支或旧假设复制给下一腿。只交接 `artifactPaths`（nanoclimb 中为 `keep`）指定的工件与必要指标；worker 结束后清理其 scratch。

3. **用数值目标激励结构变化，不夹带算法说教。**
   目标应是方向正确、不超过理论边界的单个数值，如“低于当前最佳的具体分数”。避免在目标里写“请尝试某算法/某数据结构”之类的锚定语。当前 `targetAggressiveness` 生成目标只是本地策略；不要把它写成上游验证过的配方。

4. **把停滞判定当作复核信号，而不是真理。**
   如果连续多腿没有结构性进展、diff 以局部常量/参数调整为主，优先按停滞处理：提交当前已验证最佳工件、清空 scratch、开新腿或中止并汇报。不要因为 worker 自称“快突破了”就无限续期。反过来，当前 `HeuristicStallJudge` 可能把大范围无意义的 diff 当成结构改进，也可能误杀正在验证的新架构；应在总结中说明判据局限，不能把它包装成语义级裁判。

5. **警惕目标锁死与欺骗性地形。**
   贪心地只继承当前最高分，可能反复淘汰“尚未打磨但长期天花板更高”的架构。如果任务存在明显局部最优、连续多代停滞，或用户要求探索不同架构，应优先做受控对照：小宽度 `K` 对照、保留少量非最佳候选或独立谱系，并记录每类策略的验证分数、成本与腿数。`backtrackProb`、`topK` 和 `isolated` 是本地可选实验手段，不是文章保证有效的结论；没有对照数据时不要宣布哪一种胜出。

6. **严格区分 relay 与自由群聊。**
   默认保持 `allow_peer_chat: false`。协调通道应只有经过验证的工件和数值状态；不要让 worker 互相广播中间推理、局部调参经验或对理论下界的断言。原文观察到“无直接通信、只传最佳解”的形态最好，但样本小且统计不显著，所以应把它当作谨慎默认和可检验假设，而不是普遍定律。若用户明确开启群聊，应在结论中标注这是探索性变体。

7. **按任务适配，不为不适合的任务硬跑 relay。**
   更适合：指标可廉价计算、可以逐步爬山但有局部最优、可从当前最佳代码继续改进的任务。应避免或显式告知局限：每次重置都很昂贵、需要长时间才能产生第一个有效解（例如很长的证明）、评估信号不可信或高度噪声的任务。

8. **报告事实，不报告愿望。**
   最终摘要至少区分：基线分数、最佳已验证分数、实际运行腿数、被拒绝/停滞次数、验证命令与结果、已知成本/时间口径，以及是否使用了回溯、并行或群聊。没有实测的收益不要用 `8x–10x`、超线性、最优宽度等上游数字暗示本项目已经达到。

## 快速检查清单

- [ ] 评估命令可重复，且失败/超时不会晋级工件
- [ ] 本腿从干净工件开始，没有继承旧聊天、sweep 脚本或失败分支
- [ ] 目标是数值化的，没有泄露算法提示
- [ ] `allow_peer_chat` 默认关闭；开启时有明确理由
- [ ] 没有把 `targetAggressiveness`、`backtrackProb`、`HeuristicStallJudge` 说成上游已验证复现
- [ ] 没有把当前 MCP 路径说成具备 nanoclimb 的实时 Two-Gate 裁判、host-isolated IPC 或 mid-leg promotion
- [ ] 总结同时报告分数、成本/时间口径和失败或停滞情况
