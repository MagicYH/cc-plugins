# 模块 / 系统说明骨架

用于已经存在的模块或系统，讲清它怎么工作。读者是要用它、改它或排查它的人：先看懂整体，再按需查某种情况怎么处理。内容必须和当前代码一致，写之前先读代码，不写代码里没有的行为。

## 章节顺序

1. **一句话说清模块干什么**：对谁、做什么、产出什么。
2. **总体思路与主流程图**：一段话讲核心思路（为什么这样设计），一张主流程图。
3. **名词解释**：用表格列出文档里出现的术语、缩写、内部代号、表名/字段名/状态值，每项一句话解释，必要时写它在哪里、取什么值。放在第一屏内容之后、正文之前；章节必须保留，没有需要解释的名词时内容可以留空。
4. **输入输出**：参数、读的配置/环境变量/外部数据，产出的返回值、写入的文件/表，给一组真实取值。
5. **接口设计**（必须有）：列出本文涉及的全部接口和结构体定义。每项写清：定义本身（函数/命令/接口的签名，结构体的字段名、类型、含义）、所属文件（路径；新增的写计划新建的路径）、是新增、修改还是沿用、谁调用它。给一组真实取值的调用示例。每个定义只能归属一个文件，其他地方只引用不重复定义，这样多个 agent 并行开发时不会互相覆盖或重复定义。与「输入输出」的分工：输入输出讲一次调用里数据怎么进、怎么出；本节给出可直接照着实现或调用的定义。对外接口按 SKILL.md「接口写全定义和示例」写。
6. **分情况处理**：正常、异常、边界分开，每种写触发条件、处理方式、结果。情况多时用表格。
7. **关键代码**：只放核心判断和数据结构，标来源路径，前面一句话说它解决什么。
8. **依赖与约束**：依赖的外部命令/服务/权限，哪些约束是硬的、哪些是历史习惯。
9. **已知问题 / 未验证项**：已知的坑、没覆盖的情况、没验证过的假设。

---

## 示例

下面是按骨架写的一份完整示例，内容对应仓库里 `plugins/feishu-inbox/lib/commands/init.js` 和 `lib/provision.js` 的真实实现。

---

# feishu-inbox init：找到或新建多维表格

## 一句话说明

`feishu-inbox init` 给群消息助理找到它要写的多维表格「群消息助理」——有就复用，没有才新建——并确保 4 张表和所有列都在，最后把表格位置和列 ID 写进本地配置。

## 总体思路与主流程

核心原则：**表格只建一次，之后一直复用**。用户换机器、配置丢了、或者早就有一张历史表格时，都不应该再新建一张。所以 init 按"用户明确指定 → 本地记住的 → 环境变量 → 按名字搜"的顺序找表格，都找不到才新建；找到之后不管是哪条路来的，都统一走一遍"补齐表和列"。

```mermaid
flowchart TD
    S[feishu-inbox init] --> A{带了 --bind?}
    A -->|是| BOUND[action = bound]
    A -->|否| B{本地配置有 base_token?}
    B -->|是| REUSED[action = reused]
    B -->|否| C{环境变量<br/>FEISHU_INBOX_BASE?}
    C -->|是| ENV[action = env]
    C -->|否| D[按名称搜「群消息助理」]
    D -->|唯一同名| DISC[action = discovered]
    D -->|多个同名| AMB[报 ambiguous，列出链接让用户选]
    D -->|没有| CREATED[action = created<br/>新建多维表格]
    BOUND --> P[补齐 4 张表和所有列]
    REUSED --> P
    ENV --> P
    DISC --> P
    CREATED --> P
    P --> W[写配置<br/>~/.config/feishu-inbox/config.json]
```

"补齐"这一步对每张表（群组档案、群摘要、待办、运行日志）做同样的事：按表名找表，没有就建；按列名对列，缺的列补建，同名但类型不对的报错。

## 输入输出

**输入**

