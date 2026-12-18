# 更新日志

本项目的变更按版本倒序记录。更早的细节见 `README.md`，逐条实测证据见 `RESULTS.md`（0.3.1 起不再随发布包附带）。

## 0.3.14（2026-12-18）

新增 **opt-in 的 Deep PTC 任务动作自动折叠**：用户在插件页/配置显式打开 `foldOnTaskAction` 后，模型做本来就会做的 `task action=progress/complete` 并成功写入任务记录，插件就复用动作里已写的 evidence / summary 自动给**此前已产生**的未折结果建边界；不再要求模型为了折再额外调一次 `fold_step`。**默认关**；2026-12-18 已在桌面运行时部署并开启验证。只作用于 Deep PTC 任务动作、只在该卡已确认且本次调用确实新写入有效记录时触发，不猜关键词、不从 `present`/todo/turn-end 推断、不改 Deep PTC。

- 开关：`lib/config.js` 增加 `foldOnTaskAction`（volatile，default false，可在插件页单独翻，无需重启）；`lib/client.js` 的开关页多一行并修正旧三开关的默认值读取；`resolveConfig` 与 `runtime.taskActionFoldOn` 只有在 `mode: apply` 且原始 live 值显式为 true 才生效。`observe` 永不自动写边界；关闭后不再新生边界，既有 mark 仍按原语义读取。
- 触发：新 `lib/features/fold-on-task.js` 监听 `tools/pre-execute`（仅成功任务调用前记当前 `session.seq`）+ `tools/result`。仅 `exec.name === 'task'`、成功结果、参数 action 为 `progress` 或 `complete`；读 `[startSeq, session.seq)` 内新写入的 `plugin:dsh-deep-ptc-mode/task` 记录。要求其上一条确认状态为 confirmed（最小正向重放 confirm/close/draft；没有确认、只有 pending draft、close 后不触发）。`progress` 需有带 id 的非空 evidence；`complete` 必须实际新写 `op:'close', closed.status:'done'`，优先其 `summary`，否则用本次 done evidence，无可用文本不编造。证据去空白压成一行、按既有 SUMMARY_CODE_UNITS 安全截断。
- 共用折叠核心：将原 `fold_step` 的建边界逻辑抽到 `lib/fold-boundary.js` 的 `foldTaskWith(rt,args,exec,options)`，手动与自动共用 claimWindow/keepRecent/error/预览/spill/回执。自动路径先预览，若没有实际可折的 results 或 run_code 正文则不写空边界（记 `auto-task` outcome）；mark 加 `origin:'task-action'`、`taskAction`、`taskEventSeq`，日志加 `taskVersion`、`summarySource`。自动边界只认领动作发生前已有的结果；同 `run_code` 中完成后继续产生的结果留给后续，不被该边界吞掉。
- 报告：`itemsOf/totals` 透传并计数 `origin`，账本标 `[auto:progress|complete]`；`hintConversion` 跳过自动 mark（不计作被提醒转化），`autoMarks` 字段及口径注明。手动 mark、转化和既有输出在无自动 mark 时保持原样。
- 日志：`mounted` 审计行加 `foldOnTaskAction`，可直接核对重载后读到的开关值。
- 测试：新增 `test/fold-on-task.test.js` 14 条（默认关、live 开关、严格布尔、progress/complete 摘要、截断单行、未确认/关闭、非完成 action、无新记录/失败/错 callId/重放、穿插非 task 结果不丢水位、后续结果不吞、observe/无可折不建边界、keepRecent 延后）；config 增加默认关/live/非布尔拒绝断言及设置页渲染/点击写入测试；report 增加自动 mark 标已排除转化测试。全套 9 套 **231/231** 通过（原 213 + `fold-on-task` 14 + report 2 + config 2）。已在桌面运行时实测一次：0.3.14 重载后 `task action=progress` 生成自动边界（15 条认领 / 9 条实折 / 22,809 B），紧接请求 `sweep` 成功，无 error/warn。也核对了更早真实会话（`session-924c9fa2…`，T85）的事件顺序：`tool/ptc-dispatch-start` → progress → close(done) → `tool/ptc-dispatch` err=false；与适配器假设一致。未做长期质量/成本对照。

