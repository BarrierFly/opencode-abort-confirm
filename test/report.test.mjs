import test from "node:test"
import assert from "node:assert/strict"

import { applyContext, isTrigger, reportChildID } from "../src/report.ts"
import { MARKER, TRIGGER_TEXT } from "../src/shared.ts"
import { strings } from "../src/strings.ts"

const placeholder = strings("en").placeholder
const text = (value) => [{ type: "text", text: value }]
const user = (id, content, metadata) => ({ id, role: "user", content: text(content), metadata })
const report = (childID, state = "error") =>
  user(`msg_${childID}`, `<background-result kind="subagent" sessionID="${childID}" state="${state}">failed</background-result>`, {
    source: "subagent",
    childID,
    agent: "general",
    state,
  })
const trigger = (id) => user(id, TRIGGER_TEXT, { [MARKER]: { trigger: true } })

test("recognises the plugin's own triggers", () => {
  assert.equal(isTrigger(trigger("msg_t")), true)
  assert.equal(isTrigger(user("msg_a", TRIGGER_TEXT)), false)
  assert.equal(isTrigger(user("msg_b", "x", { [MARKER]: { decision: "continue" } })), false)
  assert.equal(isTrigger({ role: "user" }), false)
})

test("recognises subagent reports by their metadata", () => {
  assert.equal(reportChildID(report("ses_child")), "ses_child")
  assert.equal(reportChildID(user("msg_a", "<background-result>", { source: "shell" })), undefined)
  assert.equal(reportChildID(user("msg_b", "text", { source: "subagent" })), undefined)
  assert.equal(reportChildID(user("msg_c", "text")), undefined)
})

test("leaves an untouched context alone", () => {
  const messages = [user("msg_u", "prompt"), { id: "msg_a", role: "assistant", content: [{ type: "text", text: "hi" }] }]
  assert.equal(applyContext(messages, new Set(), placeholder), undefined)
  assert.equal(applyContext(messages, new Set(["ses_x"]), placeholder), undefined)
})

test("strips triggers so the model sees the request that failed", () => {
  const messages = [user("msg_u", "prompt"), { id: "msg_a", role: "assistant", content: [] }, trigger("msg_t")]
  const result = applyContext(messages, new Set(), placeholder)
  assert.equal(result.length, 2)
  assert.equal(result[1].id, "msg_a")
})

test("sets aside the report of a deferred child for the step it triggers", () => {
  const messages = [user("msg_u", "prompt"), { id: "msg_a", role: "assistant", content: text("waiting") }, report("ses_child")]
  const before = structuredClone(messages)
  const result = applyContext(messages, new Set(["ses_child"]), placeholder)
  assert.equal(result.length, 3)
  assert.deepEqual(result[2].content, text(placeholder))
  assert.equal(result[2].metadata.childID, "ses_child")
  assert.deepEqual(result.map((message) => message.content.map((part) => part.text)), [["prompt"], ["waiting"], [placeholder]])
  assert.deepEqual(messages, before, "rewriting must not mutate the stored report or its content parts")
  assert.equal(result[0], messages[0])
  assert.equal(result[1], messages[1])
  assert.equal(result[2].metadata, messages[2].metadata)
})

test("shows the report of a child that was not deferred", () => {
  const messages = [user("msg_u", "prompt"), report("ses_child")]
  assert.equal(applyContext(messages, new Set(["ses_other"]), placeholder), undefined)
})

test("shows a deferred report once later input exists", () => {
  const messages = [report("ses_child"), user("msg_u", "next prompt")]
  assert.equal(applyContext(messages, new Set(["ses_child"]), placeholder), undefined)
})

test("sets aside the trailing run of deferred reports", () => {
  const messages = [report("ses_a"), report("ses_b"), report("ses_c")]
  const result = applyContext(messages, new Set(["ses_a", "ses_c"]), placeholder)
  // ses_b is not deferred and the parent will act on it, so what precedes it is shown too.
  assert.ok(result[0].content[0].text.includes("background-result"))
  assert.ok(result[1].content[0].text.includes("background-result"))
  assert.deepEqual(result[2].content, text(placeholder))
  assert.equal(result.length, 3)
})

test("sets aside two deferred reports that arrive together", () => {
  const messages = [user("msg_u", "prompt"), report("ses_a"), report("ses_b")]
  const result = applyContext(messages, new Set(["ses_a", "ses_b"]), placeholder)
  assert.equal(result.length, 3)
  assert.deepEqual(result[0].content, text("prompt"))
  assert.deepEqual(result[1].content, text(placeholder))
  assert.deepEqual(result[2].content, text(placeholder))
})

test("sets aside a cancelled report of a deferred child as well", () => {
  const messages = [report("ses_child", "cancelled")]
  const result = applyContext(messages, new Set(["ses_child"]), placeholder)
  assert.deepEqual(result[0].content, text(placeholder))
})

test("a trigger in front of a deferred report is stripped before the tail is examined", () => {
  const messages = [report("ses_child"), trigger("msg_t")]
  const result = applyContext(messages, new Set(["ses_child"]), placeholder)
  assert.equal(result.length, 1)
  assert.deepEqual(result[0].content, text(placeholder))
})

test("sets aside a deferred report followed by a synthetic notice", () => {
  const notice = user("msg_n", "model-fallback: switched session ses_main from a/b to c/d", {
    "model-fallback": { notice: true },
  })
  const messages = [user("msg_u", "prompt"), report("ses_child"), notice]
  const result = applyContext(messages, new Set(["ses_child"]), placeholder)
  assert.equal(result.length, 3)
  assert.deepEqual(result[0].content, text("prompt"))
  assert.deepEqual(result[1].content, text(placeholder))
  assert.equal(result[1].metadata.childID, "ses_child")
  assert.equal(result[2], messages[2], "the notice itself is left untouched")
})

