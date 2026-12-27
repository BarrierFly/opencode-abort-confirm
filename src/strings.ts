/**
 * User-facing strings. The dialog labels, the notes the plugin injects into a
 * model's context and the TUI model picker are available in English and
 * Simplified Chinese.
 */

import type { Language } from "./config.ts"
import { formatModelRef } from "./model.ts"

export interface Strings {
  /** Title of the dialog. */
  formTitle: string
  /** Label for the failing session in the dialog message. */
  mainAgent: string
  subagent: string
  /** Prefix of the error summary in the dialog message. */
  errorLabel: string
  modelLabel: string
  /** Title of the action field. */
  actionTitle: string
  continueLabel: string
  /** `model` is `provider/model` of the model that failed. */
  continueDescription: (model: string) => string
  continueModelLabel: string
  /** Shown under "continue with another model"; explains the picker that follows. */
  continueModelDescription: string
  stopLabel: string
  stopDescriptionMain: string
  stopDescriptionChild: string
  /** Title of the subagent-only field choosing between return and no return. */
  stopModeTitle: string
  returnLabel: string
  returnDescription: string
  noreturnLabel: string
  noreturnDescription: string
  /**
   * Replaces a subagent report in the parent's context for the step the
   * report itself triggers, so the parent does not act on it yet.
   */
  placeholder: string
  /** Description of the synthetic message that re-runs a failed step. */
  triggerDescription: string
  /** Cancellation note left when the plugin closes its own dialog. */
  cancelledMessage: string
  /** TUI model picker. */
  pickerTitle: string
  pickerPlaceholder: string
  pickerCancelled: string
  pickerSwitched: (model: string) => string
}

const en: Strings = {
  formTitle: "Session aborted: continue or stop?",
  mainAgent: "Main agent",
  subagent: "Subagent",
  errorLabel: "Error",
  modelLabel: "Model",
  actionTitle: "What should happen with this session?",
  continueLabel: "Continue with the original model",
  continueDescription: (model) => `Retry the failed step as-is on ${model}: same messages, tools and system prompt.`,
  continueModelLabel: "Continue with another model",
  continueModelDescription:
    "After you submit, OpenCode's model picker opens for this session. The failed step is retried as-is once the model is switched.",
  stopLabel: "Stop the session",
  stopDescriptionMain: "Let the session end with the error, as OpenCode would without this plugin.",
  stopDescriptionChild: "End the subagent with the error. Choose below whether it reports back to its parent.",
  stopModeTitle: "Report back to the parent session?",
  returnLabel: "Return normally (wakes the main agent)",
  returnDescription: "Deliver the failure to the parent as OpenCode normally does.",
  noreturnLabel: "No return (does not wake the main agent)",
  noreturnDescription:
    "Keep the failure report in the parent's history but set it aside; the parent sees it on its next run, not now.",
  placeholder:
    "A background result for this session was set aside by the user: do not act on it or redo the work it stands for. It is not new input. Carry on only with work of your own that is still pending; if none is, end your turn briefly, without using tools.",
  triggerDescription: "abort-confirm: resuming the failed step",
  cancelledMessage: "abort-confirm: the dialog is no longer needed",
  pickerTitle: "Switch model to continue",
  pickerPlaceholder: "Search models",
  pickerCancelled: "No model selected. The session stays paused; switch its model with /model to continue.",
  pickerSwitched: (model) => `Switched to ${model}; resuming.`,
}

const zhCN: Strings = {
  formTitle: "会话异常中止：继续还是停止？",
  mainAgent: "主代理",
  subagent: "子代理",
  errorLabel: "错误",
  modelLabel: "模型",
  actionTitle: "这个会话接下来怎么处理？",
  continueLabel: "以原模型继续",
  continueDescription: (model) => `在 ${model} 上原样重跑失败的这一步：同样的消息、工具和系统提示。`,
  continueModelLabel: "以指定模型继续",
  continueModelDescription: "提交后会为该会话打开 OpenCode 的模型选择器；切换模型后立即原样重跑失败的这一步。",
  stopLabel: "停止会话",
  stopDescriptionMain: "让会话以错误结束，与未安装本插件时一致。",
  stopDescriptionChild: "让子代理以错误结束。是否向主代理返回请在下面选择。",
  stopModeTitle: "是否返回主代理会话？",
  returnLabel: "正常返回（会唤醒主代理）",
  returnDescription: "按 OpenCode 原本的方式把失败报告给主代理。",
  noreturnLabel: "不返回（不唤醒主代理）",
  noreturnDescription: "失败报告照常写入主代理的历史但暂不处理；主代理下次运行时才会看到，现在不会。",
  placeholder:
    "本会话的一条后台结果已被用户搁置：不要处理它，也不要重做它所对应的工作。它不是新的输入。只继续你自己尚未完成的工作；若没有，请简短地结束本轮，不要调用工具。",
  triggerDescription: "abort-confirm：重新运行失败的那一步",
  cancelledMessage: "abort-confirm：对话框已不需要",
  pickerTitle: "切换模型以继续",
  pickerPlaceholder: "搜索模型",
  pickerCancelled: "未选择模型。会话保持暂停；可用 /model 为该会话切换模型后自动继续。",
  pickerSwitched: (model) => `已切换到 ${model}，继续执行。`,
}

const TABLE: Record<Language, Strings> = { en, "zh-CN": zhCN }

export function strings(language: Language): Strings {
  return TABLE[language] ?? en
}

/** `provider/model` or `provider/model#variant`. */
export { formatModelRef }
