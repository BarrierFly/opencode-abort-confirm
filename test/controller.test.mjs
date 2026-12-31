import test from "node:test"
import assert from "node:assert/strict"

import { createController, normalizeDirectory } from "../src/controller.ts"
import { CLAIM_TTL_MS } from "../src/constants.ts"
import { resolveConfig } from "../src/config.ts"
import { MARKER, MODEL_FALLBACK_KEY, PHASE_AWAITING_MODEL, PHASE_PARKED, TRIGGER_TEXT } from "../src/shared.ts"
import { strings } from "../src/strings.ts"

const ERROR = { type: "provider.internal", message: "boom", status: 500 }
const MODEL = { providerID: "test", id: "m" }

function harness(t, options = {}) {
  const calls = []
  const logs = []
  const sessions = {
    ses_main: { id: "ses_main", agent: "build", model: MODEL, title: "Main", metadata: {} },
    ses_child: { id: "ses_child", parentID: "ses_main", agent: "general", model: MODEL, title: "Child", metadata: {} },
    ses_other: { id: "ses_other", agent: "build", title: "Other", metadata: {} },
  }
  const forms = new Map()
  let seq = 0
  const session = {
    async get({ sessionID }) {
      calls.push(["get", sessionID])
      const found = sessions[sessionID]
      if (!found) throw new Error(`missing ${sessionID}`)
      return structuredClone(found)
    },
    async update(input) {
      calls.push(["update", input.sessionID, input.metadata])
      sessions[input.sessionID].metadata = input.metadata
    },
    async synthetic(input) {
      calls.push(["synthetic", input.sessionID, input])
      return { id: `msg_${calls.length}` }
    },
    form: {
      async create(input) {
        const id = `frm_${++seq}`
        forms.set(id, { id, sessionID: input.sessionID, state: { status: "pending" }, input })
        calls.push(["form.create", input.sessionID, id])
        return { id, sessionID: input.sessionID, title: input.title, metadata: input.metadata, fields: input.fields }
      },
      async get({ formID }) {
        const form = forms.get(formID)
        if (!form) throw new Error("missing form")
        return { id: formID, sessionID: form.sessionID, state: form.state }
      },
      async cancel({ formID }) {
        calls.push(["form.cancel", formID])
        const form = forms.get(formID)
        if (form && form.state.status === "pending") form.state = { status: "cancelled" }
      },
    },
  }
  const controller = createController({
    config: { ...resolveConfig({}).config, ...(options.config ?? {}) },
    strings: strings(options.language ?? "en"),
    session,
    directory: options.directory ?? "/dir",
    log: (message) => logs.push(message),
    pollMs: 5,
    ...(options.now ? { now: options.now } : {}),
  })
  // A dialog left open keeps polling, as it does in production; stop it when the test ends.
  if (t) t.after(() => controller.dispose())
  return {
    controller,
    session,
    calls,
    logs,
    sessions,
    forms,
    pendingForm(sessionID) {
      return [...forms.values()].find((form) => form.sessionID === sessionID && form.state.status === "pending")
    },
    reply(formID, answer) {
      const form = forms.get(formID)
      form.state = { status: "answered", answer }
      return controller.handleEvent({ type: "form.replied", data: { id: formID, sessionID: form.sessionID, answer } })
    },
    dismiss(formID) {
      const form = forms.get(formID)
      form.state = { status: "cancelled" }
      return controller.handleEvent({ type: "form.cancelled", data: { id: formID, sessionID: form.sessionID } })
    },
    event(type, data, extra = {}) {
      return controller.handleEvent({ type, data, location: { directory: options.directory ?? "/dir" }, ...extra })
    },
    async until(check, label = "condition", timeout = 2_000) {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const value = check()
        if (value) return value
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      throw new Error(`timed out: ${label}`)
    },
    of(type) {
      return calls.filter((call) => call[0] === type)
    },
  }
}

function retryEvent(sessionID, overrides = {}) {
  return { sessionID, agent: "build", model: MODEL, error: ERROR, attempt: 2, decision: { retry: false }, ...overrides }
}

/** The failure report OpenCode delivers to the parent when a subagent ends with an error. */
const REPORT = {
  id: "msg_report",
  role: "user",
  content: '<background-result kind="subagent" sessionID="ses_child" state="error">boom</background-result>',
  metadata: { source: "subagent", childID: "ses_child", agent: "general", state: "error" },
}

// ---------------------------------------------------------------------------
// Retry hook
// ---------------------------------------------------------------------------

test("leaves OpenCode to its retries while it still retries and the attempt is not the last", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main", { attempt: 3, decision: { retry: true, delay: 2_000 } })
  await h.controller.handleRetry(event)
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(event.decision, { retry: true, delay: 2_000 })
  assert.deepEqual(h.controller.pending(), [])
})

test("holds when OpenCode gives up and retries as-is on continue", async (t) => {
  const h = harness(t)
  // A non-retryable error: OpenCode decided not to try again.
  const event = retryEvent("ses_main", { attempt: 2 })
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(form.input.title, strings("en").formTitle)
  assert.equal(form.input.metadata[MARKER].child, false)
  assert.equal(form.input.fields.length, 1)
  assert.match(form.input.metadata.message, /provider\.internal · HTTP 500: boom\nMain · Main agent · build · Model test\/m/)
  let settled = false
  void pending.then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false, "the hook must stay pending until the user answers")

  await h.reply(form.id, { action: "continue" })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.controller.state.released.has("ses_main"), false)
})

