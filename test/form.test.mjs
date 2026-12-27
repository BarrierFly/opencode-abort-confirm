import test from "node:test"
import assert from "node:assert/strict"

import { buildFormFields, buildFormMetadata, dialogMessage, errorSummary, parseAnswer } from "../src/form.ts"
import { ACTION_CONTINUE, ACTION_CONTINUE_MODEL, ACTION_STOP, FIELD_ACTION, MARKER } from "../src/shared.ts"
import { strings } from "../src/strings.ts"

const en = strings("en")
const model = { providerID: "test", id: "model", variant: "high" }

test("a main agent gets the three actions", () => {
  const fields = buildFormFields({ isChild: false, model }, en)
  assert.equal(fields.length, 1)
  const action = fields[0]
  assert.equal(action.key, FIELD_ACTION)
  assert.equal(action.type, "string")
  assert.equal(action.required, true)
  assert.deepEqual(
    action.options.map((option) => option.value),
    [ACTION_CONTINUE, ACTION_CONTINUE_MODEL, ACTION_STOP],
  )
  assert.equal(action.options[0].description, en.continueDescription("test/model#high"))
  assert.equal(action.options[2].description, en.stopDescriptionMain)
})

test("a subagent gets the same three actions; stop says the failure is reported to the parent", () => {
  const fields = buildFormFields({ isChild: true, model }, en)
  assert.equal(fields.length, 1)
  assert.deepEqual(
    fields[0].options.map((option) => option.value),
    [ACTION_CONTINUE, ACTION_CONTINUE_MODEL, ACTION_STOP],
  )
  assert.equal(fields[0].options[2].description, en.stopDescriptionChild)
  assert.match(en.stopDescriptionChild, /reports the failure to its parent/)
})

test("every condition names an earlier field and one of its options", () => {
  for (const isChild of [false, true]) {
    const fields = buildFormFields({ isChild, model }, en)
    for (const [index, field] of fields.entries()) {
      for (const when of field.when ?? []) {
        const target = fields.slice(0, index).find((candidate) => candidate.key === when.key)
        assert.ok(target, `condition of ${field.key} must reference an earlier field`)
        assert.ok(target.options.some((option) => option.value === when.value))
      }
    }
  }
})

test("the metadata carries the marker and a readable message", () => {
  const metadata = buildFormMetadata(
    { isChild: true, title: "Investigate bug", agent: "general", model, error: { type: "provider.rate-limit", message: "Too many\nrequests", status: 429 } },
    en,
  )
  assert.equal(metadata[MARKER].child, true)
  assert.equal(metadata[MARKER].phase, "asking")
  assert.equal(metadata.message, "Error: provider.rate-limit · HTTP 429: Too many requests\nInvestigate bug · Subagent · general · Model test/model#high")
})

test("dialog message without optional facts", () => {
  assert.equal(dialogMessage({ isChild: false, error: { type: "unknown", message: "x" } }, en), "Error: unknown: x\nMain agent")
})

test("error summary is one trimmed line", () => {
  assert.equal(errorSummary({ type: "provider.timeout", message: "  a  b\n c " }), "provider.timeout: a b c")
  assert.equal(errorSummary({ type: "", message: "boom" }), "boom")
  assert.equal(errorSummary(undefined), "unknown error")
  const long = errorSummary({ type: "t", message: "x".repeat(5000) })
  assert.equal(Array.from(long).length, 600)
  assert.ok(long.endsWith("…"))
})

test("parses each action", () => {
  assert.equal(parseAnswer({ action: ACTION_CONTINUE }), ACTION_CONTINUE)
  assert.equal(parseAnswer({ action: ACTION_CONTINUE_MODEL }), ACTION_CONTINUE_MODEL)
  assert.equal(parseAnswer({ action: ACTION_STOP }), ACTION_STOP)
})

test("a reply without an action is no reply, which the caller treats as stop", () => {
  assert.equal(parseAnswer(undefined), undefined)
  assert.equal(parseAnswer({}), undefined)
  assert.equal(parseAnswer({ action: "something-else" }), undefined)
  assert.equal(parseAnswer({ action: ["continue"] }), undefined)
})

test("both languages have the same shape", () => {
  for (const language of ["en", "zh-CN"]) {
    const t = strings(language)
    assert.ok(t.formTitle.length > 0)
    assert.ok(t.continueDescription("a/b").includes("a/b"))
    assert.ok(t.pickerSwitched("a/b").includes("a/b"))
  }
})
