# FootgunGuard 架构

这份文档把"四层"落到具体文件上，并写清每层**保证什么、不保证什么**。分层是照搬 Impeccable 的做法：一个检测器 + 一堆提示词不叫架构，真正的架构是知道"哪一层能给出什么强度的保证"。

## 为什么必须分层

GuardList 那 80 条不是一个难度等级的问题。它们在"能不能从文本判定"这条轴上分布得很开：

| 类型 | 例子 | 判定所需信息 | 能给的保证 |
|---|---|---|---|
| 写法即可判定 | `strcpy(`、`a == b` 比 String、`defer` 在循环里 | 只看这一行 | 确定性：同输入同输出 |
| 需要少量结构 | `sizeof(arr)` 且 `arr` 是参数、闭包捕获循环变量 | 看一段上下文 | 启发式：基本准，边界有假阳性 |
| 需要数据流 | 有符号溢出被优化掉、use-after-free 跨函数 | 跨函数/跨文件的数据流 | 做不了（本工具不做数据流） |
| 需要意图 | 幻觉 API、伪防御、边界省略、测试同源、交付物质量 | 需求、真实 API、注释意图、任务目标与汇报 | 人的判断 |

把第三、四类硬拗成正则，得到的是"看起来很全面、实际在制造噪音"的检测器——这是最容易犯的错，也是本项目的核心设计约束：**宁可明说做不到，不要假装做到了。**

需求文本见 `GuardList_cn.txt` / `GuardList_en.txt`（两版同构，由 `tests/guardlist.test.js` 强制）。`src/rules/` 的每条规则用 ID 与需求条目一一对应。

## ① 指令层：`skill/` + `ctx.skills.register()`

**文件**：`skill/SKILL.md`（模板，路由与总律）、`skill/reference/common.md`（12 条不可判定项的判据与反例：4 条代码判据 + 8 条交付物判据）、`skill/reference/<lang>.md`（每语言条目，由 `scripts/gen-docs.mjs` 从注册表生成）、`skill/reference/review.md`（审 diff 的流程）、`skill/reference/audit.md`（读陌生项目的流程）。

**打包**：`scripts/build.mjs` 把模板渲染成 `skill/bundle/footgun-guard/`——SKILL.md（frontmatter 只剩 `name`/`description`）、`reference/`、以及来自 `src/` 的自包含 `scripts/`。插件启动时读这个目录，用 `ctx.skills.register()` 注册一个 in-memory 技能：

```js
ctx.inject(['skills'], (skillsCtx) => {
  skillsCtx.effect(() => skillsCtx.skills.register({
    name: 'footgun-guard',
    description, // 来自 bundle SKILL.md 的 frontmatter
    content,     // 渲染后的正文
    path: SKILL_FILE,
    resourceBase: { kind: 'directory', path: SKILL_BUNDLE }, // 模型据此解析 reference/ 与 scripts/
    source: 'bundled',
  }))
})
```

**保证**：模型能按需加载完整 playbook，且 `resourceBase` 让技能目录里的 `reference/`、`scripts/` 可被解析到；技能一旦注册，与用户/项目级同名技能按 DSH 的优先级规则合并（项目级可覆盖）。
**不保证**：模型一定遵守。这是提示词，不是机制。它靠三件事提高命中率——条目写成可判定的祈使句、每条都给出"发生什么/怎么修"、以及接在自检顺序里（回答前跑一遍八问）。

**关键设计**：文档从规则注册表生成，散文和规则不会漂移。手写的只有真正需要判断的部分（`common.md`、`review.md`、`audit.md`）。

## ② 测量层：`src/` + `src/rules/`

**文件**：`src/engine/{mask,context,lang,scan}.js`、`src/rules/{common,c,cpp,csharp,java,javascript,python,go,rust}.js`、`src/registry.js`。

**保证**：`tier: mechanical|heuristic` 的规则会被执行，产出 `{rule, file, line, severity, title, fix, ref, snippet}`。同一输入永远同一输出，无网络、无 LLM、无 AST。当前 80 条里 **19 mechanical + 42 heuristic = 61 条**可自动检测。
**不保证**：`tier: manual` 的 19 条（注册表拒绝给它们写 `detect`，见 `tests/registry.test.js`）；掩码掉的注释与字符串；宏展开；跨文件类型推断。

**流水线**

```
walk → 语言判定 → mask（注释/字符串置空，长度与换行不变）
     → 逐条规则 detect(ctx) → 收集 → 按文件/行排序
```