test("sets aside deferred reports separated by tail plugin triggers and notices", () => {
  const modelTrigger = user("msg_ft", "[model-fallback] resume", { "model-fallback": { trigger: true } })
  const notice = user("msg_n", "fallback notice", { "model-fallback": { notice: true } })
  const messages = [user("msg_u", "prompt"), report("ses_a"), modelTrigger, notice, report("ses_b")]
  const result = applyContext(messages, new Set(["ses_a", "ses_b"]), placeholder)
  assert.equal(result.length, 5)
  assert.deepEqual(result[1].content, text(placeholder))
  assert.deepEqual(result[4].content, text(placeholder))
  assert.equal(result[2], modelTrigger)
  assert.equal(result[3], notice)
})

test("recognises OpenCode's own synthetic shapes at the tail", () => {
  const flagged = user("msg_s", "synthetic notice", { synthetic: true })
  const nested = user("msg_n", "synthetic notice", { synthetic: { kind: "notice" } })
  const sourced = user("msg_src", "synthetic notice", { source: "synthetic" })
  for (const synthetic of [flagged, nested, sourced, { ...user("msg_t", "notice"), type: "synthetic" }]) {
    const messages = [report("ses_child"), synthetic]
    const result = applyContext(messages, new Set(["ses_child"]), placeholder)
    assert.equal(result.length, 2)
    assert.deepEqual(result[0].content, text(placeholder))
    assert.equal(result[1], synthetic)
  }
})

test("does not skip a message marked by a third-party plugin or a loose top-level flag", () => {
  const thirdPartyTrigger = user("msg_p", "real plugin message", { "some-plugin": { trigger: true } })
  const thirdPartyNotice = user("msg_q", "real plugin message", { "some-plugin": { notice: true } })
  const topLevelNotice = user("msg_r", "real message", { notice: true })
  const topLevelTrigger = user("msg_s", "real message", { trigger: true })
  const otherNote = user("msg_t", "real message", { "other-plugin": { notice: false } })
  for (const message of [thirdPartyTrigger, thirdPartyNotice, topLevelNotice, topLevelTrigger, otherNote]) {
    const messages = [report("ses_child"), message]
    assert.equal(applyContext(messages, new Set(["ses_child"]), placeholder), undefined)
  }
})

test("keeps skipping the abort-confirm marker and model-fallback trigger or notice", () => {
  const cases = [
    user("msg_a", "our marker", { "abort-confirm": { decision: "continue" } }),
    user("msg_b", "[model-fallback] resume", { "model-fallback": { trigger: true } }),
    user("msg_c", "model-fallback notice", { "model-fallback": { notice: true } }),
  ]
  for (const synthetic of cases) {
    const result = applyContext([report("ses_child"), synthetic], new Set(["ses_child"]), placeholder)
    assert.equal(result.length, 2)
    assert.deepEqual(result[0].content, text(placeholder))
    assert.equal(result[1], synthetic)
  }
  const notNotice = user("msg_d", "model-fallback data", { "model-fallback": { notice: false } })
  assert.equal(applyContext([report("ses_child"), notNotice], new Set(["ses_child"]), placeholder), undefined)
})

test("does not skip an unmarked or real user message after a deferred report", () => {
  // Even text that looks exactly like a plugin notice is a real user message without metadata.
  const lookalike = user("msg_u", "model-fallback: switched session ses_main from a/b to c/d")
  const unmarked = user("msg_v", "next prompt", { client: "tui" })
  for (const message of [lookalike, unmarked]) {
    const messages = [report("ses_child"), message]
    assert.equal(applyContext(messages, new Set(["ses_child"]), placeholder), undefined)
  }
})

test("does not skip messages before a trailing notice when a real user message follows the report", () => {
  const messages = [
    report("ses_child"),
    user("msg_u", "new user input"),
    user("msg_n", "fallback notice", { "model-fallback": { notice: true } }),
  ]
  assert.equal(applyContext(messages, new Set(["ses_child"]), placeholder), undefined)
})

test("handles an empty context", () => {
  assert.deepEqual(applyContext([], new Set(["ses_child"]), placeholder), undefined)
})

test("drops the failed step's trailing assistant message when resuming an output-limit failure", () => {
  const messages = [
    user("msg_u", "prompt"),
    { id: "msg_a1", role: "assistant", content: text("PART ") },
    user("msg_l1", "output limit"),
    { id: "msg_a2", role: "assistant", content: text("PART ") },
    trigger("msg_t"),
  ]
  const result = applyContext(messages, new Set(), placeholder, { stripFailedResponse: true })
  assert.deepEqual(
    result.map((message) => message.id),
    ["msg_u", "msg_a1", "msg_l1"],
  )
})

test("keeps the trailing assistant message when the failure did not store a partial response", () => {
  const messages = [
    user("msg_u", "prompt"),
    { id: "msg_a", role: "assistant", content: text("done") },
    trigger("msg_t"),
  ]
  const result = applyContext(messages, new Set(), placeholder)
  assert.deepEqual(
    result.map((message) => message.id),
    ["msg_u", "msg_a"],
  )
})

test("does not drop an assistant message without a resume trigger", () => {
  const messages = [
    user("msg_u", "prompt"),
    { id: "msg_a", role: "assistant", content: text("PART ") },
  ]
  assert.equal(applyContext(messages, new Set(), placeholder, { stripFailedResponse: true }), undefined)
})