| 来源 | 内容 | 例子 |
|---|---|---|
| `--bind` | 多维表格链接或 token | `--bind https://example.feishu.cn/base/bascnAbCdEf123` |
| `--name` | 新建/搜索用的表格名，默认取模板的 `base_name` | 默认「群消息助理」 |
| `--mapping` | 历史表格的表名、列名和模板不一致时的对应关系 | `'{"todos": {"table": "我的待办", "fields": {"due": "截止日期"}}}'` |
| 本地配置 | 上次 init 写的配置，路径可用 `FEISHU_INBOX_CONFIG` 改 | `~/.config/feishu-inbox/config.json` |
| 环境变量 | `FEISHU_INBOX_BASE`，换机器时用它找回表格 | 同 `--bind` 的取值 |
| 模板 | `config/tables.json`，定义 4 张表和每列的名字、类型 | 待办表的 `due` 列叫「截止时间」，类型 `datetime` |

**输出**：一段 JSON，同时写配置文件。成功时 `data` 的字段：

| 字段 | 类型 | 必有 | 含义 |
|---|---|---|---|
| `action` | string | 是 | `bound` / `reused` / `env` / `discovered` / `created`，即流程图里走的哪条路 |
| `base_token` | string | 是 | 多维表格的 token |
| `url` | string \| null | 是 | 多维表格链接；`--bind` 只传 token 且没有旧配置时为 `null`（见已知问题） |
| `open_id` | string | 是 | 当前登录用户的 open_id |
| `tables` | object | 是 | 表 key（`chats`、`digests`、`todos`、`runs`）到 table_id 的映射 |
| `config_path` | string | 是 | 配置文件的绝对路径 |
| `notes` | string[] | 否 | 提示信息，比如缺 `search:docs:read` 时没按名称找表格 |

例如本地已有配置时再跑一次：

```json
{
  "ok": true,
  "data": {
    "action": "reused",
    "base_token": "bascnAbCdEf123",
    "url": "https://example.feishu.cn/base/bascnAbCdEf123",
    "open_id": "ou_7d8a6e6ed2c3f0a1b2c3d4e5f6a7b8c9",
    "tables": {
      "chats": "tblK1a2b3c",
      "digests": "tblD4e5f6g",
      "todos": "tblT7h8i9j",
      "runs": "tblR0k1l2m"
    },
    "config_path": "/home/magic/.config/feishu-inbox/config.json"
  }
}
```

失败时统一是 `{"ok": false, "error": {"code", "message"}}`（`lib/cli.js` 把 `InboxError` 转成这个格式）。例如搜到两张同名表格：

```json
{
  "ok": false,
  "error": {
    "code": "ambiguous",
    "message": "找到 2 个名为「群消息助理」的多维表格，请让用户选一个后用 --bind 绑定：https://example.feishu.cn/base/bascnAbCdEf123、https://example.feishu.cn/base/bascnXyZ789"
  }
}
```

配置文件里比返回值多存了每列的字段 ID、`mapping` 和 `settings`（扫描参数），后续命令都靠它定位表和列。

## 分情况处理

**找表格**

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 用户指定 | 带 `--bind` | 直接用指定的表格 | `bound`，覆盖原配置 |
| 本地复用 | 配置文件里有 `base_token` | 用配置里的表格 | `reused` |
| 环境变量 | 没配置，有 `FEISHU_INBOX_BASE` | 用环境变量里的表格 | `env` |
| 搜到唯一一个 | 按名称搜到一个标题完全相同的 | 用它 | `discovered` |
| 搜到多个 | 标题完全相同的不止一个 | 不猜，报错 | `ambiguous`，错误信息里列出所有链接 |
| 都没有 | 以上都不满足 | 按模板新建 | `created` |
| 搜不了 | 缺 `search:docs:read` 权限 | 跳过搜索，当作没搜到 | 新建，`notes` 里提示"未按名称查找已有表格" |

