import test from "node:test"
import assert from "node:assert/strict"

import tui from "../src/tui.ts"
import { MARKER, PHASE_AWAITING_MODEL } from "../src/shared.ts"

const MODEL = { providerID: "test", id: "m", variant: "high" }

function harness(options = {}) {
  const handlers = new Map()
  const calls = []
  let pick
  let pendingSelect
  let holdSelect = false
  let failSwitch = false
  const sessions = {
    ses_child: { id: "ses_child", parentID: "ses_main", model: MODEL, metadata: { keep: 1 } },
  }
  const models = [
    { id: "m", providerID: "test", name: "Model M", enabled: true, variants: [{ id: "high" }, { id: "default" }] },
    { id: "n", providerID: "test", name: "Model N", enabled: true, variants: [] },
    { id: "off", providerID: "test", name: "Off", enabled: false, variants: [] },
    { id: "a", providerID: "other", name: "Model A", enabled: true, variants: [{ id: "low" }] },
  ]
  const providers = [
    { id: "test", name: "Test Provider" },
    { id: "other", name: "Other" },
  ]
  const ctx = {
    options: options.options ?? {},
    location: { directory: "/dir" },
    data: {
      on(type, handler) {
        handlers.set(type, [...(handlers.get(type) ?? []), handler])
        return () => handlers.set(type, (handlers.get(type) ?? []).filter((item) => item !== handler))
      },
      location: {
        model: {
          async sync() {
            calls.push(["model.sync"])
          },
          list() {
            return models
          },
        },
        provider: {
          async sync() {},
          list() {
            return providers
          },
        },
      },
      session: {
        get(id) {
          return sessions[id]
        },
        form: {
          invalidate(id) {
            calls.push(["form.invalidate", id])
          },
          async sync(id) {
            calls.push(["form.sync", id])
          },
        },
      },
    },
    client: {
      session: {
        async switchModel(input) {
          calls.push(["switchModel", input])
          if (failSwitch) throw new Error("no such model")
        },
        async update(input) {
          calls.push(["update", input])
        },
      },
    },
    ui: {
      dialog: {
        async select(dialogOptions) {
          calls.push(["select", dialogOptions])
          if (holdSelect) return await new Promise((resolve) => (pendingSelect = resolve))
          return pick
        },
        clear() {
          calls.push(["clear"])
          const resolve = pendingSelect
          pendingSelect = undefined
          resolve?.(undefined)
        },
      },
      toast: {
        show(toast) {
          calls.push(["toast", toast])
        },
      },
    },
  }
  return {
    ctx,
    calls,
    fire(type, data) {
      for (const handler of handlers.get(type) ?? []) handler({ type, data })
    },
    handlerCount(type) {
      return (handlers.get(type) ?? []).length
    },
    pick(value) {
      pick = value
    },
    holdSelect() {
      holdSelect = true
    },
    resolveSelect(value) {
      const resolve = pendingSelect
      pendingSelect = undefined
      resolve?.(value)
    },
    failSwitch() {
      failSwitch = true
    },
    async setup() {
      return tui.setup(ctx)
    },
    of(type) {
      return calls.filter((call) => call[0] === type)
    },
  }
}