test("holds on the last attempt OpenCode still schedules, once per execution", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main", { attempt: 11, decision: { retry: true, delay: 10_000 } })
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })

  // A later failure of the same execution has no last attempt left to hold on.
  const again = retryEvent("ses_main", { attempt: 12, decision: { retry: true, delay: 30_000 } })
  await h.controller.handleRetry(again)
  assert.deepEqual(again.decision, { retry: true, delay: 30_000 })
  assert.equal(h.of("form.create").length, 1)

  // A new execution starts with a fresh allowance.
  await h.event("session.execution.started", { sessionID: "ses_main" })
  const third = retryEvent("ses_main", { attempt: 11, decision: { retry: true, delay: 10_000 } })
  const pending3 = h.controller.handleRetry(third)
  const form3 = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form3.id, { action: "continue" })
  await pending3
  assert.deepEqual(third.decision, { retry: true, delay: 0 })
  assert.equal(h.of("form.create").length, 2)
})

test("gives up on the model of a main agent when the user stops", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "stop" })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.released.has("ses_main"), true)
  assert.equal(h.controller.state.deferred.has("ses_main"), false)

  // The failure that follows is the one the user chose: no second dialog.
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 1)
  assert.equal(h.controller.state.released.has("ses_main"), false)
})

test("a subagent that stops reports as usual", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  // One field: stopping has no return choice.
  assert.equal(form.input.fields.length, 1)
  await h.reply(form.id, { action: "stop" })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)

  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 1, "no second dialog")
  // The failure report reaches the parent's model untouched.
  const report = {
    id: "msg_report",
    role: "user",
    content: '<background-result kind="subagent" sessionID="ses_child" state="error">boom</background-result>',
    metadata: { source: "subagent", childID: "ses_child", agent: "general", state: "error" },
  }
  const context = { sessionID: "ses_main", messages: [{ id: "msg_u", role: "user", content: "work" }, report] }
  h.controller.handleContext(context)
  assert.equal(context.messages[1], report)
  assert.equal(h.of("synthetic").length, 0, "the report itself wakes the parent")
})

test("a dismissed dialog keeps the session parked until a prompt arrives", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_PARKED, "parked")
  let settled = false
  void pending.then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false, "a parked session stays held")
  assert.equal(h.of("form.create").length, 1, "no second dialog")

  await h.event("session.inbox.enqueued", {
    sessionID: "ses_child",
    inboxID: "msg_p",
    item: { type: "user", payload: { text: "try again" }, delivery: "steer" },
  })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.released.has("ses_child"), true)
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the failure report is set aside")
  assert.deepEqual(h.controller.pending(), [])
})

test("a prompt for a parked main agent releases it without a deferral", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.dismiss(form.id)
  await h.event("session.inbox.enqueued", {
    sessionID: "ses_main",
    inboxID: "msg_p",
    item: { type: "user", payload: { text: "go on" }, delivery: "steer" },
  })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.deferred.has("ses_main"), false)
})

test("an interruption while parked releases the hold and leaves OpenCode's decision", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child", { decision: { retry: true, delay: 9_000 } })
  event.attempt = 11
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_PARKED, "parked")
  await h.event("session.execution.interrupted", { sessionID: "ses_child", reason: "user" })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 9_000 })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
  assert.deepEqual(h.controller.pending(), [])
})

test("a prompt while the dialog is open closes it and gives the failed step up", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.event("session.inbox.enqueued", {
    sessionID: "ses_child",
    inboxID: "msg_p",
    item: { type: "user", payload: { text: "new plan" }, delivery: "steer" },
  })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(h.of("form.cancel").some((call) => call[1] === form.id))
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
})

test("continues on another model once the session's model is switched", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.until(() => h.controller.state.holds.get("ses_main")?.phase === PHASE_AWAITING_MODEL, "awaiting model")
  let settled = false
  void pending.then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false, "the session waits for the model switch")

  // A switch of another session's model means nothing.
  await h.event("session.model.selected", { sessionID: "ses_other", model: { providerID: "x", id: "y" } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(settled, false)

  await h.event("session.model.selected", { sessionID: "ses_main", model: { providerID: "x", id: "y" } })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})

test("continues on a decision the TUI reports through session metadata, then cleans the key", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.until(() => h.controller.state.holds.get("ses_main")?.phase === PHASE_AWAITING_MODEL, "awaiting model")
  h.sessions.ses_main.metadata = { keep: 1, [MARKER]: { decision: "continue" } }
  await h.event("session.metadata.updated", { sessionID: "ses_main", metadata: h.sessions.ses_main.metadata })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  await h.until(() => h.of("update").length === 1, "metadata cleanup")
  assert.deepEqual(h.of("update")[0][2], { keep: 1 })
})