## 0.3.13（2026-12-18）

只修 `fold_step` 的调用引导：模型可见的静态段、工具描述、两类固定提醒、可选运行时 context 和错误参数回执都写明真实入口是在 `run_code` 内调用 `tools.fold_step(...)`；不再把 `fold_step(...)` 写成顶层直调。**工具名、参数、触发门槛、退避、折叠边界、保留策略、审计字段均不变，也不需要改 Deep PTC。**

- 静态 apply 段：`Inside run_code, await tools.fold_step(...)`；调用形态一行逐项加 `tools.` 前缀，其余判据/保留/防催办/防囤积规则原文保留。实际 2084 字符 / 2098 B（仍在 0.3.11 的 2100 字符、2100 B 预算内）。
- `fold_step` 描述：apply 开头 997 字符（上限 1000），首句写明在 `run_code` 用 `await tools.fold_step({ summary: "..." })`、不要当顶层工具调用；observe 204 字符（原 247），开头标明 OBSERVE mode 且给出实际入口；`keepRecent` 参数说明也指向 `run_code` 内的后续调用。
- 提醒：`CHECKPOINT_HINT` 109 字符 / 183 B（原 100/182），`FOLLOWUP_HINT` 173 字符 / 279 B（原 155/265），`reminderText` 空闲 62 字符、有省量 79 字符；均固定文本，只在既有发送点发，不增加催促词或发送频率。
- 错误参数回执：裸字符串、旧 `text` 字段仍宽容按摘要处理，但警告明确给出在 `run_code` 内调用 `tools.fold_step({ summary: "…" })`。顶层不存在可直接由插件接管的裸 `fold_step`；此轮不新增直调工具、不改宿主。
- 测试：rewrite 与 fake-host 更新旧文案/版本号断言，补实际路径、禁止裸调用、长度预算和错形回执断言；config 核对候选版本。本条调用引导随 0.3.14 一起部署到桌面运行时。

## 0.3.12（2026-12-17）

给尾部提醒加回分层的「催办」：首次仍发中性检查点，被忽略后的后续发送点改发固定催办文案；**有模型可见文案与审计字段变化，需重载插件/重启后生效**。静态段/工具说明、提醒门槛、退避节奏、fold 计划、边界恢复、keepRecent、snooze 与通道开关均不变。

- 触发证据（0.3.11 下）：mv 主会话+子代理 0.3.11 挂载后 66 dispatch / 8 hint / 0 mark；独立子代理 probe-0311 23 dispatch / 4 hint / 0 mark；本会话 0.3.11 后 8 hint / 0 mark（全会话唯一 mark 是人为正对照）。中性检查点文案未转化为 `fold_step` 调用。
- 分层文案：`lib/rewrite.js` 新增导出 `FOLLOWUP_HINT`（155 字符 / 265 B）与 `hintKindFor(streak)`；`pendingHint(counts, { streak })` 在 `results > 0` 时：无 streak 或 streak < 3 返回 `CHECKPOINT_HINT`（100 字符 / 182 B 不变），streak ≥ 3 返回 `FOLLOWUP_HINT`；同一 streak 下不随 counts/bytes 抖动，`showSaving`/`showCounts` 探针后缀照旧追加。`FOLLOWUP_HINT` 含「催办」「现在」，给出 `fold_step({ summary: "…" })`、`fold_step({ auto: true })`、`keepRecent:N`、`snoozeTurns:N`，并写明「不要为消提醒误折还要用的原文」；不含「已催」「请现在收尾」、计数/streak/省量。
- 发送与预览：`lib/features/stream.js` 仅在 `shouldEmitHint(streak)`（1/3/7/15/31…）为真时发 hint，并传 `streak: hintStreakNow`，因此 1 发检查点、3/7/15… 发催办。运行时独有的 `lib/features/pressure.js`（token-meter 预览）本轮同步补上一处最小修正：它早已传 `streak`，但漏了与实发相同的 `shouldEmitHint` 退避门槛（0.3.7 起既有偏差：静默回合仍预测一行，只影响估算，不影响实发）。补后预览仅在 1/3/7… 出提示且档位与实发一致；实测 8 个连续请求：第 1 回合预览/实发均为 CHECKPOINT（streak 1），第 3、7 回合均为 FOLLOWUP（streak 3、7），其余静默，8/8 逐条消息逐字节一致，预览不写 streak/审计行。
- 可度量：`hint` 审计行新增 `hintKind: "checkpoint" | "followup"`；`hintConversion()` 逐条透传 `items[].hintKind`（旧日志无字段不输出、不伪造），文本账本该条后附注类型；`version` 记为 0.3.12，`hintHash` 仍为实际发出文案的 sha256 前 12 位（检查点与催办不同）。
- 测试：rewrite 39/44 加 `FOLLOWUP_HINT` 选档、固定文案、护栏/禁用词/长度上限与同 streak 不抖动断言；report 新增 `hintKind` 透传与旧日志不伪造断言；fake-host 端到端验证首条 checkpoint、streak 3 起 followup、两者 `hintHash` 不同且 `version === 0.3.12`、`hintConversion.items[].hintKind` 一致。全套 8 套 **213/213** 通过（212 条基线 + 1 条新增 report 用例）。

