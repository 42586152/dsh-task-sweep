# 更新日志

本项目的变更按版本倒序记录。更早的细节见 `README.md`，逐条实测证据见 `RESULTS.md`（0.3.1 起不再随发布包附带）。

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
