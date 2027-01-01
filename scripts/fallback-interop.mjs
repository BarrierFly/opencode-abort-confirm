/**
 * Optional cross-repository regression: uses BOTH real server plugin entries.
 * No service, credentials, network, or global config is used. The OpenCode API
 * and TUI store are fakes; this is not a real-terminal rendering test.
 *
 * MODEL_FALLBACK_ENTRY=/absolute/path/to/model-fallback/src/index.ts
 * node --test --test-timeout=15000 scripts/fallback-interop.mjs
 *
 * The first six scenarios drive one session; the last one a parent with a
 * running subagent, for the failure wave of a provider-wide outage.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { pathToFileURL } from "node:url"

import abortConfirm from "../src/index.ts"
import tui from "../src/tui.ts"

const entry = process.env.MODEL_FALLBACK_ENTRY
if (!entry) throw new Error("Set MODEL_FALLBACK_ENTRY to model-fallback's src/index.ts")
const { default: modelFallback } = await import(pathToFileURL(entry).href)
const MODEL = { providerID: "test", id: "primary" }
const TARGET = { providerID: "test", id: "secondary" }
const ERROR = { type: "provider.rate-limit", message: "test failure", status: 429 }
const location = { directory: "C:/abort-confirm-interop" }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function until(check, label) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (check()) return
    await pause(5)
  }
  throw new Error(`Timed out: ${label}`)
}

async function harness(t, { delayClaim = false, delayCreate = false, failClaim = false, exhausted = false, claim } = {}) {
  const hooks = new Map()
  const subscribers = []
  const listeners = new Map()
  const forms = new Map()
  const visible = new Map()
  const calls = []
  const agentGate = deferred()
  const createGate = deferred()
  let blocked = delayClaim
  const session = { id: "s1", agent: "build", model: MODEL, location, metadata: claim ? { "model-fallback": { claim } } : {} }

  function emit(type, data, located = true) {
    const event = { type, data, ...(located ? { location } : {}) }
    for (const callback of listeners.get(type) ?? []) callback(event)
    for (const sub of subscribers) {
      if (!sub.types.includes(type)) continue
      sub.queue.push(event)
      sub.wake?.()
    }
  }

  const api = {
    async hook(name, callback) {
      hooks.set(name, [...(hooks.get(name) ?? []), callback])
      return { dispose() {} }
    },
    async get() { return structuredClone(session) },
    async list() { return { data: [structuredClone(session)] } },
    async update({ metadata }) {
      if (failClaim && metadata?.["model-fallback"]) throw new Error("simulated claim update failure")
      session.metadata = metadata
      emit("session.metadata.updated", { sessionID: session.id, metadata })
    },
    async switchModel({ model }) {
      session.model = model
      calls.push("switch")
      emit("session.model.selected", { sessionID: session.id, model })
    },
    async synthetic(input) {
      if (input.resume === false) return
      calls.push("resume")
      emit("session.execution.started", { sessionID: session.id }, false)
      emit("session.step.started", { sessionID: session.id, model: session.model })
    },
    form: {
      async create(input) {
        const form = { ...input, id: `frm_${forms.size + 1}`, state: { status: "pending" } }
        forms.set(form.id, form)
        calls.push("create")
        emit("form.created", { form }, false)
        if (delayCreate) await createGate.promise
        return form
      },
      async get({ formID }) { return structuredClone(forms.get(formID)) },
      async cancel({ formID }) {
        forms.get(formID).state = { status: "cancelled" }
        calls.push("cancel")
        emit("form.cancelled", { id: formID }, false)
      },
    },
  }
  const ctx = {
    location,
    session: api,
    model: { async list() { return { data: [MODEL, TARGET].map((model) => ({ ...model, enabled: true })) } } },
    agent: { async list() { if (blocked) await agentGate.promise; return { data: [] } } },
    event: {
      subscribe({ signal, types }) {
        const sub = { types, queue: [], wake: undefined }
        subscribers.push(sub)
        signal.addEventListener("abort", () => sub.wake?.(), { once: true })
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (sub.queue.length) yield sub.queue.shift()
              else await new Promise((resolve) => { sub.wake = resolve })
            }
          },
        }
      },
    },
  }
  // Registration order is deliberately model-fallback -> abort-confirm.
  const chain = exhausted ? ["test/secondary", "test/primary"] : ["test/primary", "test/secondary"]
  const stopFallback = await modelFallback.setup({ ...ctx, options: { fallbacks: [chain] } })
  const stopAbort = await abortConfirm.setup({ ...ctx, options: {} })
  const stopTui = await tui.setup({
    options: {}, location,
    data: {
      on(type, callback) {
        const set = listeners.get(type) ?? new Set()
        set.add(callback)
        listeners.set(type, set)
        return () => set.delete(callback)
      },
      session: { form: {
        invalidate() {},
        async sync(sessionID) {
          // Models replacement semantics, not a verification of the real store.
          visible.set(sessionID, [...forms.values()].filter((form) => form.sessionID === sessionID && form.state.status === "pending"))
        },
      } },
    },
    ui: { dialog: { clear() {} } },
  })
  t.after(async () => {
    blocked = false
    agentGate.resolve()
    createGate.resolve()
    await stopFallback?.()
    await stopAbort?.()
    stopTui?.()
  })
  return {
    calls, forms, visible, session, emit,
    unblock() { blocked = false; agentGate.resolve() },
    finishCreate() { createGate.resolve() },
    async retry(attempt, decision) {
      const event = { sessionID: session.id, agent: "build", model: session.model, error: ERROR, attempt, decision }
      for (const callback of hooks.get("retry")) await callback(event)
      return event
    },
    async step() {
      emit("session.step.started", { sessionID: session.id, model: MODEL })
      await pause(20)
    },
    fail() { emit("session.execution.failed", { sessionID: session.id, error: ERROR }, false) },
    reply() {
      const form = [...forms.values()].at(-1)
      form.state = { status: "answered", answer: { action: "stop" } }
      emit("form.replied", { id: form.id, answer: form.state.answer }, false)
    },
  }
}

test("native retries of any attempt pass through both real hooks; giving up falls back without a form", { timeout: 5000 }, async (t) => {
  const h = await harness(t)
  for (const attempt of [2, 10, 11, 12, 999, Number.MAX_SAFE_INTEGER]) {
    const decision = { retry: true, delay: 123 }
    const event = await h.retry(attempt, decision)
    assert.equal(event.decision, decision)
    assert.deepEqual(h.calls, [])
  }
  const event = await h.retry(11, { retry: false })
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  assert.deepEqual(event.model, TARGET)
  assert.equal(h.forms.size, 0)
})

test("a fresh claim keeps reactive fallback hidden until the new execution takes over", { timeout: 5000 }, async (t) => {
  const h = await harness(t, { claim: { state: "switching", at: Date.now() } })
  await h.step()
  h.fail()
  await until(() => h.calls.includes("resume"), "reactive resume")
  await pause(30)
  assert.deepEqual(h.session.model, TARGET)
  assert.equal(h.forms.size, 0)
})

test("an exhausted chain still asks and a reply clears the TUI form", { timeout: 5000 }, async (t) => {
  const h = await harness(t, { exhausted: true })
  const pending = h.retry(2, { retry: false })
  await until(() => h.calls.includes("create"), "no fallback confirmation")
  h.reply()
  const event = await pending
  assert.deepEqual(event.decision, { retry: false })
  await until(() => h.visible.get("s1")?.length === 0, "replied form reverse sync")
  assert.ok(!h.calls.includes("switch"))
  assert.ok(!h.calls.includes("resume"))
})

for (const options of [
  { delayClaim: true },
  { delayClaim: true, delayCreate: true },
  { delayClaim: true, failClaim: true },
]) {
  test(`late reactive fallback closes its form without an answer: ${JSON.stringify(options)}`, { timeout: 5000 }, async (t) => {
    const h = await harness(t, options)
    await h.step()
    h.fail()
    await until(() => h.calls.includes("create"), "early form")
    h.unblock()
    await until(() => h.calls.includes("resume"), "fallback not blocked by form")
    h.finishCreate()
    await until(() => h.calls.includes("cancel"), "server form cancellation")
    await until(() => h.visible.get("s1")?.length === 0, "TUI reverse sync")
    await pause(30)
    assert.deepEqual(h.session.model, TARGET)
    assert.equal([...h.forms.values()].filter((form) => form.state.status === "pending").length, 0)
    assert.equal(h.calls.filter((call) => call === "create").length, 1, "no second stale form")
  })
}

// ---------------------------------------------------------------------------
// A session tree: a provider-wide failure switches every session on the failed
// model, and a subagent's request still in flight on that model fails after
// the switch. Recorded in 《子代理泄露问题报告-2027-01-01》 as problem 1: both
// plugins read the subagent's changed model as a takeover, so nothing resumed
// it and its failure report stayed hidden behind a placeholder for good.
// ---------------------------------------------------------------------------

const GLOBAL_ERROR = { type: "provider.transport", message: "connection reset", status: 502 }

/** A parent with one running subagent, both real server entries, fake APIs keyed by session. */
async function treeHarness(t) {
  const hooks = new Map()
  const subscribers = []
  const calls = []
  const forms = new Map()
  const sessions = new Map()
  const location = { directory: "C:/abort-confirm-interop-tree" }

  function emit(type, data, located = true) {
    const event = { type, data, ...(located ? { location } : {}) }
    for (const sub of subscribers) {
      if (!sub.types.includes(type)) continue
      sub.queue.push(event)
      sub.wake?.()
    }
  }

  const session = {
    async hook(name, callback) {
      hooks.set(name, [...(hooks.get(name) ?? []), callback])
      return { dispose() {} }
    },
    async get({ sessionID }) {
      const found = sessions.get(sessionID)
      if (!found) throw new Error(`missing ${sessionID}`)
      return structuredClone(found)
    },
    async list() {
      return { data: [...sessions.values()].map((item) => structuredClone(item)), cursor: {} }
    },
    async update({ sessionID, metadata }) {
      sessions.get(sessionID).metadata = metadata
      emit("session.metadata.updated", { sessionID, metadata })
    },
    async switchModel({ sessionID, model }) {
      sessions.get(sessionID).model = model
      calls.push(`switch:${sessionID}`)
      emit("session.model.selected", { sessionID, model })
    },
    async synthetic(input) {
      if (input.resume === false) return
      calls.push(`resume:${input.sessionID}`)
      emit("session.execution.started", { sessionID: input.sessionID }, false)
      emit("session.step.started", { sessionID: input.sessionID, model: sessions.get(input.sessionID).model })
    },
    form: {
      async create(input) {
        const form = { ...input, id: `frm_${forms.size + 1}`, state: { status: "pending" } }
        forms.set(form.id, form)
        calls.push("create")
        return form
      },
      async get({ formID }) { return structuredClone(forms.get(formID)) },
      async cancel({ formID }) { forms.get(formID).state = { status: "cancelled" } },
    },
  }

  const ctx = {
    location,
    session,
    model: { async list() { return { data: [MODEL, TARGET].map((model) => ({ ...model, enabled: true })) } } },
    agent: { async list() { return { data: [] } } },
    event: {
      subscribe({ signal, types }) {
        const sub = { types, queue: [], wake: undefined }
        subscribers.push(sub)
        signal.addEventListener("abort", () => sub.wake?.(), { once: true })
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (sub.queue.length) yield sub.queue.shift()
              else await new Promise((resolve) => { sub.wake = resolve })
            }
          },
        }
      },
    },
  }
  const stopFallback = await modelFallback.setup({ ...ctx, options: { fallbacks: [["test/primary", "test/secondary"]] } })
  const stopAbort = await abortConfirm.setup({ ...ctx, options: {} })
  t.after(async () => {
    await stopFallback?.()
    await stopAbort?.()
  })

  const add = (item) => sessions.set(item.id, { location, metadata: {}, ...item })
  const report = (state) => ({
    role: "user",
    content: `<background-result kind="subagent" sessionID="child" state="${state}">${state === "error" ? "boom" : "done"}</background-result>`,
    metadata: { source: "subagent", childID: "child", state },
  })
  return {
    calls,
    forms,
    sessions,
    add,
    emit,
    async step(sessionID) {
      emit("session.step.started", { sessionID, model: MODEL })
      await pause(20)
    },
    fail(sessionID) { emit("session.execution.failed", { sessionID, error: GLOBAL_ERROR }, false) },
    /** Runs both plugins' real `context` hooks over the parent's messages and returns the first message's text. */
    async parentSees(message) {
      const event = { sessionID: "parent", messages: [message] }
      for (const callback of hooks.get("context") ?? []) await callback(event)
      const { content } = event.messages[0]
      // A set-aside report is a text-part array (consumable by OpenCode's `content.map`); an untouched one is whatever the test passed.
      return typeof content === "string" ? content : content.map((part) => part.text).join("")
    },
    report,
  }
}