test("a metadata update with a marker but no decision and no awaiting hold does not rewrite the session", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = { keep: 1, [MARKER]: { kind: "session-aborted" } }
  await h.event("session.metadata.updated", { sessionID: "ses_main", metadata: h.sessions.ses_main.metadata })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("get").length, 0)
  assert.equal(h.of("update").length, 0)
})

test("a metadata update while awaiting a model switch still cleans the marker", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.until(() => h.controller.state.holds.get("ses_main")?.phase === PHASE_AWAITING_MODEL, "awaiting model")
  h.sessions.ses_main.metadata = { keep: 1, [MARKER]: { kind: "session-aborted" } }
  await h.event("session.metadata.updated", { sessionID: "ses_main", metadata: h.sessions.ses_main.metadata })
  await h.until(() => h.of("update").length === 1, "metadata cleanup")
  assert.deepEqual(h.of("update")[0][2], { keep: 1 })
  await h.event("session.model.selected", { sessionID: "ses_main", model: { providerID: "x", id: "y" } })
  await pending
})

test("a model switch outside the waiting phase does not unblock a parked session", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_main")?.phase === PHASE_PARKED, "parked")
  await h.event("session.model.selected", { sessionID: "ses_main", model: { providerID: "x", id: "y" } })
  let settled = false
  void pending.then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false)
  await h.event("session.execution.interrupted", { sessionID: "ses_main", reason: "user" })
  await pending
})

test("a prompt while waiting for a model gives the failed step up", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.event("session.inbox.enqueued", {
    sessionID: "ses_child",
    inboxID: "msg_p",
    item: { type: "user", payload: { text: "x" }, delivery: "steer" },
  })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
})

test("an unanswered dialog lets the session end once the timeout passes", async (t) => {
  const h = harness(t, { config: { timeoutMs: 30 } })
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(h.of("form.cancel").some((call) => call[1] === form.id))
  assert.equal(h.controller.state.released.has("ses_child"), true)
  assert.equal(h.controller.state.deferred.has("ses_child"), false, "a timeout is a stop: the report is delivered")
})

test("a reply the form state reports before its event still releases the hold", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  // The client replied, but the event never arrived: the poll notices it.
  form.state = { status: "answered", answer: { action: "continue" } }
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})

test("a cancellation is not asked about", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main", { error: { type: "aborted", message: "Step interrupted" } })
  await h.controller.handleRetry(event)
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(event.decision, { retry: false })
})

test("dispose releases every hold with OpenCode's decision", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.controller.dispose()
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(h.of("form.cancel").some((call) => call[1] === form.id))
  assert.deepEqual(h.controller.pending(), [])
})

test("a failing form API leaves OpenCode's decision and logs the problem", async (t) => {
  const h = harness(t)
  h.session.form.create = async () => {
    throw new Error("form service down")
  }
  const event = retryEvent("ses_main")
  await h.controller.handleRetry(event)
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(h.logs.some((line) => line.includes("form service down")))
  assert.deepEqual(h.controller.pending(), [])
})

test("a failing form API after a bypassed subagent failure behaves as if the plugin were absent", async (t) => {
  const h = harness(t)
  h.session.form.create = async () => {
    throw new Error("form service down")
  }
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await h.until(() => h.of("synthetic").length === 1, "parent wake")
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
  assert.equal(h.of("synthetic")[0][1], "ses_main", "the parent is woken to read the report")
  assert.deepEqual(h.controller.pending(), [])
})

// ---------------------------------------------------------------------------
// Reactive path
// ---------------------------------------------------------------------------

test("a failure that bypassed the hook asks afterwards and re-runs the step on continue", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: { type: "output-limit", message: "truncated" } })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.match(form.input.metadata.message, /output-limit: truncated/)
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.of("synthetic").length === 1, "resume")
  const [sessionID, input] = h.of("synthetic")[0].slice(1)
  assert.equal(sessionID, "ses_main")
  assert.equal(input.text, TRIGGER_TEXT)
  assert.deepEqual(input.metadata, { [MARKER]: { trigger: true } })
  assert.equal(h.controller.state.deferred.has("ses_main"), false)
  assert.deepEqual(h.controller.pending(), [])
})

test("continuing after an output-limit failure drops the failed step's partial response", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", {
    sessionID: "ses_main",
    error: { type: "output-limit", message: "Response still truncated" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.of("synthetic").length === 1, "resume")
  const trigger = h.of("synthetic")[0][2]
  const failedResponse = { id: "msg_a", role: "assistant", content: "PART " }
  const context = {
    sessionID: "ses_main",
    messages: [
      { id: "msg_u", role: "user", content: "prompt" },
      { id: "msg_l", role: "user", content: "output limit" },
      { ...failedResponse },
      { id: "msg_t", role: "user", content: trigger.text, metadata: trigger.metadata },
    ],
  }
  h.controller.handleContext(context)
  assert.deepEqual(
    context.messages.map((message) => message.id),
    ["msg_u", "msg_l"],
    "the model must see the request that failed",
  )
  assert.equal(h.controller.state.stripFailedResponse.has("ses_main"), false)

  // A later step of the resumed execution is left alone.
  const later = {
    sessionID: "ses_main",
    messages: [{ id: "msg_u", role: "user", content: "prompt" }, { id: "msg_a2", role: "assistant", content: "done" }],
  }
  h.controller.handleContext(later)
  assert.equal(later.messages.length, 2)
})

