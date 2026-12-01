# FootgunGuard · DSH plugin

FootgunGuard 把一份 80 条的 GuardList（已知 footgun：代码写法 + 交付物质量）做成 DeepSeek Harness 插件，分三层工作：

1. **技能层**：插件激活时把构建好的技能包（`skill/bundle/footgun-guard/`）注册进 `ctx.skills`。会话目录里会出现 `footgun-guard` 技能，模型按需加载；技能目录里自带检测器（`scripts/`），不依赖宿主安装 Node 包。
2. **反馈层**：监听 `tools/post-execute`，`write` / `edit` / `apply_patch` / `str_replace_editor` 成功后扫描目标文件，把发现折进 `additionalContexts`。永远非阻塞，也不改工具结果。
3. **门禁层（可选，默认关）**：`config.gate: true` 时监听 `tools/pre-execute`，对 `gateSeverity`（默认 `error`）级发现返回 `deny`。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖本插件的行即可（patch 会整体替换 `config`，所以要写全）：

```yaml
- id: footgun-guard
  name: dsh-footgun-guard
  config:
    gate: true
    gateSeverity: error
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `gate` | `false` | 是否在写入前拦截 error 级发现 |
| `gateSeverity` | `error` | 拦哪种严重度 |

## 诚实边界

- 自动检测只覆盖可判定的写法：80 条里 61 条（19 mechanical + 42 heuristic）；19 条 manual（12 条共通 + 7 条语言特有）只能人工判断，`detect` 的输出会明说这是不完全统计。
- 已知漏报：注释/字符串里的代码（被掩码）、宏展开、跨文件类型推断。
- 已知假阳性：`tier: heuristic` 的规则，宁可少报。
- 插件提供的是"把事实放到模型眼前"，不保证模型一定修。

## 命令

```bash
node src/cli.js detect .          # 扫当前目录，退出码 0/2/1
node src/cli.js doctor            # 规则完整性、技能包、安装状态
node src/cli.js context           # 常驻指令块（第①层）
```

安装：在 DSH 的 Plugins 页添加本目录（或 `plugin_manager` `install_bundle`，target 为本目录的绝对路径）。