const ours = (id, sessionID = "ses_child") => ({
  form: { id, sessionID, title: "t", metadata: { [MARKER]: { kind: "session-aborted", phase: PHASE_AWAITING_MODEL } }, fields: [] },
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

test("the module is a TUI plugin definition without runtime imports", () => {
  assert.equal(typeof tui, "object")
  assert.equal(tui.id, "abort-confirm")
  assert.equal(typeof tui.setup, "function")
})

test("registers the three form listeners and unsubscribes on cleanup", async () => {
  const h = harness()
  const cleanup = await h.setup()
  assert.equal(h.handlerCount("form.created"), 1)
  assert.equal(h.handlerCount("form.replied"), 1)
  assert.equal(h.handlerCount("form.cancelled"), 1)
  await cleanup()
  assert.equal(h.handlerCount("form.created"), 0)
  assert.equal(h.handlerCount("form.replied"), 0)
  assert.equal(h.handlerCount("form.cancelled"), 0)
})

test("a disabled plugin registers nothing", async () => {
  const h = harness({ options: { enabled: false } })
  const cleanup = await h.setup()
  assert.equal(h.handlerCount("form.created"), 0)
  assert.equal(cleanup, undefined)
})

test("opens OpenCode's select over OpenCode's models and switches the session", async () => {
  const h = harness()
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.pick("other/a#low")
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()

  assert.equal(h.of("select").length, 1)
  const dialog = h.of("select")[0][1]
  assert.equal(dialog.title, "Switch model to continue")
  assert.equal(dialog.placeholder, "Search models")
  assert.equal(dialog.current, "test/m#high")
  assert.deepEqual(
    dialog.options.map((option) => option.value),
    ["other/a", "other/a#low", "test/m", "test/n"],
    "the variant in use and disabled models are left out; the default variant stays selectable"
  )
  assert.deepEqual(dialog.options[0], { title: "Model A", value: "other/a", description: "other/a", category: "Other" })
  assert.deepEqual(dialog.options[1], {
    title: "Model A — low",
    value: "other/a#low",
    description: "other/a",
    category: "Other",
  })
  assert.deepEqual(dialog.options[3], { title: "Model N", value: "test/n", description: "test/n", category: "Test Provider" })
  assert.deepEqual(dialog.search("pro", dialog.options).map((option) => option.value), ["test/m", "test/n"])
  assert.deepEqual(dialog.search("  ", dialog.options), dialog.options)

  assert.deepEqual(h.of("switchModel"), [["switchModel", { sessionID: "ses_child", model: { providerID: "other", id: "a", variant: "low" } }]])
  assert.deepEqual(h.of("update"), [["update", { sessionID: "ses_child", metadata: { keep: 1, [MARKER]: { decision: "continue" } } }]])
  assert.equal(h.of("toast")[0][1].variant, "success")
  assert.match(h.of("toast")[0][1].message, /other\/a#low/)
})

test("a dismissed picker continues on the current model", async () => {
  const h = harness()
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.pick(undefined)
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("switchModel").length, 0)
  assert.deepEqual(h.of("update")[0][1].metadata, { keep: 1, [MARKER]: { decision: "continue" } })
  assert.equal(h.of("toast")[0][1].variant, "info")
})

test("a failed switch reports the error and leaves the session waiting", async () => {
  const h = harness()
  await h.setup()
  h.failSwitch()
  h.fire("form.created", ours("frm_1"))
  h.pick("test/n")
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("update").length, 0)
  assert.equal(h.of("toast")[0][1].variant, "error")
  assert.match(h.of("toast")[0][1].message, /no such model/)
})

test("variants can be left out of the list", async () => {
  const h = harness({ options: { includeVariants: false } })
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.pick("other/a")
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  const dialog = h.of("select")[0][1]
  assert.deepEqual(dialog.options.map((option) => option.value), ["other/a", "test/m", "test/n"])
  assert.deepEqual(h.of("switchModel")[0][1].model, { providerID: "other", id: "a" })
})

test("other actions, other forms and unknown forms do not open the picker", async () => {
  const h = harness()
  await h.setup()
  h.fire("form.created", { form: { id: "frm_q", sessionID: "ses_child", metadata: { kind: "question" }, fields: [] } })
  h.fire("form.replied", { id: "frm_q", sessionID: "ses_child", answer: { action: "continue-model" } })
  h.fire("form.created", ours("frm_1"))
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue" } })
  h.fire("form.replied", { id: "frm_unknown", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("select").length, 0)
})

test("a cancelled form is forgotten", async () => {
  const h = harness()
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.fire("form.cancelled", { id: "frm_1", sessionID: "ses_child" })
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("select").length, 0)
})

test("a session without metadata gets a clean signal", async () => {
  const h = harness()
  await h.setup()
  h.ctx.data.session.get = () => ({ id: "ses_child", model: MODEL })
  h.fire("form.created", ours("frm_1"))
  h.pick(undefined)
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.deepEqual(h.of("update")[0][1].metadata, { [MARKER]: { decision: "continue" } })
})

test("a plugin form is synced into the TUI store when it is created", async () => {
  const h = harness()
  await h.setup()
  h.fire("form.created", ours("frm_1", "ses_main"))
  h.fire("form.created", ours("frm_global", "global"))
  h.fire("form.created", { form: { id: "frm_q", sessionID: "ses_main", metadata: { kind: "question" }, fields: [] } })
  await settle()
  assert.deepEqual(h.of("form.invalidate"), [["form.invalidate", "ses_main"]])
  assert.deepEqual(h.of("form.sync"), [["form.sync", "ses_main"]])
})

test("a form synced into the TUI store is recognised when it is replied to", async () => {
  const h = harness()
  h.ctx.data.session.form.sync = async (id) => {
    h.calls.push(["form.sync", id])
  }
  await h.setup()
  h.fire("form.created", ours("frm_1", "ses_main"))
  h.pick("test/n")
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_main", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("select").length, 1)
  assert.deepEqual(h.of("switchModel"), [["switchModel", { sessionID: "ses_main", model: { providerID: "test", id: "n" } }]])
})

test("a form sync failure is ignored", async () => {
  const h = harness()
  h.ctx.data.session.form.sync = async () => {
    throw new Error("offline")
  }
  await h.setup()
  h.fire("form.created", ours("frm_1", "ses_main"))
  await settle()
  assert.equal(h.handlerCount("form.created"), 1)
})

test("zh-CN labels reach the picker", async () => {
  const h = harness({ options: { language: "zh-CN" } })
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.pick("test/n")
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("select")[0][1].title, "切换模型以继续")
})