test("continuing after an empty-response failure drops the failed step's empty response", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", {
    sessionID: "ses_main",
    error: { type: "empty-response", message: "Response remained empty" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.of("synthetic").length === 1, "resume")
  const trigger = h.of("synthetic")[0][2]
  const context = {
    sessionID: "ses_main",
    messages: [
      { id: "msg_u", role: "user", content: "prompt" },
      { id: "msg_a", role: "assistant", content: "" },
      { id: "msg_t", role: "user", content: trigger.text, metadata: trigger.metadata },
    ],
  }
  h.controller.handleContext(context)
  assert.deepEqual(context.messages.map((message) => message.id), ["msg_u"])
})

test("a failed resume request leaves no strip mark behind", async (t) => {
  const h = harness(t)
  h.session.synthetic = async () => {
    throw new Error("resume failed")
  }
  await h.event("session.execution.failed", {
    sessionID: "ses_main",
    error: { type: "output-limit", message: "truncated" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.logs.some((line) => line.includes("resume failed")), "resume failure")
  assert.equal(h.controller.state.stripFailedResponse.has("ses_main"), false)
})

test("a subagent failure that bypassed the hook sets its report aside until the user stops it", async (t) => {
  const h = harness(t)
  // The earliest signal of a failing step marks the child before the report is delivered.
  await h.event("session.step.failed", { sessionID: "ses_child", assistantMessageID: "msg_a", error: ERROR })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  assert.equal(h.controller.state.deferred.has("ses_child"), true)

  // Stop: the normal path. The report is shown again and the parent is woken to read it.
  await h.reply(form.id, { action: "stop" })
  await h.until(() => h.of("synthetic").length === 1, "parent wake")
  assert.equal(h.of("synthetic")[0][1], "ses_main")
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
  const context = { sessionID: "ses_main", messages: [{ ...REPORT }] }
  const before = context.messages
  h.controller.handleContext(context)
  assert.equal(context.messages, before, "the context is left alone")
  assert.equal(context.messages[0].content, REPORT.content)
})

test("continuing a subagent after a bypassed failure leaves the parent alone", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.of("synthetic").length === 1, "child resume")
  // Only the child is woken; its report stays set aside while it is retried.
  assert.equal(h.of("synthetic")[0][1], "ses_child")
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  const context = { sessionID: "ses_main", messages: [{ ...REPORT }] }
  h.controller.handleContext(context)
  assert.equal(context.messages[0].content, strings("en").placeholder)
})

test("a dismissed reactive dialog leaves the report set aside", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_PARKED, "parked")
  assert.equal(h.of("synthetic").length, 0)
  assert.equal(h.controller.state.deferred.has("ses_child"), true)

  // The bookkeeping goes when the session runs again.
  await h.event("session.execution.started", { sessionID: "ses_child" })
  await h.until(() => h.controller.pending().length === 0, "hold released")
  assert.equal(h.of("synthetic").length, 0)
})

test("continuing a subagent on another model after a bypassed failure resumes it", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_AWAITING_MODEL, "awaiting model")
  await h.event("session.model.selected", { sessionID: "ses_child", model: { providerID: "x", id: "y" } })
  await h.until(() => h.of("synthetic").length === 1, "resume")
  assert.equal(h.of("synthetic")[0][1], "ses_child")
})

test("a failure under a dismissed reactive dialog for a main agent does nothing", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.dismiss(form.id)
  await h.event("session.execution.started", { sessionID: "ses_main" })
  await h.until(() => h.controller.pending().length === 0, "hold released")
  assert.equal(h.of("synthetic").length, 0)
})

test("an archived session is not asked about", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.time = { archived: 1 }
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
})

test("a step that was retried successfully clears the mark", async (t) => {
  const h = harness(t)
  await h.event("session.step.failed", { sessionID: "ses_child", assistantMessageID: "msg_a", error: ERROR })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  await h.event("session.step.ended", { sessionID: "ses_child", assistantMessageID: "msg_a", finish: "stop" })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
})

test("a step that ended with an error keeps the mark", async (t) => {
  const h = harness(t)
  await h.event("session.step.failed", { sessionID: "ses_child", error: ERROR })
  await h.event("session.step.ended", { sessionID: "ses_child", finish: "error" })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
})

test("a continued child's earlier report stays set aside until its new execution ends some other way", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue" })
  await h.until(() => h.of("synthetic").length === 1, "child resume")
  // The report is already in the parent's inbox; the child running again must not uncover it,
  // not even once a step of the new run has succeeded.
  await h.event("session.execution.started", { sessionID: "ses_child" })
  await h.event("session.step.failed", { sessionID: "ses_child", error: ERROR })
  await h.event("session.step.ended", { sessionID: "ses_child", finish: "stop" })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  await h.event("session.execution.succeeded", { sessionID: "ses_child" })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
})