## 0.3.11（2026-12-17）

把折叠判据从「已验证的里程碑/阶段」改成「这条原文是否还会被用到」，并压缩模型可见常驻文字；**有模型可见文案变化，需重载插件/重启后生效**。提醒门槛、退避节奏、fold 计划/边界恢复/keepRecent/snooze/通道开关与审计字段均不变。

- 判据：静态段 `SECTION_TEXT`、`fold_step` 描述、尾部 `CHECKPOINT_HINT` 统一为 need-based——看一眼就懂、结论已记下的结果（大段 read、已诊断的报错、查过的测试/截图）可以当场折，不必等阶段完成或验证通过；还要引用、编辑、核对的原文先留着。删去 0.3.6 起「not a read」「Do NOT fold merely because you finished reading…」「Do not fold a lone read」「ONE ITEM = ONE VERIFIED STEP / AFTER a complete, verified item / REAL milestone」等按来源/时机禁止的表述，保留「不为消提示早折」「not folding is a legitimate answer」「keepRecent:N」「不折也可以」「不囤到最后」。
- 压缩（不改行为）：`SECTION_TEXT` apply 段 4181 → 2033 字符（4205 → 2045 B，13 条 bullet 的精简版；observe 段 106 字符未动）；`fold_step` 工具描述 apply 1327 → 902 字符（observe 340 → 247）；`CHECKPOINT_HINT` 改写为 100 code units / 182 B（长度与 0.3.10 相同，不增字）：`[dsh-task-sweep] 检查点：看一眼就懂、原文不再需要就 fold_step({ summary: "结论/路径/数字" })；还要用原文就留着或用 keepRecent:N；不折也可以。`；运行期 context `reminderText` 空闲 47 → 44 字符、带省量约 64 → 61 字符（仅当 `contextReminder:true` 时注册）。未新增系统提示段落或重复句；参数说明未动。
- 防回归测试：fake-host 更新静态段/工具描述/提示断言并新增反向断言（旧禁令字眼不得回潮）、压缩上限（section ≤ 2100 字符、desc ≤ 1000 字符、hint ≤ 100 字符/182 B）；rewrite 更新 reminderText 与 `CHECKPOINT_HINT` 断言（新判据字眼、`不折也可以`、无计数/催促词）。全套 8 套 **212/212** 通过。
- 待测问题（不在本轮结论内）：在改写后的判据/更短的提示下，转化率是否提升；「完全不加催促」是否会让模型永远不折——保留为需对照实验验证的问题，不预设。

## 0.3.10（2026-12-17）