test("another window's model choice closes this picker without deciding anything", async () => {
  const h = harness()
  await h.setup()
  h.holdSelect()
  h.fire("form.created", ours("frm_1"))
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  assert.equal(h.of("select").length, 1)
  h.fire("session.model.selected", { sessionID: "ses_child", model: { providerID: "test", id: "n" } })
  await settle()
  assert.equal(h.of("clear").length, 1)
  assert.equal(h.of("switchModel").length, 0)
  assert.equal(h.of("update").length, 0)
  assert.equal(h.of("toast").length, 0)
})

test("another window's picker decision closes this picker without deciding anything", async () => {
  const h = harness()
  await h.setup()
  h.holdSelect()
  h.fire("form.created", ours("frm_1"))
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  h.fire("session.metadata.updated", {
    sessionID: "ses_child",
    metadata: { [MARKER]: { decision: "continue" } },
  })
  await settle()
  assert.equal(h.of("clear").length, 1)
  assert.equal(h.of("switchModel").length, 0)
  assert.equal(h.of("update").length, 0)
  assert.equal(h.of("toast").length, 0)
})

test("the session moving on closes an open picker without deciding anything", async () => {
  for (const [type, data] of [
    ["session.retry.scheduled", { sessionID: "ses_child", attempt: 3, at: 1 }],
    ["session.step.started", { sessionID: "ses_child", model: MODEL }],
    ["session.execution.started", { sessionID: "ses_child" }],
    ["session.execution.failed", { sessionID: "ses_child", error: { type: "provider.internal", message: "x" } }],
    ["session.execution.interrupted", { sessionID: "ses_child", reason: "user" }],
    ["session.execution.succeeded", { sessionID: "ses_child" }],
    ["session.deleted", { sessionID: "ses_child" }],
    ["session.inbox.enqueued", { sessionID: "ses_child", inboxID: "msg_1", item: { type: "user", payload: { text: "x" } } }],
  ]) {
    const h = harness()
    await h.setup()
    h.holdSelect()
    h.fire("form.created", ours("frm_1"))
    h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
    await settle()
    assert.equal(h.of("select").length, 1, type)
    h.fire(type, data)
    await settle()
    assert.equal(h.of("clear").length, 1, type)
    assert.equal(h.of("switchModel").length, 0, type)
    assert.equal(h.of("update").length, 0, type)
    assert.equal(h.of("toast").length, 0, type)
  }
})

test("a picker whose session moved on while loading models never opens", async () => {
  const h = harness()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  h.ctx.data.location.model.sync = async () => {
    await gate
  }
  await h.setup()
  h.fire("form.created", ours("frm_1"))
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  h.fire("session.execution.started", { sessionID: "ses_child" })
  release()
  await settle()
  assert.equal(h.of("select").length, 0)
  assert.equal(h.of("update").length, 0)
  assert.equal(h.of("switchModel").length, 0)
})

test("a picker the user dismisses still continues on the current model", async () => {
  const h = harness()
  await h.setup()
  h.holdSelect()
  h.fire("form.created", ours("frm_1"))
  h.fire("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  await settle()
  h.resolveSelect(undefined)
  await settle()
  assert.equal(h.of("clear").length, 0)
  assert.equal(h.of("update").length, 1)
  assert.deepEqual(h.of("update")[0][1].metadata, { keep: 1, [MARKER]: { decision: "continue" } })
})