test("a stop by hand is not set aside", async (t) => {
  const h = harness(t)
  // OpenCode publishes the interrupted step like a failed one, with an aborted error.
  const stopped = { type: "aborted", message: "Step interrupted" }
  await h.event("session.step.failed", { sessionID: "ses_child", assistantMessageID: "msg_a", error: stopped })
  assert.equal(h.controller.state.deferred.has("ses_child"), false, "a cancellation reports as usual")
  await h.event("session.execution.interrupted", { sessionID: "ses_child", reason: "user" })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
  assert.equal(h.of("form.create").length, 0)
})

test("a stop by hand ends an earlier set-aside", async (t) => {
  const h = harness(t)
  await h.event("session.step.failed", { sessionID: "ses_child", error: ERROR })
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue" })
  assert.equal(h.controller.state.deferred.has("ses_child"), true)

  // The continued child is stopped by hand: the parent is told it was cancelled.
  await h.event("session.execution.started", { sessionID: "ses_child" })
  await h.event("session.step.failed", { sessionID: "ses_child", error: { type: "aborted", message: "Step interrupted" } })
  await h.event("session.execution.interrupted", { sessionID: "ses_child", reason: "user" })
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
})

test("a parked subagent that is messaged keeps its failure report set aside", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_PARKED, "parked")
  await h.event("session.inbox.enqueued", {
    sessionID: "ses_child",
    inboxID: "msg_p",
    item: { type: "user", payload: { text: "try again" }, delivery: "steer" },
  })
  await pending
  // The step gives up, the report reaches the parent, and the prompt starts a new execution
  // right away. The report stays set aside whichever of the two the parent's request follows.
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await h.event("session.execution.started", { sessionID: "ses_child" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 1, "no second dialog")
  const context = {
    sessionID: "ses_main",
    messages: [
      {
        id: "msg_r",
        role: "user",
        content: '<background-result kind="subagent" sessionID="ses_child" state="error">boom</background-result>',
        metadata: { source: "subagent", childID: "ses_child", agent: "general", state: "error" },
      },
    ],
  }
  h.controller.handleContext(context)
  assert.equal(context.messages[0].content, strings("en").placeholder)
})

test("a released hold does not cancel a dialog that is already settled", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.dismiss(form.id)
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_PARKED, "parked")
  await h.event("session.execution.interrupted", { sessionID: "ses_child", reason: "user" })
  await pending
  assert.equal(h.of("form.cancel").length, 0, "the user's dismissal already settled the dialog")
  assert.deepEqual(h.logs, [])
})

test("a failure while the dialog of the same session is open does not stack", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.event("session.execution.started", { sessionID: "ses_main" })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const second = await h.until(() => h.of("form.create").length === 2, "second dialog")
  assert.notEqual(second, form.id)
  await h.until(() => h.controller.pending().length === 1, "one hold")
})

test("events of another location are ignored", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR }, { location: { directory: "/elsewhere" } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
})

test("the same directory written differently is still this location", async (t) => {
  const h = harness(t)
  h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_main", error: ERROR },
    location: { directory: "/dir/" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
  await h.until(() => h.controller.pending().length === 0, "settled")
})

test("Windows directory differences are ignored on Windows", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows-only path comparison")
  const h = harness(t, { directory: "C:\\Dir\\" })
  h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_main", error: ERROR },
    location: { directory: "c:/dir" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
  await h.until(() => h.controller.pending().length === 0, "settled")
})

test("directory normalization folds drive, slash, trailing slash, UNC and extended-length forms", () => {
  assert.equal(normalizeDirectory("C:\\Work\\"), normalizeDirectory("c:/work"))
  assert.equal(normalizeDirectory("C:\\Work\\Project"), normalizeDirectory("C:/Work/Project"))
  assert.equal(normalizeDirectory("C:\\Work\\"), normalizeDirectory("C:\\Work"))
  assert.equal(normalizeDirectory("C:\\"), normalizeDirectory("c:"))
  assert.equal(normalizeDirectory("\\\\server\\share\\"), normalizeDirectory("//server/share"))
  assert.equal(normalizeDirectory("//?/C:\\x"), normalizeDirectory("\\\\?\\C:\\x\\"))
  assert.equal(normalizeDirectory("C:\\"), "c:/")
  assert.equal(normalizeDirectory("\\\\server\\share\\"), "//server/share")
})

test("a failure event without a location is ignored for a session of another directory", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.location = { directory: "/elsewhere" }
  await h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_main", error: ERROR },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
})

test("a failure event without a location still holds a session of this directory", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.location = { directory: "/dir/" }
  await h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_main", error: ERROR },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
  await h.until(() => h.controller.pending().length === 0, "settled")
})

test("a session without location information keeps the permissive behavior", async (t) => {
  const h = harness(t)
  await h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_main", error: ERROR },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
  await h.until(() => h.controller.pending().length === 0, "settled")
})

test("a failure event without a location for an unknown session does not open a dialog", async (t) => {
  const h = harness(t)
  h.sessions = {}
  await h.controller.handleEvent({
    type: "session.execution.failed",
    data: { sessionID: "ses_missing", error: ERROR },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.deepEqual(h.logs, [])
})

test("a deletion event without a location still cleans local state when the session is gone", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  await h.until(() => h.pendingForm("ses_child"), "dialog")
  delete h.sessions.ses_child
  await h.controller.handleEvent({ type: "session.deleted", data: { sessionID: "ses_child" } })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("form.cancel").length, 0, "nothing is left to cancel for a deleted session")
})

