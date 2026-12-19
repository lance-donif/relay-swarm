# nanoclimb 源码阅读与工程参考

## 快照与证据边界

- **仓库**：[paradigmxyz/nanoclimb](https://github.com/paradigmxyz/nanoclimb)
- **已核对 commit**：`bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43`（2026-12-17，提交标题：`Default to --no-codesign and resume premature worker turn exits via Two-Gate Referee`）
- **已核对版本**：`Cargo.toml` 中的 package version **`0.4.0`**
- **核对日期**：2026-12-19
- **核对方式**：只读获取该 commit 的 README、`Cargo.toml`、`src/*.rs`、测试/CI 配置和示例目录。**未在本地编译或运行 nanoclimb 的测试，未复现其 benchmark，也未审计其全部测试断言。**
- 以下“已验证”只表示已读到对应源码或仓库文档，不代表已在 relay-swarm 主机上跑通。仓库行为以固定 commit 为准；上游后续可能变化。

## 1. 它是什么，不是什么

nanoclimb 是一个用 Rust 编写的**独立命令行优化 runner**，用来自动驱动 [`nanocode`](https://github.com/nanocodexyz/nanocode) 执行单代理或并行 swarm 优化。它自己负责初始化计划、清理工作区、调用 worker、主机侧隔离评测、数值目标、停滞裁判、预算和状态日志；实际的代码修改由 `nanocode exec` 完成。

按固定 commit 的源码与 README：

- **语言与构建**：Rust **2024 edition**，`rust-version = "1.97"`，`#![forbid(unsafe_code)]`，开启较严格的 Clippy lint（含 `pedantic`）。
- **依赖**：仅 `serde` 与 `serde_json`（`default-features = false`），核心无其他第三方运行时依赖。`Cargo.toml` 中 `publish = false`。
- **入口**：二进制 `src/main.rs` + 库 `src/lib.rs`；主要用户命令是 `init`、`run`、`eval`、`status` 及省略子命令时的自动 setup/run 流程。
- **运行前提**：Rust 1.97+（仅从源码构建时需要）以及 `nanocode`/`nc` 可执行文件；可以通过 `--nc` 或 `NANOCLIMB_NC` 指定。
- **许可证**：**MIT OR Apache-2.0**（双许可，使用者二选一；仓库含 `LICENSE-MIT` 与 `LICENSE-APACHE`）。

### 不是 Codex/Claude 原生插件

- 仓库没有 `.codex-plugin/`、`.claude-plugin/`、Codex/Claude marketplace、skills 或插件 manifest；它是一个调用 `nanocode exec --json --no-subagents` 的外部 harness。
- 源码会按需设置 `NANOCODE_CLAUDE_ORCHESTRATION=direct` 与 `NANOCODE_CODEX_ORCHESTRATION=direct`，这是对 `nanocode` 内部工具编排模式的兼容开关，**不等于 nanoclimb 是 Claude 或 Codex 的插件**。
- 它不会作为宿主原生子代理被注册；`--no-subagents` 也表明 worker 内部不依靠宿主再派生具名子代理。

## 2. 目录与模块职责

以下路径均指固定 commit：

| 路径 | 源码/文档已确认的职责 |
| --- | --- |
| [`README.md`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/README.md) | 动机、实验摘要、隔离不变量、CLI 参数、测试与许可证说明 |
| [`Cargo.toml`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/Cargo.toml) | 版本 `0.4.0`、Rust 版本与 lint、仅 serde 依赖、双许可 |
| [`src/main.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/main.rs) / [`src/lib.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/lib.rs) | 二进制入口与模块导出 |
| [`src/cli.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/cli.rs) | 参数解析、`init`/`run`/`eval`/`status`、默认值与运行选项 |
| [`src/setup.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/setup.rs) | 显式参数时确定性初始化；需要推断时用受控 Setup Agent 包装已有测试命令 |
| [`src/plan.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/plan.rs) | `Plan`、优化方向、`greedy`/`isolated`、目标档位 `tight`/`medium`/`bold` 选择 |
| [`src/runner.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/runner.rs) | worker 线程、leg 分配、共享最佳池、预算、leg staging、mid-leg 晋升、状态与日志 |
| [`src/agent.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/agent.rs) | 构造并运行 `nanocode exec`、解析事件遥测、实时预算限制与实时裁判触发 |
| [`src/referee.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/referee.rs) | Two-Gate 质性裁判、数值 stretch target prompt、回退目标与 JSON 提取 |
| [`src/eval.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/eval.rs) | 干净临时树评测、分数解析、超时/进程清理、`WorkerEvalServer` 文件 IPC、leg checkpoint |
| [`src/workspace.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/workspace.rs) | 清理复制、排除目录、只读权限、隔离 `HOME`/凭证、工作区移除 |
| [`src/cost.rs`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/src/cost.rs) | `NanoUsd`、事件流 token/cost 遥测、模型价格表与上下文窗口估算 |
| `tests/end_to_end.rs`、`tests/fixtures/mock_nanocode.py` | 端到端与 mock `nanocode` 测试；本次未运行 |
| `examples/toy-schedule/` | 自带玩具示例与 `eval.py`；本次未运行 |
| [`.github/workflows/ci.yml`](https://github.com/paradigmxyz/nanoclimb/blob/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43/.github/workflows/ci.yml) | CI 在 `ubuntu-latest` 与 `macos-latest` 运行 fmt、Clippy、Rustdoc 和 `cargo test --all-targets` |

## 3. Host 状态与 leg 生命周期

nanoclimb 把主机状态放在目标仓库的 `.nanoclimb/`（或 `--state-dir`），并严格放在 worker 的 `leg_root` 之外：

```text
.nanoclimb/
├── base/                 初始化时保存的干净基线仓库快照
├── best/                 全局最佳已验证工件（仅保留 keep 指定的文件）
├── plan.json             目标、keep 文件、评估命令、方向、总预算（可热编辑）
├── state.json            当前最佳分数、slot/island 状态、已完成 leg 记录
├── history.jsonl         仅追加的 leg 历史与裁判检查
├── eval_events.jsonl     持久评估事件与实时花费/分数流
└── scratch/
    ├── host-leg-XXXX/    仅主机可见的 checkpoint、评估与裁判事件
    └── leg-XXXX/         worker 沙箱根，重置时整体清理
        ├── work/         干净仓库副本 + 当前种子中 keep 指定的工件
        ├── bin/          只读 nanoclimb-eval IPC shim
        └── agent_home/   一次性 NANOCODE_HOME、CLAUDE_CONFIG_DIR、TMPDIR 与凭证副本
```

### 3.1 初始化

- 若 `init` 同时收到 `--keep`、`--eval` 和 `--min`/`--max`，初始化是确定性的，不调用 LLM，也不让 agent 写 benchmark 脚本。
- 在陌生仓库中缺少这些参数时，受控 Setup Agent 会尝试把仓库已有的测试命令包装成只读评估脚本。本文不展开其安全细节，使用时仍应审阅 Setup Agent 的产物。
- `--seed-dir` 可把外部 checkpoint 目录中的 `keep` 文件验证后作为 seed 初始化相应 slot 的谱系（README 描述）。

### 3.2 干净 leg staging

`stage_clean_leg` 与 `workspace.rs` 的关键行为：

1. 从不可变的 `base/` 复制整棵干净仓库到新的 `leg-XXXX/work/`。
2. 清空旧 leg 根，只叠加来自当前 seed（全局 `best/` 或 island `best/`）中 `keep` 指定的文件。
3. 工作区的固定排除名单包括 `.git`、`.nanoclimb`、`.claude`、`.nanocode`、`.agents`、若干历史 runner 状态文件与 `nohup.out` 等。**注意**：这不是对任意文件名的通用内容分类器；任意命名的遗留 sweep 脚本或 TSV，如果存在于基线且不在固定排除名单中，不会仅因名字自动消失。因此仍需保证基线干净、只把应交接的工件放入 `keep`。
4. 为每个 leg 创建一次性 `agent_home`：独立的 `NANOCODE_HOME`、`CLAUDE_CONFIG_DIR`、`TMPDIR`/`TMP`/`TEMP`。`workspace.rs` 中的 Claude 凭证副本会去除会话/记忆文件；当存在 `accessToken` 时剥离 `refreshToken`，以免并发 worker 触发 OAuth 刷新令牌轮换竞争，并将凭证文件设为只读。该机制并不替代宿主机层面的强隔离。
5. 调用 `nanocode exec --json --no-subagents -C <work_dir>`，默认启用 native direct tools 与 `--no-codesign`；可在 leg 结束时 `--resume <session_id>` 继续未完成会话。

### 3.3 Host-isolated evaluator IPC 与 mid-leg promotion

这是 nanoclimb 与简单“worker 自己跑评分命令”方案最关键的架构差异：

- worker 沙箱中只放一个只读 `nanoclimb-eval`（以及别名 `nc-eval`）shim，不暴露真实 `eval_command`、`base/` 或最佳池路径；shim 只包含 `nanoclimb` 可执行文件与 IPC 目录路径。
- worker 调用 shim 时，通过 `agent_home/tmp/.nanoclimb-eval-ipc` 下的文件请求与主机侧 `WorkerEvalServer` 通信；shim 由 `#!/bin/sh` 脚本启动当前 `nanoclimb` 可执行文件，主机服务器轮询 IPC 目录并在线程中处理请求。
- 主机把 `base/` 与候选 `keep` 文件组装到新的一次性临时树中运行评估命令，解析退出码与有限数值分数，再清理临时树。评估可覆盖当前 workspace 或显式候选路径；候选路径会先被安全地 staging 到 IPC 区域，不会直接信任 worker 报告的分数。
- 每次有效评估由 `WorkerEvalServer` 写入 leg checkpoint，记录分数并原子保存 `best_candidate`（受 leg checkpoint 锁保护）。这使用户能在单腿运行期间看到新进展，而不是只等整腿结束。
- 在 **greedy** 模式下，其他 worker 在分配下一条 leg 前会检查尚未验证的 in-flight 突破，把 `best_candidate` 复制到独立 staging 目录后重新在干净树中评估；确认严格改进后晋升到全局 `best/` 和 `state.json`，然后新的 leg 会从新的全局最佳出发。发现突破的当前 worker 不需要中断，可继续运行；其他已在跑的同代 worker 也不会被强制重启。
- `src/eval.rs` 与 `src/runner.rs` 中分别承担：评测/checkpoint 与“收集、复验、晋升、防重复认领”的职责。这里不是“任意 worker 自报新分数就立即覆盖全局最佳”。

### 3.4 晋级和评分细节（源码已确认）

- `Direction::is_better` 使用 `1e-9` 绝对容差，要求严格优于当前最佳；非有限值不晋级。
- 评估命令退出码必须为 0，并从 stdout 解析有限分数；README 列出的格式包括 `NANOCLIMB_SCORE=<num>`、`SCORE: <num>`、JSON `{"score": <num>}` 或末尾有限数值。
- worker 的隔离目录在 leg 结束或异常清理时被移除；需要保留的突破先经主机验证进入 `best/`，随后可复制回原仓库（`--no-apply` 可关闭回写）。

## 4. Two-Gate Referee：定性、无状态的实时裁判

nanoclimb 不把“分数若干分钟没变”直接等价为停滞。`src/referee.rs` 与 `src/agent.rs` 实现了一个**无状态、同模型、定性**裁判，默认 thinking 为 `medium`，并仅在两个 gate 同时明确成立时建议重置。

### 4.1 两个 Gate

1. **已越过初始校准/探索阶段**：代理已经完成真正的构建和测试工作，不是刚开始第一次探测或第一个原型。
2. **锁定在冻结架构上的局部调优**：最近步骤不再编写或调试新的核心结构/算法机制，而是重复参数/随机种子扫描、后台爬山轮询、微小常量调整或围绕冻结架构的失败小变体。

Prompt 指示：面对小的增量改进或不确定时优先 `CONTINUE`，因为过早重置比多等一会更具破坏性；耗时很长本身不是重置理由。

### 4.2 触发与阈值

源码常量为：

- **上下文触发**：每增加模型上下文窗口的 **5%**（`CONTEXT_CHECK_FRACTION_DIVISOR = 20`）可检查一次；遇到上下文压缩导致 live context 回落后会重新锚定检查基线。
- **静默墙钟触发**：距上次检查约 **12 分钟**（`DEFAULT_REFEREE_WALL_INTERVAL_SECS = 720`）且步骤有推进；用于识别 `sleep` 等后台轮询造成的长时间静默。
- **最低工具调用门槛**：至少 **8** 次工具调用（`MIN_CALLS_BEFORE_REFEREE = 8`）前不触发。
- **连续 stalled wave 机械余量**：默认阈值保持 **80**，不随失败调高；改为将开始检查前的最低上下文余量从 `0% → 10% → 20% → 30% → 40%` 递增（`STALL_HEADROOM_FRACTION_DIVISOR = 10`，最多 4 档）。其意图是避免 LLM 在 0..100 分数尺度上接近约 88 时量化饱和，同时给停滞后的代理更多探索空间。
- **重置条件**：仅当裁判返回 `decision == "RESET"` 且 `plateau_score >= threshold`（默认 **80**）才重置；阈值可经 `--plateau-threshold` 调整，`--no-referee` 可关闭实时检查。
- **判后动作**：重置会终止该 leg 的后续续跑并清理 worker 进程树；若 worker 提前结束但 leg/池预算仍足够，且裁判不建议重置，nanoclimb 可通过 `nanocode exec --resume <session_id>` 继续同一 leg 会话。
- 裁判调用使用独立的临时工作区和隔离 home，输入包括带时间戳的评估历史、步骤摘要/Thought 笔记等筛选后的遥测，而不是把完整 worker 上下文原样互通。具体摘要内容与截断逻辑见 `src/referee.rs`。

## 5. 无状态数值 Stretch Targets

- 对于未预优化的起始基线，**Leg 1 默认不带目标提示**，避免从一开始就锚定；`--hint-first-leg` 可为已预优化的 seed 开启首腿目标。
- 后续重置时，默认调用一个无状态的同模型提示生成器，只看任务摘要和已验证分数轨迹，输出一个具体数值目标；明确禁止给算法建议、瓶颈理论或实现方向。
- 如果任务在 `plan.json` 中显式给出 `targets` 里程碑，则按 `Plan::select_target` 优先返回里程碑；否则使用动态 stretch target。
- 并行 **greedy** 模式（`workers > 1`）让不同 slot 同时覆盖三个目标档位，并在连续停滞时向更保守档位收敛：

| 档位 | Prompt 中的大致幅度 | 机制 |
| --- | --- | --- |
| `tight` | 约 **1.5%–3%**，或一个干净的结构性机制 | 接近自然边界时仍可达，但不只是种子微调 |
| `medium` | 约 **4%–6%** | 多机制结构跃迁，普通常量扫描难以达到 |
| `bold` | 约 **8%–12%** | 高风险范式转变，要求重想算法或数据布局 |

- 单代理（`workers = 1`）或 `isolated` 模式不在单谱系上冒险使用 `bold`：正常进展时使用 `medium`，停滞时转向 `tight`。
- 若模型返回的目标无效、非有限或方向没有严格改善，会回退到确定性目标：`tight=2%`、`medium=5%`、`bold=9%`（`fallback_stretch_target`）。因此表中的范围是 prompt 指导/回退档位，不是严格的数值保证。
- 目标设计的理由是激励新架构，而不是对代理宣称某个理论下界；这与文章所述“纯数值、无算法提示”的用途一致。

## 6. 调度、并发与预算

### 6.1 Worker 与 swarm 模式

- `--workers N` 默认 **1**，每个 slot 是一个 OS 线程。`N > 1` 时默认 `greedy`：所有 slot 围绕共享全局最佳工作，并可在中途接纳已复验突破。
- `--swarm-mode greedy`：共享全局最佳与 mid-leg promotion；`--swarm-mode isolated`：K 条独立单代理谱系，各自有 island 最佳，用于基准对照/独立搜索。`isolated` 仍由同一 runner 进程驱动，但不是共享最佳池。
- `--seed-dir DIR` 可重复，从外部 checkpoint 目录验证并初始化 slot 谱系（README）。
- 默认每个 leg 的 worker 调用是 `nanocode exec --json --no-subagents`，即并行的是 **legs/workers**，不是在一个 worker 内再启动宿主子代理。
- `--model MODEL` 可重复：`runner.rs::choose_leg_model` 按 `leg_index % models.len()` 在 leg 之间做**轮询**，不会把多个模型同时投票合并在同一个 leg 内。Referee 与 hint 使用当前 leg 对应的模型选择（或 CLI 指定模型）。这属于多模型轮换，不是混合专家或模型集成。

### 6.2 预算与默认参数

从 `src/cli.rs`、`src/plan.rs`、`src/runner.rs` 已确认的关键默认值：

| 参数 | 默认值/行为 |
| --- | --- |
| `--workers` | `1` |
| `--swarm-mode` | `greedy` |
| `--leg-usd` | `45` 美元，作为每个 leg 的外层安全上限；Two-Gate 裁判可能更早重置 |
| `--budget-usd` | 默认不设置；若未设置且未显式 `--legs`，总 leg 上限为 `5 * workers` |
| `--legs` | 显式 leg 数上限；有总预算但没有 `--legs` 时只受预算/停滞等约束 |
| `--plateau-threshold` | `80` |
| `--referee-interval-secs` | `720` 秒（12 分钟）；`0` 关闭墙钟检查 |
| `--eval-timeout` | `300` 秒 |
| `--leg-timeout` | `7200` 秒 |
| `--referee-thinking` | `medium` |
| `--direct-tools` / `--no-codesign` | 默认启用；可用 `--code-mode`、`--codesign` 切换 |

预算实现要点：

- `cost.rs` 从 `nanocode` 事件遥测估算 token/cost，`NanoUsd` 避免浮点金额舍入误差。
- `LivePoolBudget` 实时跟踪跨 worker 的已承诺花费与 in-flight 花费。Wave 1 不按完整 `$45 × K` 锁死，而用 `min(per_leg_cap / 3, total_cap / workers)` 作为初始每 leg 预期预留，使高宽度池能同时启动；后续按已完成 leg 的经验花费估计预留，并在达到总预算时停止新 leg/中止。
- `.nanoclimb/plan.json` 中的 `total_budget_usd` 可由用户热编辑；下一次 leg acquisition 会通过 `live_total_budget_cap` 更新实时池上限，无需重启整个运行。
- 预算上限基于事件遥测估算，并非外部账单对账系统；实际账务仍以供应商计费为准。

## 7. 平台限制与验证状态

### 7.1 Linux/Unix `/bin/sh` 依赖

固定 commit 的**核心评估与 worker shim 强依赖 Unix shell**，未提供原生 Windows 适配：

- `src/eval.rs::run_eval_command` 硬编码 `Command::new("/bin/sh").arg("-c")`，没有 Windows `cmd.exe`/PowerShell 分支。
- `WorkerEvalServer::start` 生成的 `nanoclimb-eval` shim 也是 `#!/bin/sh` 脚本；Windows 上仅设置可执行权限的函数是空实现，shim 和进程组语义不可直接工作。
- 超时清理使用 `#[cfg(unix)]` 进程组与 `/bin/kill`；非 Unix 仅回退到直接 kill 子进程，无法等价清理完整进程树。
- `.github/workflows/ci.yml` 只列 `ubuntu-latest` 和 `macos-latest`，没有 Windows 测试矩阵。

因此本快照应表述为：**面向 Linux/Unix 环境、依赖 `/bin/sh` 的优化 runner，未验证原生 Windows 核心执行路径**。在 Windows 上引用其设计可以，但不能声称可直接运行或已 Windows 支持。

### 7.2 测试与未验证边界

- README 建议的本地验证命令为 `cargo fmt --all -- --check`、`cargo clippy --all-targets -- -D warnings`、`RUSTDOCFLAGS="-D warnings" cargo doc --no-deps`、`cargo test --all-targets`。
- CI 文件包含上述检查与 `cargo test --all-targets`。
- 本次只读源码整理**没有执行任何 nanoclimb 命令、测试或 benchmark**；因此不报告其测试通过、性能复现、Windows 可用性或端到端结果。

## 8. 可复用的设计思想（工程建议，不是 relay-swarm 现状）

1. **交接面最小化**：只把经主机验证的最佳工件与数值目标交给 fresh leg；聊天摘要、调参脚本和旧信念不进入下一棒。
2. **验证面与 worker 分离**：评分器、测试环境与候选工作区分离，尽可能让 worker 无法篡改评分器；先有可信评估，再谈并行探索。
3. **用质性裁判替代单一数值超时**：把“是否还在做新结构”与“已过校准期”分开判断；同时用机械上下文余量避免 LLM 分数饱和。该裁判仍是启发式 LLM 判断，不是安全证明。
4. **验证后再共享**：并行 worker 可以竞争不同目标档位，但只有宿主复验通过的工件才能进入共享最佳，避免自报分数污染全局池。
5. **分阶段宽度与多样目标**：困难问题可同时覆盖保守/激进目标；容易目标和大 `K` 的高打磨税需要显式预算控制。该策略的效果依赖任务和模型，应做消融对比。
6. **谨慎移植平台假设**：nanoclimb 的 `/bin/sh`、Unix 进程组、OAuth 凭证复制和文件 IPC 都有 Unix 前提；移植到跨平台宿主时应重新设计，而不是照搬脚本。

上述思想是参考对象；relay-swarm 当前实际实现了哪些能力、哪些只是本地实验策略，请以仓库源码和 `skills/relay-swarm/references/swarm-scaling.md` 的边界说明为准。