按《提醒有效性诊断报告-0.3.9》修复“提醒发得出来，却没有转化成 fold_step 调用”：**先让 hint→mark 转化可度量，再把尾部 hint 从状态计数改成固定的里程碑检查点。有模型可见文案与审计字段变化，需要重载插件/重启后生效。**

- P0 度量：`lib/report.js` 新增纯函数 `hintConversion(events, { window })`（默认 `HINT_CONVERSION_WINDOW = 3`）。按审计文件顺序，对每条 `hint` 找到其后的下一个 `mark`，`requestsToMark` = 两者之间 `dispatch` 的行数（0 = mark 就是下一个动作）；逐条输出 `requestsToMark` / `nextMarkAt` / `converted`，汇总 `total` / `converted` / `unconverted` / `late` / `withoutMark` / `rate`。`sweep_report` 的 JSON 新增 `conversion` 对象，文本账本新增「提醒转化」一节；「自检」在有 hint 而窗口内转化为 0 时给出 warn。摘要不读 marks 文件也不受其权威性影响，旧日志无需重跑即可用同一函数复算。
- 审计字段：`hint` 行新增 `hintHash`（实际发送文案的 sha256 前 12 位；固定文案下同一版本每条相同）与 `version`，用于按文案/版本分组比较转化率；`results` / `bytes` / `saveTokens` / `streak` 仍照旧写入，状态数字只在日志里，不再进模型可见文本。
- P1 检查点：`pendingHint` 由「有未折结果：N 条/X KB；完成并验证的步骤就 fold_step（仍需最新结果用 keepRecent:1）」改为固定一句 `[dsh-task-sweep] 检查点：已完成并验证且不再需要原文时，可 fold_step({ summary: "结论/路径/数字" })；仍需最新结果用 keepRecent:N；不折也可以。`（100 code units / 182 B）。文本不含计数、省量、streak、「已催」「请现在收尾」等升压措辞，也不随 pending 数抖动；给出具体摘要形状与「仍需最新结果用 keepRecent:N / 不折也可以」的退路。`hintShowSaving:true` 仍追加省量后缀；`showCounts:true` 仅作探针参数追加旧计数（默认不发）。
- 静态说明 `meta.js` 第 4 条改为解释检查点：「pending checkpoint line … decision point, not a command … Never fold early to silence it … not folding is a legitimate answer … do not ignore finished milestones either … fold promptly instead of hoarding results … use keepRecent:N or simply wait」；保留防过折与不囤积的平衡。
- 未改动：提醒门槛 `nudgeWorthIt` / `remindMinResults` / `remindMinBytes`、几何退避 `shouldEmitHint`（1/3/7/15/31）、`contextReminder` 默认 false、fold 计划 / 边界恢复 / keepRecent / snooze 行为。未凭猜测调门槛或加密提醒。
- 测试：206 → 212 条。rewrite 59（重写 #39/#44 为固定检查点、计数不抖动、streak 不变词、`showSaving`/`showCounts` 仅探针）；report 18 → 22（逐条归因、窗口边界 3、无后续 mark、窗口外 late、JSON 可序列化、0 转化自检）；fake-host 85 → 87（hint 日志 `hintHash`/`version` + `sweep_report` 端到端读回转化；待折量变化文案与 hash 不变、mark 重置 streak 为 1）。其余套件计数不变。
- 版本 0.3.10 同步 `package.json`、`lib/meta.js`、`test/config.test.js`；三处副本一致（运行时保留其独有的 `lib/index.js` 与 `lib/features/pressure.js`，其 `previewOutgoingRequest` 仍调用同签名的 `pendingHint`）。
- 复测方法：新会话 `sweep_report({ json: true }).conversion` 或 `node bin/sweep-report.mjs --session <id> --json`；同口径看 `rate`、逐条 `requestsToMark`、`items[].streak`，并用 `items[].version` / `hintHash` 区分新旧文案。报告会话前 146 条事件（94 dispatch / 20 hint / 2 mark）基线：3 请求内转化 0 条，14 条窗口外、6 条无后续 mark。后续同口径实测见 `相关报告/提醒转化-0.3.10-基线.md`。
## 0.3.9（2026-12-17）