test("a stale released mark does not swallow the next execution's failure", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.reply(form.id, { action: "stop" })
  await pending
  assert.equal(h.controller.state.released.has("ses_main"), true)

  // The execution that was stopped is replaced without its failed event arriving.
  await h.event("session.execution.started", { sessionID: "ses_main" })
  assert.equal(h.controller.state.released.has("ses_main"), false)

  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await h.until(() => h.of("form.create").length === 2, "second dialog")
  await h.reply(h.pendingForm("ses_main").id, { action: "stop" })
})

test("a deleted session is forgotten", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.event("session.deleted", { sessionID: "ses_child" })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.equal(h.controller.state.popped.has("ses_child"), false)
  assert.equal(h.of("form.cancel").length, 0, "nothing is left to cancel for a deleted session")
  assert.deepEqual(h.logs, [])
})

test("an open dialog is cancelled once when its session is interrupted", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.event("session.execution.interrupted", { sessionID: "ses_main", reason: "user" })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(
    h.of("form.cancel").map((call) => call[1]),
    [form.id],
  )
  assert.deepEqual(h.logs, [])
})

test("a scheduled retry closes an open dialog and leaves OpenCode's decision", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.event("session.retry.scheduled", { sessionID: "ses_main", attempt: 3, at: Date.now(), error: ERROR })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(
    h.of("form.cancel").map((call) => call[1]),
    [form.id],
  )
  assert.deepEqual(h.controller.pending(), [])
})

test("a new step closes an open dialog and leaves OpenCode's decision", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_child")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.event("session.step.started", { sessionID: "ses_child", model: MODEL })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(
    h.of("form.cancel").map((call) => call[1]),
    [form.id],
  )
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
  assert.deepEqual(h.controller.pending(), [])
})

test("a model switch while the dialog is open closes it without deciding anything", async (t) => {
  const h = harness(t)
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await h.event("session.model.selected", { sessionID: "ses_main", model: { providerID: "x", id: "y" } })
  await pending
  assert.deepEqual(event.decision, { retry: false }, "the model switch is not taken as a continue")
  assert.deepEqual(
    h.of("form.cancel").map((call) => call[1]),
    [form.id],
  )
  assert.equal(h.of("synthetic").length, 0)
  assert.deepEqual(h.controller.pending(), [])
})

test("a model switch closes an open reactive dialog without resuming", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.event("session.model.selected", { sessionID: "ses_child", model: { providerID: "x", id: "y" } })
  await h.until(() => h.controller.pending().length === 0, "form closed")
  assert.ok(h.of("form.cancel").some((call) => call[1] === form.id))
  assert.equal(h.of("synthetic").length, 0)
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the report stays set aside")
})

test("a switching claim during awaiting-model closes the hold without resuming", async (t) => {
  const h = harness(t)
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  await h.reply(form.id, { action: "continue-model" })
  await h.until(() => h.controller.state.holds.get("ses_child")?.phase === PHASE_AWAITING_MODEL, "awaiting model")
  const metadata = switching()
  h.sessions.ses_child.metadata = metadata
  await h.event("session.metadata.updated", { sessionID: "ses_child", metadata })
  await h.until(() => h.controller.pending().length === 0, "hold closed")
  assert.equal(h.of("synthetic").length, 0, "a fallback takeover must not be answered with a second resume")
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the child report stays set aside")
  h.sessions.ses_child.model = NEXT_MODEL
  await h.event("session.model.selected", { sessionID: "ses_child", model: NEXT_MODEL })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("synthetic").length, 0)
})

test("a retry hook whose session moved on while being read opens no dialog", async (t) => {
  const h = harness(t)
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const original = h.session.get
  h.session.get = async (input) => {
    await gate
    return original(input)
  }
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  await h.event("session.execution.interrupted", { sessionID: "ses_main", reason: "user" })
  release()
  await pending
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(event.decision, { retry: false })
  assert.deepEqual(h.controller.pending(), [])
})

// ---------------------------------------------------------------------------
// Reactive fallback claim coordination
// ---------------------------------------------------------------------------

const NEXT_MODEL = { providerID: "test", id: "fallback" }

function switching(at = Date.now()) {
  return { [MODEL_FALLBACK_KEY]: { claim: { state: "switching", at } } }
}

function declined(at = Date.now()) {
  return { [MODEL_FALLBACK_KEY]: { claim: { state: "declined", at } } }
}

test("a reactive failure whose session already switched models is left to fallback", async (t) => {
  const h = harness(t)
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  h.sessions.ses_main.model = NEXT_MODEL
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("synthetic").length, 0)
})