test("a subagent whose old execution fails after a global switch is resumed under a claim, never left silent", { timeout: 8000 }, async (t) => {
  const h = await treeHarness(t)
  h.add({ id: "parent", agent: "build", model: MODEL })
  h.add({ id: "child", parentID: "parent", agent: "general", model: MODEL })
  await h.step("parent")
  await h.step("child")

  // The parent's provider-wide failure switches the whole tree and resumes the parent only.
  // (A dialog may flash here and be closed by the claim: abort-confirm reads the
  // session twice before it looks for the claim, model-fallback writes the claim
  // after one read. That race is the accepted "late fallback" behaviour above.)
  h.fail("parent")
  await until(() => h.calls.includes("resume:parent"), "parent resume")
  await pause(30)
  assert.deepEqual(h.sessions.get("child").model, TARGET, "the child was switched along with the parent")
  assert.equal(h.calls.includes("resume:child"), false, "the child is not woken by the parent's fallback")
  const pending = () => [...h.forms.values()].filter((form) => form.state.status === "pending").length
  assert.equal(pending(), 0, "whatever the race produced, the claim or the new execution closed it")

  // The child's request still in flight on the old model fails afterwards.
  const switches = h.calls.filter((call) => call.startsWith("switch:")).length
  h.fail("child")
  await until(() => h.calls.includes("resume:child"), "fallback resumes the switched child on the target")
  await pause(50)
  assert.equal(pending(), 0, "no dialog is left pending: the claim vouches for the takeover")
  assert.equal(h.calls.filter((call) => call.startsWith("switch:")).length, switches, "the already-switched child is not moved further down the chain")
  assert.equal(h.sessions.get("child").metadata["model-fallback"].claim.state, "switching")
  // While the child runs again, its stale failure report is set aside for the parent...
  assert.match(await h.parentSees(h.report("error")), /set aside by the user/)
  // ...and the new execution's end uncovers its result again, untouched.
  h.emit("session.execution.succeeded", { sessionID: "child" })
  await pause(20)
  assert.equal(await h.parentSees(h.report("success")), h.report("success").content)
})
