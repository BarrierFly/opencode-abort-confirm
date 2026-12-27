import test from "node:test"
import assert from "node:assert/strict"

import { createHold, createState, SignalBox } from "../src/state.ts"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test("buffers signals until they are taken", async () => {
  const box = new SignalBox()
  box.push("prompt")
  box.push("abandoned")
  assert.equal(await box.next(), "prompt")
  assert.equal(await box.next(), "abandoned")
})

test("hands a signal to a waiting consumer", async () => {
  const box = new SignalBox()
  const pending = box.next()
  await tick()
  box.push("model-selected")
  assert.equal(await pending, "model-selected")
})

test("arrived resolves only while a signal is waiting", async () => {
  const box = new SignalBox()
  let arrived = false
  const first = box.arrived().then(() => {
    arrived = true
  })
  await tick()
  assert.equal(arrived, false)
  box.push("prompt")
  await first
  assert.equal(arrived, true)
  assert.equal(await box.next(), "prompt")

  let second = false
  const again = box.arrived().then(() => {
    second = true
  })
  box.push("abandoned")
  await again
  assert.equal(second, true)
  assert.equal(await box.next(), "abandoned")
})

test("arrived stays pending across a signal handed straight to a consumer", async () => {
  const box = new SignalBox()
  const pending = box.next()
  let arrived = false
  void box.arrived().then(() => {
    arrived = true
  })
  box.push("prompt")
  assert.equal(await pending, "prompt")
  await tick()
  assert.equal(arrived, false)
})

test("createHold records what the dialog needs", () => {
  const state = createState()
  const child = createHold(state, {
    sessionID: "ses_child",
    kind: "retry",
    error: { type: "provider.timeout", message: "slow" },
    model: { providerID: "p", id: "m" },
    session: { id: "ses_child", parentID: "ses_root", title: "Investigate", agent: "general" },
    now: 42,
  })
  assert.equal(child.isChild, true)
  assert.equal(child.parentID, "ses_root")
  assert.equal(child.title, "Investigate")
  assert.equal(child.agent, "general")
  assert.equal(child.phase, "asking")
  assert.equal(child.createdAt, 42)
  assert.equal(state.holds.get("ses_child"), child)

  const main = createHold(state, { sessionID: "ses_root", kind: "reactive", error: { type: "x", message: "" } })
  assert.equal(main.isChild, false)
  assert.equal(main.parentID, undefined)
  assert.equal(main.model, undefined)
})