test("a subagent failure taken over by fallback still sets its report aside", async (t) => {
  const h = harness(t)
  h.sessions.ses_child.model = NEXT_MODEL
  await h.event("session.step.started", { sessionID: "ses_child", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("synthetic").length, 0)
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  assert.equal(h.controller.state.decided.has("ses_child"), true)
  const context = { sessionID: "ses_main", messages: [{ ...REPORT }] }
  h.controller.handleContext(context)
  assert.equal(context.messages[0].content, strings("en").placeholder)
})

test("a provider failure with a fresh switching claim does not ask while the claim holds", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(h.of("form.create").length, 0, "the dialog stays hidden behind the switching claim")
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("get").length, 1, "a fresh switching claim is trusted without re-reading or polling")
  assert.equal(h.of("synthetic").length, 0)
  // A new execution means the fallback took over; the hidden reaction is cancelled silently.
  await h.event("session.execution.started", { sessionID: "ses_main" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
})

test("a subagent held by a switching claim keeps its report set aside and is silently released by a new execution", async (t) => {
  const h = harness(t)
  h.sessions.ses_child.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_child", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 0)
  assert.equal(h.controller.state.deferred.has("ses_child"), true)
  assert.equal(h.controller.state.decided.has("ses_child"), true)
  const context = { sessionID: "ses_main", messages: [{ ...REPORT }] }
  h.controller.handleContext(context)
  assert.equal(context.messages[0].content, strings("en").placeholder)

  await h.event("session.execution.started", { sessionID: "ses_child" })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("synthetic").length, 0)
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the report stays set aside")
})

test("a provider failure with a fresh declined claim asks immediately after one re-read", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = declined()
  const start = Date.now()
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.ok(Date.now() - start < 500, "the dialog does not wait for a fallback window")
  assert.equal(h.of("get").length, 2, "the snapshot plus the single re-read before the hold")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
})

test("a provider failure without a claim re-reads once and asks without waiting", async (t) => {
  const h = harness(t)
  const start = Date.now()
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.ok(Date.now() - start < 500, "no fixed waiting window before the dialog")
  assert.equal(h.of("get").length, 2, "the snapshot plus exactly one re-read")
  await h.reply(form.id, { action: "stop" })
})

test("a non-provider failure skips the claim protocol and asks directly", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.execution.failed", {
    sessionID: "ses_main",
    error: { type: "output-limit", message: "truncated" },
  })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("get").length, 1, "no re-read and no claim coordination")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
})

test("a declined claim arriving during the hidden wait opens the dialog", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(h.of("form.create").length, 0)
  const metadata = declined()
  h.sessions.ses_main.metadata = metadata
  await h.event("session.metadata.updated", { sessionID: "ses_main", metadata })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  assert.equal(h.of("get").length, 1, "the event carries the claim; no session re-read or polling")
  await h.reply(form.id, { action: "stop" })
})

test("a model selected event during the hidden wait silently cancels the fallback takeover", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  h.sessions.ses_main.model = NEXT_MODEL
  await h.event("session.model.selected", { sessionID: "ses_main", model: NEXT_MODEL })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.of("synthetic").length, 0)
})

test("a switching claim that expires while waiting opens the dialog", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching(Date.now() - CLAIM_TTL_MS + 120)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.of("form.create").length, 0, "the fresh claim still holds the dialog back")
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog after the claim TTL")
  assert.equal(h.of("form.create").length, 1)
  assert.equal(h.of("get").length, 1)
  await h.reply(form.id, { action: "stop" })
})

test("an expired claim on the snapshot is treated as missing", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching(Date.now() - CLAIM_TTL_MS - 1)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("get").length, 2, "a stale claim is missing: the single re-read happens")
  await h.reply(form.id, { action: "stop" })
})

test("claim freshness uses deps.now and the TTL boundary", async (t) => {
  const clock = 1_000_000
  const atBoundary = harness(t, { now: () => clock })
  atBoundary.sessions.ses_main.metadata = switching(clock - CLAIM_TTL_MS)
  await atBoundary.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const first = await atBoundary.until(() => atBoundary.pendingForm("ses_main"), "dialog at the boundary")
  assert.equal(atBoundary.of("get").length, 1, "now - at === TTL is still fresh")

  const expired = harness(t, { now: () => clock })
  expired.sessions.ses_main.metadata = switching(clock - CLAIM_TTL_MS - 1)
  await expired.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const second = await expired.until(() => expired.pendingForm("ses_main"), "dialog past the boundary")
  assert.equal(expired.of("get").length, 2, "now - at > TTL is treated as absent")
  await atBoundary.reply(first.id, { action: "stop" })
  await expired.reply(second.id, { action: "stop" })
})

test("a fresh switching claim closes an open dialog as abandoned without resuming", async (t) => {
  const h = harness(t)
  h.sessions.ses_child.metadata = declined()
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_child"), "dialog")
  const metadata = switching()
  h.sessions.ses_child.metadata = metadata
  await h.event("session.metadata.updated", { sessionID: "ses_child", metadata })
  await h.until(() => h.controller.pending().length === 0, "form closed")
  assert.ok(h.of("form.cancel").some((call) => call[1] === form.id), "the form is closed silently")
  assert.equal(h.of("synthetic").length, 0, "the abandoned failure does not admit a trigger")
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the report stays set aside")
})

test("a reactive failure whose session cannot be read still asks", async (t) => {
  const h = harness(t)
  h.session.get = async () => {
    throw new Error("database locked")
  }
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  assert.ok(h.logs.some((line) => line.includes("database locked")))
  await h.reply(form.id, { action: "stop" })
})