修复 compaction 后 fold_step 写空 mark、已用完结果永远不再折叠的问题。**有运行时行为变化，需要重载插件/重启后生效。**

- 根因：插件压缩重建历史后，旧 mark 的 call id 消失，`claimWindow` 置 `boundaryLost`；随后 `pendingResults` 直接返回空窗，`fold_step` 只写空 `resultKeys` mark，下一次请求依然 `no-key-match`。模型侧也有责任：主会话在首次 `fold_step` 前长期未折，之后的正常提醒未再触发调用。
- 修复：边界丢失仍如实标记 `boundaryLost:true`，但恢复窗口从最后一条真实 user 消息之后开始正常扫描；`fold_step` 当次就认领当前 topic floor 的结果，下一次请求即真正 sweep。绝不越过更早用户主题；`includePrevious` 在无锚点时也不跨界；不动 `source.kind:compaction` 检查点。
- `runtime.pendingOf/pendingCounts/nudgeWorthIt`、`stream`、`finish-task` 去掉 `boundaryLost` 空窗短路，统一用真实可扫计数与同一提醒门槛；去掉旧的“只重置边界/重新立锚”文案；删除无调用者的 `resultsSinceHumanTurn`；`report` 文案说明按最后真实用户消息后恢复。
- 运行时独有的 `lib/features/pressure.js` 同步恢复语义（`quietPendingOf` 不再丢 entries/stats，export 仍标 boundaryLost），token-meter 预测与真实发送一致；未覆盖其它窗口的 `lib/index.js`。
- 测试：rewrite 59/59、fake-host 85/85，全八套 206 条；新增回归覆盖纯 topic-floor 恢复、一次 fold_step 认领 2 条、下一请求真 sweep 且旧主题原样保留。
- 版本 0.3.9：同步 `package.json`、`lib/meta.js`、`test/config.test.js`；三处副本一致（运行时保留其独特的 `index.js`/`pressure.js`）。

## 0.3.8（2026-12-17）

纠正 0.3.7 把提醒写成“仅提示”后模型长期不折叠的过冲，**有模型可见文案变化**；退避节奏、`keepRecent` 能力、折叠阈值与通道开关不变。

- 实测重启后的本会话：39 步 / 37 次工具调用里 fold_step 为 0，hint 已按 1/3/7/15/31 发出却被模型在推理中当纯通知忽略，结果堆积到 55 条 / 约 46KB。
- 静态说明与 fold_step 工具描述改回平衡表述：每个真正完成并验证的里程碑应主动折，不要囤到最后；同时保留“读/中间结论不算项”“还需原文别折”“仍需最新结果用 keepRecent:N”。
- 运行时提醒与尾部提醒去掉“仅提示”，改为“已完成并验证的步骤就 fold_step”；尾部提示补充“仍需最新结果用 keepRecent:1”。保留几何退避与不含“已催 N 次 / 请现在收尾”的防过折约束。
- 更新/新增回归断言：静态段与工具说明同时包含里程碑主动折与不为清提示早折；reminder 与尾部 hint 不再含“仅提示/已催/请现在收尾”；版本号同步为 0.3.8。

## 0.3.7（2026-12-17）

去掉“已催 N 次”的升级催促，改为退避提醒 + 可局部认领，**有模型可见文案与 fold_step 参数变化**；折叠阈值/通道开关不变。

- 尾部提醒与运行时提醒不再打印“已催 N 次”“请现在收尾”，统一写“有未折结果…仅提示，本项真正做完且不再需要原文时再 fold_step”；实测隔壁会话 720 次请求发了 600 次提醒、streak 升到 112，模型为消提示把整窗待处理结果折掉。
- 同一 mark 下尾部提醒改为几何退避（streak 1、3、7、15、31… 才发送，中间静默；folding 或 snooze 结束后重置），不再每请求重复。
- `fold_step` 新增 `keepRecent:N`：只认领本项较旧的未折结果，把最新 N 条留给下一步（边界停在最后认领项），回执与 mark 记 keptRecent；下一步再 fold_step 即可认领这些结果。
- 静态说明补充：提醒只是信息不是命令、不要为清提醒而折、摘要必须带后续可能要用的确切路径/行号/seq/数字/测试结果。
- 新增/更新回归测试：无“已催”文案、1/3/7/15 退避节奏、keepRecent 局部认领与二次认领、静态说明与工具描述检查；版本号同步为 0.3.7。