**补齐表和列**

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 缺表 | 这张表没写 mapping，按模板表名也找不到 | 按模板新建这张表 | 继续 |
| mapping 指定的表不存在 | mapping 里写了表名但表格里没有 | 报错 | `config_incomplete` |
| 缺列 | 模板里的列在表里找不到 | 一次性补建缺的列，再查一遍确认 | 继续；补建后仍缺则 `config_incomplete` |
| 列类型不对 | 同名列类型和模板不同，比如「截止时间」是文本 | 报错，不改用户的列 | `config_incomplete` |
| mapping 指定的列不存在 | mapping 写了列名但表里没有 | 报错 | `config_incomplete` |

**异常**

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 本地配置的表格打不开 | `reused` 路线上 lark-cli 报错（表被删、没权限） | 报错，**不退回新建** | `config_incomplete`，提示用 `--bind` 换表或删配置重来 |
| 没登录 | lark-cli 没有用户身份 | 报错 | `auth_required`，提示 `lark-cli auth login` |
| 新建后拿不到 token | `+base-create` 返回里没有 `base_token` | 报错 | `lark_error` |

举例：用户换了台电脑，没有本地配置，也没设环境变量，飞书里有一张三个月前建的「群消息助理」。init 会搜到它，返回 `action: "discovered"`，如果那张表缺模板里的列（比如当时还没有「水位线(毫秒)」），会补建上，不会新建第二张表。

## 关键代码

找表格的顺序。注意 `reused` 只是读配置，真正能不能访问要到后面 `provision` 时才知道，所以访问失败的判断放在 `provision` 外面的 `catch` 里。

```js
// plugins/feishu-inbox/lib/commands/init.js
if (flags.bind) {
  action = 'bound';
  target = { bindTo: flags.bind };
} else if (existing?.base_token) {
  action = 'reused';
  target = { bindTo: existing.base_token, url: existing.url ?? null };
} else if (envBase) {
  action = 'env';
  target = { bindTo: envBase };
} else {
  const found = await discoverBase(ctx.run, name);
  // 多个同名 → ambiguous；一个 → discovered；没有 → created
}
```

列的匹配是纯函数，按列名对上模板，分出"对上的、缺的、类型冲突的、mapping 指错的"四类，补列和 `inspect` 命令都用它：

```js
// plugins/feishu-inbox/lib/provision.js
export function matchFields(templateFields, existing, fieldMap = {}) {
  // ...
  for (const [key, def] of Object.entries(templateFields)) {
    const name = fieldMap[key] ?? def.name;
    const found = byName.get(name);
    if (!found) (fieldMap[key] ? unknown : missing).push(key);
    else if (typeof found.type === 'string' && found.type !== def.type) {
      conflicts.push(`「${name}」应为 ${def.type}，实际是 ${found.type}`);
    } else fields[key] = found.id;
  }
  return { fields, missing, conflicts, unknown };
}
```

## 依赖与约束

- **lark-cli 用户身份**：所有调用都以用户身份执行，不用 bot。这是硬约束——助理要读用户所在的群，bot 不在这些群里。
- **`search:docs:read` 权限**：只有按名称搜表格时需要，缺了不报错，跳过搜索。
- **不调用 `+base-get`**：它要求额外的 `base:app:read` 权限，所以链接只从新建结果或 `--bind` 的入参里取。这是为少申请一个权限做的取舍，代价见下面的已知问题。
- **本地配置访问失败不退回新建**：这是刻意的设计，不是遗漏——退回新建会悄悄产生第二张表，用户的历史数据就"丢"了。

## 已知问题 / 未验证项

- 用 `--bind` 传 token（不是链接）且本地没有旧配置时，配置里的 `url` 是 `null`，后续给用户看的链接也是空的。原因是上面说的不调 `+base-get`。绕过办法：`--bind` 传完整链接。
- 按名称搜索用的是 `+title-resolve`，它是关键词搜索，代码只认去掉首尾空格后标题完全相同的结果；用户改过名的表（比如「群消息助理（旧）」）搜不到，会新建一张，需要用户自己用 `--bind` 指回去。
- 每次 init 都会把 4 张表的列重新查一遍，表多列多时要多次请求；目前只有 4 张表，没观察到问题，没做过大表格的耗时测试。
