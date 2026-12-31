import test from "node:test"
import assert from "node:assert/strict"

import plugin from "../src/index.ts"
import { EVENT_TYPES } from "../src/shared.ts"

const ERROR = { type: "provider.internal", message: "boom", status: 500 }
const MODEL = { providerID: "test", id: "m" }

/** The event types the server entry subscribes to, kept in step with index.ts by the test below. */
const EXPECTED_EVENTS = [
  "form.replied",
  "form.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
  "session.step.started",
  "session.step.failed",
  "session.step.ended",
  "session.model.selected",
  "session.metadata.updated",
  "session.inbox.enqueued",
  "session.deleted",
]

function stream() {
  const queue = []
  let wake
  let ended = false
  return {
    push(event) {
      queue.push(event)
      wake?.()
    },
    end() {
      ended = true
      wake?.()
    },
    iterate(signal) {
      // Like the real adapter, the iterator ends when the signal aborts.
      ended = false
      signal.addEventListener("abort", () => wake?.())
      return {
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            const next = queue.shift()
            if (next) yield next
            else if (ended) return
            else await new Promise((resolve) => {
              wake = resolve
            })
          }
        },
      }
    },
  }
}

async function setupHarness(options) {
  const hooks = new Map()
  const calls = []
  const logs = []
  const forms = new Map()
  const events = stream()
  const sessions = {
    ses_main: { id: "ses_main", agent: "build", model: MODEL, title: "Main", metadata: {} },
    ses_child: { id: "ses_child", parentID: "ses_main", agent: "general", model: MODEL, title: "Child", metadata: {} },
  }
  let seq = 0
  let disposed = 0
  let signal
  const originalError = console.error
  console.error = (line) => logs.push(String(line))
  try {
    var ctx = {
      options,
      location: { directory: "/dir" },
      app: { name: "opencode", version: "2.6.7", channel: "dev" },
      session: {
        async hook(name, callback) {
          hooks.set(name, [...(hooks.get(name) ?? []), callback])
          return {
            async dispose() {
              disposed += 1
            },
          }
        },
        async get({ sessionID }) {
          calls.push(["get", sessionID])
          const found = sessions[sessionID]
          if (!found) throw new Error(`missing ${sessionID}`)
          return structuredClone(found)
        },
        async update(input) {
          calls.push(["update", input])
          sessions[input.sessionID].metadata = input.metadata
        },
        async synthetic(input) {
          calls.push(["synthetic", input])
          return { id: "msg_1" }
        },
        form: {
          async create(input) {
            const id = `frm_${++seq}`
            forms.set(id, { id, sessionID: input.sessionID, state: { status: "pending" }, input })
            calls.push(["form.create", id])
            return { id, sessionID: input.sessionID, title: input.title, metadata: input.metadata, fields: input.fields }
          },
          async get({ formID }) {
            const form = forms.get(formID)
            if (!form) throw new Error("missing form")
            return { id: formID, state: form.state }
          },
          async cancel({ formID }) {
            calls.push(["form.cancel", formID])
          },
        },
      },
      event: {
        subscribe(subscribeOptions) {
          signal = subscribeOptions.signal
          calls.push(["subscribe", [...subscribeOptions.types]])
          return events.iterate(signal)
        },
      },
    }
    const cleanup = await plugin.setup(ctx)
    return {
      ctx,
      calls,
      logs,
      forms,
      events,
      signal,
      hooks,
      hook: (name) => hooks.get(name)[0],
      disposed: () => disposed,
      cleanup: async () => {
        await cleanup?.()
        console.error = originalError
      },
      restore: () => {
        console.error = originalError
      },
      push: (type, data) => events.push({ type, data, location: { directory: "/dir" } }),
      async until(check, label = "condition", timeout = 2_000) {
        const start = Date.now()
        while (Date.now() - start < timeout) {
          const value = check()
          if (value) return value
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        throw new Error(`timed out: ${label}`)
      },
    }
  } catch (error) {
    console.error = originalError
    throw error
  }
}

test("the default export is the plugin definition", () => {
  assert.equal(plugin.id, "abort-confirm")
  assert.equal(typeof plugin.setup, "function")
})

test("setup registers the hooks and the event subscription, and cleans them up", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  assert.deepEqual([...h.hooks.keys()], ["retry", "context", "compaction"])
  assert.ok(h.signal instanceof AbortSignal)
  const subscribed = h.calls.find((call) => call[0] === "subscribe")[1]
  assert.deepEqual([...subscribed].sort(), [...EXPECTED_EVENTS].sort())
  assert.deepEqual([...EVENT_TYPES].sort(), [...EXPECTED_EVENTS].sort())
  assert.equal(h.logs.length, 0)

  await h.cleanup()
  assert.equal(h.disposed(), 3)
  assert.equal(h.signal.aborted, true)
})