## 0.3.6（2026-12-16）

抑制 `fold_step` 收尾过度积极：只把模型可见的指导与提醒文案改回“真正做完再折”，**有模型可见文案变化**；折叠机制、提醒门槛/频率、spill 与三个通道开关不变。

- 静态 section 不再写 “Fold after EACH verified step”“Anything re-obtainable is worth folding: re-read a file”，改为明确：读文档、形成中间结论或部分分析不算已完成项；若还要基于原文编辑、引用或核对，先不要折；真正完成并验证后再折。
- `fold_step` 工具说明同步改为“只在真做完且不再需要原文时调用”，不再要求每读完一步或每改一次屏幕就调用。
- 运行时上下文提醒 `reminderText` 与尾部 hint `pendingHint`（普通、已催 N 次、压缩后边界丢失）从“先 fold_step 收尾 / 请现在收尾”改为“真正做完、不再需要原文时再 fold_step”；保留原有预算（单行 ≤70 code units / ≤160 B）。
- 更新回归断言并新增反向断言，确保旧催促措辞不再出现；版本号同步为 0.3.6。

## 0.3.5（2026-12-15）

工具改名以消除与任务卡“完成”的语义混淆，**有运行时接口变化**。

- 模型可见的工具名从 `finish_task` 改为 `fold_step`；section、工具描述、尾部提醒、回执/参数警告、README 与测试都改用新名。行为与参数（`summary` / `auto` / `keep` / `includePrevious` / `snoozeTurns`）不变。
- 旧名兼容只用于历史：`runtime.js` 的 `withoutOwnReceipts` 仍识别 `finish_task` 工具调用产生的旧回执，避免升级前的历史回执被当成待折结果；工具不再以 `finish_task` 注册。
- 升级后已有会话可能出现一次 section/工具定义文本刷新。版本号同步为 0.3.5。

## 0.3.4（2026-12-15）

提醒增强与调用成本降低（计划第一、二阶段），**有运行时行为变化**；不做轮次边界自动折叠，也不做第三阶段自动收尾。

- 第一阶段（提醒增强）：apply 模式的静态系统提示段落强化为“在已验证步骤完成当下立刻调用 finish_task，写最终答复前自检是否还有未折步骤”，observe 段落保持一行不变。段落在同一 mode 下逐字节静态；**升级后已有会话可能出现一次系统提示文本刷新**。
- 尾部提示加固定前缀 `[dsh-task-sweep]` 与动作措辞（普通 / 已催 N 次升级 / 压缩后边界丢失），并在追加前用空行与工具结果正文分隔；仍只出现在发往模型的最新可折叠结果副本尾部，不改消息条数、顺序、角色、原始 messages 或会话日志，提醒门槛、频率、静默逻辑不变。
- 第二阶段：`finish_task({ auto: true })` 可在省略 summary 时自动生成摘要；显式 summary（含兼容的 `text` / 字符串参数）优先于 auto。自动摘要从最新认领结果的 `run_code` description 取（压缩空白并 `clampText` 限 300 code units），无可用 description 时兜底为 `自动收尾（N 条结果）` 或 `自动收尾`；mark、spill、回执和历史折叠标记使用同一摘要，mark 日志附 `auto: true` 便于统计。
- 新增/更新回归测试：section 文案与静态性、尾部 hint 标记/分隔/长度预算、请求级注入防护（只改最后一条可折叠结果副本）、auto 摘要来源与兜底/显式优先/emoji 截断/keep+includePrevious/回执折扣/边界丢失。
- 版本号同步为 0.3.4。

## 0.3.3（2026-12-15）

修复 7 项代码质量问题（P0），**有运行时行为修复**。

