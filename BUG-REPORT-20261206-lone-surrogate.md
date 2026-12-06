# dsh-task-sweep 0.2.2 缺陷报告：摘要切片切断代理对，导致会话被 400 卡死

- 报告日期：2026-12-06
- 插件版本：`dsh-task-sweep@0.2.2`（`E:\dsh\plugins\dsh-task-sweep`）
- 严重级别：**高**（受影响的会话直接不可用，且无法自愈）
- 触发概率：低但必然累积（取决于摘要第 300 个 UTF-16 单元是否落在 emoji 中间）

---

## 1. 现象

某个长会话每次继续对话都稳定返回 400，内容完全一样，重试无效：

```
Failed to parse the request body as JSON:
messages[782].content[0].content[0].text: unexpected end of hex escape
at line 1 column 1214880
(request_id: 955fb9c6-…)
```

- 三次重试的 `request_id` 各不相同，但列号完全一致；
- 会话无法继续，任何新输入都立刻失败；
- 换 provider / 重启 DSH 都无效（是历史内容问题，不是运行时问题）。

## 2. 根因

`lib/index.js:689`

```js
const summary = rawSummary.slice(0, 300)
```

`String.prototype.slice` 按 **UTF-16 码元** 计数，不按码点也不按字素簇。当第 300 个码元正好落在一个**星光平面字符**（emoji、部分符号、生僻汉字扩展区等，均占 2 个码元）的**高位代理**上时：

1. 切出来的 `summary` 以孤立高位代理结尾（例如 `U+D83D`）；
2. 这个 `summary` 被拼进回执文本，写入工具结果；
3. 该工具结果进入会话历史；
4. 此后每次请求都会重发这段历史，`JSON.stringify` 把它序列化成 `"...\ud83d"` —— 一个**孤立的高位代理转义**；
5. 服务端解析器读到 `\u` 后面只有 2 个十六进制字符就遇到收尾引号，报
   `unexpected end of hex escape`，**整个请求体解析失败**。

因为坏字符已经进了历史，**每一回合都会失败**，会话等于被砖化。

### 实测证据（本机会话）

- 出问题的回执文本：`…一键离线模式（toolbar <半截emoji>（本项 1 条结果…`
- 该文本中「（本项 1 条结果」之前的片段：**304 个 UTF-16 码元**
- 末位码元：`0xD83D`（高位代理），且其后没有低位代理 → 孤立
- 全库扫描 293 个会话：解析后孤立代理字符 **0**（说明磁盘上原本干净，坏字符是**运行时生成**并进入历史的）

### 最小复现

对 `https://api.deepseek.com/chat/completions` 发一个 71 字节的请求：

```json
{"model":"deepseek-chat","messages":[{"role":"user","content":"A\ud83dB"}],"max_tokens":1}
```

返回：

```
HTTP 400  {"error":{"message":"Failed to parse the request body as JSON:
messages[0].content: unexpected end of hex escape at line 1 column 71",
"type":"invalid_request_error"}}
```

把那个字符去掉，同样的请求返回 **200**。

即：**只需一个孤立代理字符，就能让整个请求体报废**，与长度、token 数、上下文窗口无关。

## 3. 影响面

- 任何触发折叠、且摘要第 300 码元落在 emoji 中间的会话都可能中招；
- 中招后**不可自愈**：坏内容在历史里，每回合重发；
- 用户的直观感受是「这个窗口突然打不开了」，且错误信息完全指向别处（看起来像网络/长度/服务端问题），极难自查。

> 补充：中文常用字都在 BMP（单码元），所以纯中文摘要不会触发；触发条件是**第 300 码元恰好切在一个非 BMP 字符的高位代理上**，概率不高，但会话越长、折叠次数越多，累积暴露越大。

## 4. 建议修复

### 4.1 定点修复（最小改动）

```js
// 按 UTF-16 切，但不切断代理对
function sliceCodeUnitsSafe(s, n) {
  if (s.length <= n) return s
  let out = s.slice(0, n)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1) // 丢掉悬空高位代理
  return out
}

const summary = sliceCodeUnitsSafe(rawSummary, 300)
```

### 4.2 建议再加一道保险（推荐）

在**任何**要写进会话历史的生成文本上，统一过一遍净化函数，把孤立代理替换成 `U+FFFD`：

```js
function sanitizeLoneSurrogates(s) {
  return s.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD'
  )
}
```

理由：切片只是**已知**的一个入口；凡是「拼接/截取/截断用户内容」的地方都可能再犯。净化放在写历史之前，能一次性兜住所有来源。

### 4.3 回归测试建议

```js
// 1) 切在 emoji 中间
const s1 = 'a'.repeat(299) + '🔒' + 'tail'
assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(sliceCodeUnitsSafe(s1, 300)))

// 2) JSON 往返必须可解析
const s2 = sliceCodeUnitsSafe(s1, 300)
assert.doesNotThrow(() => JSON.parse(JSON.stringify({ text: s2 })))

// 3) 全类型星光字符覆盖
for (const cp of [0x1F512, 0x1F600, 0x20000, 0xE0001]) {
  const ch = String.fromCodePoint(cp)
  for (let n = 1; n <= 6; n++) {
    const out = sliceCodeUnitsSafe('x'.repeat(n) + ch + 'y', n + 1)
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)))
  }
}
```

## 5. 同一文件中的其它切片（已核查，**安全**）

| 位置 | 用途 | 结论 |
| --- | --- | --- |
| `lib/marks.js:42` | 文件名净化 `.slice(0, 80)` | 先去掉非 `[A-Za-z0-9._-]`，剩下的都是单码元，安全 |
| `lib/marks.js:43` | sha256 截前 8 位 | 十六进制 ASCII，安全 |
| `lib/rewrite.js:176` | sha256 截前 8 位 | 同上，安全 |

## 6. 已被损坏的会话怎么处理

光修插件**不会**让已坏会话恢复——历史里那个坏字符还在。需要两步：

1. 升级插件（阻断再生成）；
2. 清理已有会话：在会话日志里定位并移除孤立代理转义（`\uD83D` 后未跟 `\uDC00-\uDFFF` 的形式），或让净化函数在读取历史时兜底。

> 建议在**加载历史**时也做一次净化，这样老会话能自动恢复，不用手工改文件。

---

## 附：给用户看的排查线索

如果以后出现「某会话突然每个回合都报 `unexpected end of hex escape`」：

- 这是**内容**问题，不是网络/长度/服务端故障；
- 搜索会话日志里的孤立代理，或直接用上面的最小复现验证接口；
- 与 token 数、上下文窗口占用量**无关**（本例上下文仅占 36%，照报不误）。