test("the failed step's tracked model is cleared after a fallback takeover", async (t) => {
  const h = harness(t)
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  h.sessions.ses_main.model = NEXT_MODEL
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)

  // Without a new step.started the failure's model is the session's current
  // model; a stale step model would wrongly suppress this dialog.
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  await h.reply(form.id, { action: "stop" })
})

test("dispose during the hidden wait cancels the pending dialog", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const start = Date.now()
  await h.controller.dispose()
  assert.ok(Date.now() - start < 100, "dispose does not wait out the claim TTL")
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
})

test("a session deleted during the hidden wait is not asked about", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  delete h.sessions.ses_main
  await h.event("session.deleted", { sessionID: "ses_main" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
})

test("an execution started during the hidden wait supersedes the failure", async (t) => {
  const h = harness(t)
  h.sessions.ses_child.metadata = switching()
  await h.event("session.step.failed", { sessionID: "ses_child", assistantMessageID: "msg_a", error: ERROR })
  await h.event("session.step.started", { sessionID: "ses_child", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  await h.event("session.execution.started", { sessionID: "ses_child" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.controller.state.deferred.has("ses_child"), true, "the child report stays set aside")
  assert.equal(h.controller.state.decided.has("ses_child"), true)
})

test("a success during the hidden wait cancels the pending failure", async (t) => {
  const h = harness(t)
  h.sessions.ses_child.metadata = switching()
  await h.event("session.step.failed", { sessionID: "ses_child", assistantMessageID: "msg_a", error: ERROR })
  await h.event("session.execution.failed", { sessionID: "ses_child", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  await h.event("session.execution.succeeded", { sessionID: "ses_child" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(h.of("form.create").length, 0)
  assert.deepEqual(h.controller.pending(), [])
  assert.equal(h.controller.state.deferred.has("ses_child"), false)
})

test("a second failure during the hidden wait replaces the pending one", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  await h.event("session.step.started", { sessionID: "ses_main", model: MODEL })
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.of("form.create").length, 0)
  await h.event("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.of("form.create").length, 0)
  const metadata = declined()
  h.sessions.ses_main.metadata = metadata
  await h.event("session.metadata.updated", { sessionID: "ses_main", metadata })
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.of("form.create").length, 1, "one dialog, not one per failure")
  await h.reply(form.id, { action: "stop" })
})

test("a failed step's retry hook still asks without claim coordination", async (t) => {
  const h = harness(t)
  h.sessions.ses_main.metadata = switching()
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(h.of("form.create").length, 1)
  assert.equal(h.of("get").length, 1, "the hook path reads the session once and asks")
  await h.reply(form.id, { action: "continue" })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})

// ---------------------------------------------------------------------------
// Context hook
// ---------------------------------------------------------------------------

test("the context hook strips triggers and sets aside deferred reports", (t) => {
  const h = harness(t)
  h.controller.state.deferred.add("ses_child")
  const report = {
    id: "msg_r",
    role: "user",
    content: "<background-result>",
    metadata: { source: "subagent", childID: "ses_child", state: "error" },
  }
  const context = {
    sessionID: "ses_main",
    agent: "build",
    model: MODEL,
    system: [],
    messages: [
      { id: "msg_u", role: "user", content: "prompt" },
      { id: "msg_t", role: "user", content: TRIGGER_TEXT, metadata: { [MARKER]: { trigger: true } } },
      report,
    ],
    options: {},
  }
  h.controller.handleContext(context)
  assert.equal(context.messages.length, 2)
  assert.equal(context.messages[0].content, "prompt")
  assert.equal(context.messages[1].content, strings("en").placeholder)
})

test("the context hook leaves a context it does not need to touch", (t) => {
  const h = harness(t)
  const messages = [{ id: "msg_u", role: "user", content: "prompt" }]
  const context = { sessionID: "ses_main", messages }
  h.controller.handleContext(context)
  assert.equal(context.messages, messages)
})

test("the context hook replaces a deferred report followed by a synthetic notice", (t) => {
  const h = harness(t)
  h.controller.state.deferred.add("ses_child")
  const notice = {
    id: "msg_n",
    role: "user",
    content: "model-fallback: switched session ses_main",
    metadata: { "model-fallback": { notice: true } },
  }
  const context = {
    sessionID: "ses_main",
    messages: [{ id: "msg_u", role: "user", content: "prompt" }, { ...REPORT }, notice],
  }
  h.controller.handleContext(context)
  assert.equal(context.messages.length, 3)
  assert.equal(context.messages[0].content, "prompt")
  assert.equal(context.messages[1].content, strings("en").placeholder)
  assert.equal(context.messages[2], notice)
})

test("zh-CN strings reach the dialog", async (t) => {
  const h = harness(t, { language: "zh-CN" })
  const event = retryEvent("ses_main")
  const pending = h.controller.handleRetry(event)
  const form = await h.until(() => h.pendingForm("ses_main"), "dialog")
  assert.equal(form.input.title, strings("zh-CN").formTitle)
  assert.equal(form.input.fields[0].options[0].label, "以原模型继续")
  await h.reply(form.id, { action: "continue" })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})
