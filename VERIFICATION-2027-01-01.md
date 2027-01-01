# A / B / D 修复与 fallback 联动验证

本次范围是工作区《插件待修改清单-2027-01-01.md》的 A、B、D。不增加按重试次数提前询问的替代配置，不引入 C 的 claim 宽限等待，不修改 model-fallback 或全局配置；E、F 不在本次范围内。

## 行为约束

- retry hook 只在传入的 `decision.retry === false` 时询问。尝试次数不参与判断；原生重试继续时，插件不读取会话、不建表单，也不改重试决定。
- 子代理报告被搁置后，替代消息的 `content` 是 `[{ type: "text", text: placeholder }]`，可按 OpenCode 的 part 数组契约处理。
- TUI 收到本插件表单的取消或答复事件后，需要使表单集合失效并从服务器重新同步，而不只是删除本插件自己的 ID 记录。

## D 的版本核对

本机安装的 CLI 与插件依赖均为 OpenCode 2.6.7。只读检查 CLI 内嵌实现后发现：这版宿主会直接处理无 location 的 `form.replied` / `form.cancelled`，按 sessionID/id 移除非 global 表单。因此，原清单中“结束事件一概被忽略”的根因判断不适用于这版宿主，不能将显式刷新补丁等同于已查明线上僵尸表单的唯一根因。

补丁在创建、答复、取消时显式同步，作为反向对账保障；若 TUI 未见过创建事件，还会按结束事件的 sessionID/id 与缓存表单的插件 metadata 识别既有表单。继续选模型、无关表单和 global 表单的原有行为保持不变。

从本机二进制提取的真实 `form.sync` 和缓存函数已做内存探针验证，网络与底层 store 依赖使用替身：sync 会用服务端 pending 列表对账并删除已结束条目；刷新过程中 invalidate 后的下一次刷新会排在旧请求之后，旧快照不会成为最终结果；没有 created 事件的既有表单也能反向刷新。这是实际同步函数级验证，不是终端渲染验收。

## 顺序与并发

以下结论针对 `model-fallback` 在前、`abort-confirm` 在后的配置：

1. **原生重试继续**：两个插件都不抢先挂起，attempt 的值不构成弹窗条件。
2. **retry hook 中回退成功**：model-fallback 将共享事件改成 `retry:true` 后，下游 abort-confirm 直接返回。
3. **执行失败后的 reactive 回退**：两个插件各自订阅事件，配置顺序不使事件处理串行化。已有 fresh switching claim 时询问隐藏等待；若表单先出现，后续 switching claim、模型切换、新执行/步骤事件可取消服务端表单，TUI 再反向同步移除它。

第 3 条允许先出现再撤销的短暂表单；不是“从来不出现”的保证，也没有毫秒级上界。显示持续时间受 fallback 处理、事件传递、表单取消和 TUI 同步所需时间影响。

## 可重复的跨仓库回归

在本仓库 PowerShell 中运行：

```powershell
$env:MODEL_FALLBACK_ENTRY = 'D:\workspaces\opencode\model fallback\opencode-model-fallback-purposeless\src\index.ts'
npm run test:interop
```

`scripts/fallback-interop.mjs` 加载两个插件的真实 server 入口及 abort-confirm 的真实 TUI 入口；OpenCode API、事件总线与 TUI store 使用测试替身，不调用线上模型，不改生产会话。覆盖：

- attempt 2、10、11、12、999、MAX_SAFE_INTEGER 时继续原生重试；
- 放弃原生重试后，前置插件直接回退且不建表单；
- 已有 switching claim 的 reactive 回退；
- 链已耗尽时仍可询问，答复后刷新 TUI 表单；
- 故意延迟 fallback，让表单先出现，再由 fallback 接管并取消；
- 接管发生在 `form.create` 尚未返回时；
- claim 写入失败时，由模型/新执行事件撤销表单。

首轮基线已在“宿主忽略无 location 结束事件”的测试替身中复现同步缺口：服务端取消成功，三个延迟接管场景均因 TUI 未做反向同步而失败。补丁后六项全部通过。此基线不证明本机宿主也忽略结束事件。

## 本次最终检查

- TypeScript 类型检查：通过。
- 全量单元测试：160/160 通过。
- 两个插件真实入口的联动回归：6/6 通过。
- 真实宿主同步函数与缓存函数内存探针：取消、答复、旧快照并发和既有表单场景通过。
- 真实终端渲染器端到端验收：未执行。

## 验证边界

跨插件回归不等于真实终端渲染验收。真实 TUI 的 store 对账、事件丢失、API 失败或请求永久不返回，不能由测试替身证明正确。因此不能仅凭配置顺序承诺在所有运行异常下都不会残留弹窗。

真实终端验收应在加载新版 TUI 插件后，观察一张已显示的本插件表单：服务器取消它时，终端应无需切换会话或重新打开会话就移除它；还应覆盖 TUI 后连接、created 同步尚未完成即取消，以及多窗口答复。若服务器表单已取消但终端仍显示，应继续检查宿主 form store 的同步/替换语义，不应归因于 fallback 链配置。
