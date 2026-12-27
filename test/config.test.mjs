import test from "node:test"
import assert from "node:assert/strict"

import { resolveConfig } from "../src/config.ts"

test("defaults cover interactive use", () => {
  const { config, warnings } = resolveConfig(undefined)
  assert.deepEqual(warnings, [])
  assert.equal(config.enabled, true)
  assert.equal(config.language, "en")
  assert.equal(config.timeoutMs, 0)
  assert.equal(config.lastAttempt, 11)
  assert.equal(config.includeVariants, true)
})

test("accepts overrides", () => {
  const { config, warnings } = resolveConfig({
    enabled: false,
    language: "zh-CN",
    timeoutMs: 90_000.7,
    lastAttempt: 5,
    includeVariants: false,
  })
  assert.deepEqual(warnings, [])
  assert.deepEqual(config, {
    enabled: false,
    language: "zh-CN",
    timeoutMs: 90_000,
    lastAttempt: 5,
    includeVariants: false,
  })
})

test("recognises language aliases", () => {
  assert.equal(resolveConfig({ language: "zh" }).config.language, "zh-CN")
  assert.equal(resolveConfig({ language: "zh_CN" }).config.language, "zh-CN")
  assert.equal(resolveConfig({ language: " Chinese " }).config.language, "zh-CN")
  assert.equal(resolveConfig({ language: "EN" }).config.language, "en")
})

test("replaces malformed values with defaults and warns", () => {
  const { config, warnings } = resolveConfig({
    enabled: "yes",
    language: "fr",
    timeoutMs: -1,
    lastAttempt: 1,
    includeVariants: 1,
  })
  assert.equal(config.enabled, true)
  assert.equal(config.language, "en")
  assert.equal(config.timeoutMs, 0)
  assert.equal(config.lastAttempt, 11)
  assert.equal(config.includeVariants, true)
  assert.equal(warnings.length, 5)
  assert.ok(warnings.some((warning) => warning.startsWith("enabled must be a boolean")))
  assert.ok(warnings.some((warning) => warning.startsWith("language must be one of")))
  assert.ok(warnings.some((warning) => warning.startsWith("timeoutMs must be a non-negative number")))
  assert.ok(warnings.some((warning) => warning.startsWith("lastAttempt must be an integer")))
  assert.ok(warnings.some((warning) => warning.startsWith("includeVariants must be a boolean")))
})

test("non-object options fall back to defaults", () => {
  for (const value of ["x", 3, null, true]) {
    const { config, warnings } = resolveConfig(value)
    assert.deepEqual(warnings, [])
    assert.equal(config.enabled, true)
  }
})