- `runtime.js` 从未导入 `TOOL`，flat 宿主下带 `⚠️` 警告前缀的 `finish_task` 回执不会被剔除，下一次调用会把它算成待折结果；已导入 `TOOL` 并移除按文本前缀 `已完成：` 的兜底过滤。
- `rewrite.js` 的 `argsPurpose` 先清洗再按 UTF-16 code unit 截断 `description`，emoji 跨过 60 时会产生孤立代理对；改用 `clampText`（先安全截断再清洗）。
- `finish_task({ includePrevious: true })` 在 `store.add(mark)` 之后才计算旧边界，导致“其中 N 条在此前用户消息之前”的计数偏大；改为在写 mark 前取旧边界，并用原始消息索引比较。
- `sweep_report({ session })` 的 `session` 参数此前被忽略；现在显式非空 `session` 优先于当前会话，空字符串仍回退到当前会话。
- 同一回执在 `finish_task` 中被 `rememberReceipt` 记录两次；删除主路径的重复记录，保留 `execute()` 的统一入口。
- 会话 id 文件名清洗会碰撞（如 `session/a` 与 `session?a` 共用 spill 目录和 reasoning frontier）；新增带短哈希的 `sessionSlug`，同时保持 UUID 等仅含安全字符的旧路径不变。含非法字符的会话路径会变化一次，旧 frontier 被丢弃（可接受）。
- `meta.js` 的 `VERSION` 从 `0.3.0` 同步为 `0.3.3`（与 `package.json` 一致）。
- 新增 9 条回归测试，覆盖上述全部 7 项；三处副本均 191 条通过。

## 0.3.2（2026-12-14）

修复折叠占位符被模型当成可执行内容的问题。**有运行时行为变化。**

- 折叠后的 `code` 正文改成一行注释并带上原文路径，形如 `// [已折叠] 这次调用已折叠，不要重新提交；原文见 <spill 路径>`。此前它是一个裸字符串，模型回看历史时会把占位符当成源码提交，运行时报 `ReferenceError`；实测在一个会话里自然发生 5 次。
- 占位符因此可以回取：折叠掉的原文本来就存在 spill 的 `payload.calls` 里，现在把路径直接写进占位符，模型用一次 `read` 就能拿回原始程序，不必重新推导。
- 顺带补齐 `REQUIRED_ARGS.run_code` 的 `description`：折叠形状此前只保留 `code`，缺一个必填键，模型照抄就会发出缺参调用。
- 新增两条回归测试（形态含注释与路径、必填键齐全）。三处副本均 182 条通过。
## 0.3.1（2026-12-14）

这一版只做发布工程，**运行时行为零变化**。

### 发布包

- `RESULTS.md`（460 行实测记录）不再进发布包：开发仓库里原样保留，用于追溯每条结论的来源。
- 新增 `icon.svg`（36×36，/plugin 面板行内尺寸），透明背景，深浅两套主题下均可读。
- 新增 `locale/en.json`、`locale/zh.json`，提供 `meta.title` 与 `meta.description`，插件面板不再回退到包名。
- `exports` 增加 `./locale/*.json` 与 `./icon`；`files` 收录 `locale`、`icon.svg`、`CHANGELOG.md`。
- 声明 `engines.dsh = ^0.3.0-rc.1`：在没有对应 DSH 运行时的环境里不会被装上。

### 不变的部分

- `lib/` 下 15 个模块与 0.3.0 逐文件 SHA256 完全一致：折叠逻辑、配置键、回执文案、提醒文案都没动。
- 三个折叠通道开关、`observe`/`apply` 模式语义、会话日志只读的保证，全部保持。

## 0.3.0

- `apply()` 从单个 1128 行的函数体拆成「一个 runtime + 四个 feature 模块」，每个 surface 有自己的模块与开关位置；对外行为不变。
- 三个折叠通道（工具结果 / 推理 / 参数）各有独立开关，在插件配置页直接翻，改完立即生效。

## 更早版本

0.1.x–0.2.x 的变更散记在 `README.md`，每条都有对应的实测记录。