**掩码器是精度的基础**：所有规则只看 `ctx.masked`，只有渲染 snippet 时看 `ctx.lines`。这样注释里的 `strcpy` 示例不会误报，而 `printf("%d", sizeof(x))` 这类需要读字符串内容的地方，规则显式回到原文（见 `c-sizeof-printf`）。

JS 还额外掩码正则字面量：用"前一个非空白字符"判断 `/` 是正则开始还是除号，判错时宁可漏报也不误报。这不是设计时就想到的——是第一次跑 `detect src` 自扫时，`js-loose-equality` 在规则文件自己的正则 `/==/` 上误报 12 次才暴露的，现在有回归测试 `mask blanks js regex literals`。

**假阳性的处理原则**：good fixture 必须零发现。任何一条规则在干净代码上误报，就是 bug，见 `tests/fixtures.test.js`。

## ③ 反馈层：`index.js` 的 `tools/post-execute`

**文件**：`index.js`（插件入口）、`src/commands/hook.js`（把发现渲染成给模型的文本）。

**保证**：编辑类工具（`write` / `edit` / `apply_patch` / `str_replace_editor`）成功后，发现被折进 `additionalContexts`；永远退出 0、永远不改变工具调用结果。
**不保证**：模型会修。这一层是"把事实放到模型眼前"，不是强制。

**机制**：`tools/post-execute` 是 waterfall，签名 `(exec, result, next)`——**先 `await next()`**，再把消息折进返回值。异常会被隔离，不会打断工具调用。检测器解析顺序：`$FOOTGUN_GUARD_BIN` → `<package>/src/cli.js` → `<package>/skill/bundle/footgun-guard/scripts/cli.js`；三者都没有时往 stderr 报一次明确错误，然后什么也不做——宁可吵，不要静默。

## ④ 门禁层：`index.js` 的 `tools/pre-execute` + CI

**保证**：`gate: true` 时，`tools/pre-execute` 对 error 级发现返回 `{ kind:'deny', reason, info }`，真的能拦住写入；`footgun detect` 的退出码 `2`（有发现）在 CI 里能拦住合并；`--sarif` 能被 GitHub code scanning 消费并留在 PR 上。
**不保证**：本地默认不会拦你——门禁默认关闭，理由：让 agent 无法完成合法修改，比漏报一次更糟。

**为什么默认不拦**：Impeccable 的经验同样适用——确定性检测器只能看见"写法"，看不见"意图"。一个 `strcpy` 在已经校验过长度的封装里是安全的；一个 `==` 在比较枚举/`null` 时是对的。门禁放在"合并前"，那里有人的判断在回路里；交互式拦截没有。

## 数据流

```
用户/agent 写代码
   ├─ ① 写之前：会话里的 skill 提供规避规则（ctx.skills.register）
   ├─ ③ 写之后：tools/post-execute 扫描 → 发现 → 回到上下文
   ├─ ② 随时：footgun detect 产出确定性发现
   └─ ④ 合并前：CI 退出码 2 → 阻断/标注
```

## 扩展一条规则

1. 定 `tier`：能只读文本判定的才写 `detect`；否则 `manual` + 写进 `common.md` 的判据。
2. 写 `detect(ctx)`，只用 `ctx.masked`/`ctx.maskedLines` 判定。
3. 在 `fixtures/<lang>/bad.*` 埋正例、在 `good.*` 确认不误报。
4. 跑 `node scripts/test.mjs`、`node scripts/gen-docs.mjs`、`node scripts/build.mjs`。

注册表会在加载时校验：`manual` 带 `detect`、非 `manual` 没 `detect`、id 重复、字段缺失，都会直接抛错——规则表的自洽性不靠人记。

## 插件契约（DSH）

- **Manifest**：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`；`exports` 暴露 `./locale/*.json` 与 `./icon`；`files` 覆盖运行所需文件（本地 link 安装时 `files` 不做过滤，但仍保持完整）。
- **入口**：`index.js` 导出 `name`、`inject`（`['tools']`）、`apply(ctx, config)`；技能通过 `ctx.inject(['skills'], …)` 惰性注册，宿主没有 skills 服务时只影响技能层，hook 照常工作。
- **配置**：`config.gate`、`config.gateSeverity`，由 `cordis.patch.yml` 提供默认值。
- **可验证**：`tests/dsh-plugin.test.js`（用假 ctx 验证注册与事件契约）、`tests/dsh-bundle.test.js`（单独拷走的 bundle 仍能找到引擎；缺引擎时必须报警而不是静默）。