test("an event subscription that ends is re-established", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  const subscriptions = () => h.calls.filter((call) => call[0] === "subscribe").length
  assert.equal(subscriptions(), 1)

  h.events.end()
  await h.until(() => subscriptions() === 2, "resubscribe")
  assert.ok(h.logs.some((line) => line.includes("resubscribing")))

  h.push("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await h.until(() => h.calls.some((call) => call[0] === "form.create"), "dialog")
  await h.cleanup()
})

test("a disabled plugin registers nothing", async (t) => {
  const h = await setupHarness({ enabled: false })
  t.after(() => h.restore())
  assert.equal(h.hooks.size, 0)
  assert.equal(h.calls.length, 0)
  await h.cleanup()
})

test("malformed options are reported on stderr and replaced", async (t) => {
  const h = await setupHarness({ language: "fr", timeoutMs: "soon" })
  t.after(() => h.restore())
  assert.ok(h.logs.some((line) => line.startsWith("abort-confirm: language must be one of")))
  assert.ok(h.logs.some((line) => line.startsWith("abort-confirm: timeoutMs must be a non-negative number")))
  await h.cleanup()
})

test("a session that failed bypassing the hook is asked about and resumed on continue", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  h.push("session.execution.failed", { sessionID: "ses_main", error: ERROR })
  await h.until(() => h.calls.some((call) => call[0] === "form.create"), "dialog")
  h.push("form.replied", { id: "frm_1", sessionID: "ses_main", answer: { action: "continue" } })
  await h.until(() => h.calls.some((call) => call[0] === "synthetic"), "resume")
  const trigger = h.calls.find((call) => call[0] === "synthetic")[1]
  assert.equal(trigger.sessionID, "ses_main")
  assert.equal(trigger.metadata["abort-confirm"].trigger, true)

  // The context hook hides the trigger from the model.
  const context = { sessionID: "ses_main", messages: [{ id: "msg_1", role: "user", content: trigger.text, metadata: trigger.metadata }] }
  await h.hook("context")(context)
  assert.equal(context.messages.length, 0)
  await h.cleanup()
})

test("the retry hook holds the step until the user answers", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  const event = { sessionID: "ses_child", agent: "general", model: MODEL, error: ERROR, attempt: 2, decision: { retry: false } }
  const pending = h.hook("retry")(event)
  await h.until(() => h.calls.some((call) => call[0] === "form.create"), "dialog")
  assert.deepEqual(event.decision, { retry: false })
  h.push("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "continue-model" } })
  // The reply is processed asynchronously; the hold is waiting for a model switch shortly after.
  await new Promise((resolve) => setTimeout(resolve, 50))
  h.push("session.model.selected", { sessionID: "ses_child", model: { providerID: "other", id: "a" } })
  await pending
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
  await h.cleanup()
})

test("a hook callback that fails leaves OpenCode's decision and logs the error", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  h.ctx.session.get = async () => {
    throw new Error("database locked")
  }
  // The controller logs a failed read and carries on; the dialog is still created.
  const event = { sessionID: "ses_child", agent: "general", model: MODEL, error: ERROR, attempt: 2, decision: { retry: false } }
  const pending = h.hook("retry")(event)
  await h.until(() => h.calls.some((call) => call[0] === "form.create"), "dialog")
  h.push("form.replied", { id: "frm_1", sessionID: "ses_child", answer: { action: "stop" } })
  await pending
  assert.deepEqual(event.decision, { retry: false })
  assert.ok(h.logs.some((line) => line.includes("database locked")))
  await h.cleanup()
})

test("without the event API the hooks still register and the gap is reported", async (t) => {
  const h = await setupHarness({})
  t.after(() => h.restore())
  await h.cleanup()
  const logs = []
  const original = console.error
  console.error = (line) => logs.push(String(line))
  try {
    const ctx = { ...h.ctx, event: undefined }
    const cleanup = await plugin.setup(ctx)
    assert.equal(h.hooks.get("retry").length, 2, "the hooks are registered again for the new context")
    assert.ok(logs.some((line) => line.includes("event API unavailable")))
    await cleanup()
  } finally {
    console.error = original
  }
})

test("an OpenCode without session forms loads the plugin inactive with one message", async () => {
  const logs = []
  const original = console.error
  console.error = (line) => logs.push(String(line))
  try {
    const ctx = { options: {}, location: { directory: "/dir" }, session: { hook: async () => ({ dispose() {} }) } }
    const cleanup = await plugin.setup(ctx)
    assert.equal(cleanup, undefined)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /not available in this OpenCode version/)
  } finally {
    console.error = original
  }
})
