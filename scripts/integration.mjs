/**
 * End-to-end check against a real OpenCode server and a local mock provider.
 *
 * Run with:
 *   OPENCODE_BIN=/path/to/opencode node scripts/integration.mjs
 *
 * Scenario 1 (main agent, hold): the mock rejects the first primary request
 * with HTTP 400, which OpenCode does not retry. The plugin must hold the step
 * in the retry hook and open a form. Replying "continue" must re-run the step
 * with exactly the same request body, which the mock then answers.
 *
 * Scenario 2 (subagent, stop): a child session hits the same rejection and
 * is held. While it is held the parent is not told of the failure; replying
 * "stop" ends the child, and the parent's next request must carry the failure
 * report as OpenCode normally delivers it.
 *
 * Scenario 3 (reactive): three `length` finishes exhaust OpenCode's output
 * limit continuations, a failure that never enters the retry hook. The plugin
 * must ask afterwards; "continue" starts an execution whose request matches
 * the truncated one (the resume trigger is stripped).
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { OpenCode } from "@opencode/client"

const repo = fileURLToPath(new URL("..", import.meta.url))
const opencode = process.env.OPENCODE_BIN ?? "opencode"
const work = await mkdtemp(path.join(tmpdir(), "abort-confirm-integration-"))
const project = path.join(work, "project")
const providerDir = path.join(work, "provider")
for (const dir of [project, providerDir]) await mkdir(dir, { recursive: true })

const env = {
  ...process.env,
  XDG_DATA_HOME: path.join(work, "data"),
  XDG_CONFIG_HOME: path.join(work, "config"),
  XDG_STATE_HOME: path.join(work, "state"),
  XDG_CACHE_HOME: path.join(work, "cache"),
  OPENCODE_LOG_LEVEL: "error",
}
delete env.OPENCODE_CONFIG
delete env.OPENCODE_CONFIG_CONTENT
delete env.OPENCODE_PASSWORD

const requests = []
/** Which answers the mock gives, with a counter per kind of answer. */
const scenario = { mode: "reject", spawned: 0, rejections: 0, childRejections: 0, truncations: 0 }

function textOf(value) {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(textOf).join(" ")
  if (value && typeof value === "object") return Object.values(value).map(textOf).join(" ")
  return ""
}

function userText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages
    .filter((message) => message.role === "user")
    .map((message) => textOf(message.content))
    .join("\n")
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ""
  return message.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
}

const mock = createServer(async (request, response) => {
  try {
    let body = ""
    for await (const chunk of request) body += chunk
    const data = body ? JSON.parse(body) : {}

    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "test", object: "model" }] }))
      return
    }
    if (!request.url?.includes("/chat/completions") || data.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          id: "chatcmpl-ac",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: data.model ?? "test",
          choices: [{ index: 0, message: { role: "assistant", content: "DONE" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        }),
      )
      return
    }

    const text = userText(data)
    const kind = text.includes("CHILD_MARKER") ? "child" : text.includes("SPAWN_CHILD") ? "parent" : "main"
    requests.push({ kind, body: data })

    let content = "DONE"
    let finish = "stop"
    let toolCalls
    const reject = () => {
      response.writeHead(400, { "content-type": "application/json" })
      response.end(
        JSON.stringify({ error: { type: "invalid_request_error", message: "rejected by the abort-confirm test" } }),
      )
    }

    if (scenario.mode === "reject") {
      // The first request is rejected; OpenCode does not retry a 400.
      if (scenario.rejections++ === 0) return reject()
    } else if (scenario.mode === "subagent") {
      if (kind === "parent" && !text.includes("background-result") && scenario.spawned++ === 0) {
        toolCalls = [
          {
            index: 0,
            id: "call_child",
            type: "function",
            function: {
              name: "subagent",
              arguments: JSON.stringify({
                agent: process.env.ABORT_CONFIRM_SUBAGENT ?? "general",
                description: "Abort confirm child",
                prompt: "CHILD_MARKER Return CHILD_DONE.",
              }),
            },
          },
        ]
        content = ""
        finish = "tool_calls"
      } else if (kind === "child" && scenario.childRejections++ === 0) {
        return reject()
      }
    } else if (scenario.mode === "truncate" && kind === "main" && scenario.truncations++ < 3) {
      content = "PART "
      finish = "length"
    }

    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    const chunk = (delta, finishReason = null) =>
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-ac",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: data.model ?? "test",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          usage,
        })}\n\n`,
      )
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    chunk({ role: "assistant" })
    if (toolCalls) chunk({ tool_calls: toolCalls })
    else chunk({ content })
    chunk({}, finish)
    response.end("data: [DONE]\n\n")
  } catch (error) {
    response.writeHead(500, { "content-type": "text/plain" })
    response.end(String(error))
  }
})

function wait(check, label, timeout = 30_000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await check()
        if (value) return resolve(value)
      } catch {
        // Startup and projection may still be pending.
      }
      if (Date.now() - start >= timeout) return reject(new Error(`Timed out: ${label}`))
      setTimeout(tick, 100)
    }
    void tick()
  })
}

async function listMessages(sessionID) {
  const messages = []
  let cursor
  do {
    const page = await client.message.list(cursor ? { sessionID, cursor, limit: 100 } : { sessionID, order: "asc", limit: 100 })
    messages.push(...page.data)
    cursor = page.cursor?.next
  } while (cursor)
  return messages
}

async function pendingForm(sessionID) {
  return wait(async () => {
    const forms = await client.session.form.list({ sessionID })
    return forms.find((form) => form.metadata?.["abort-confirm"])
  }, `form of ${sessionID}`)
}

const finalAssistant = (messages) => messages.filter((message) => message.type === "assistant").at(-1)

let child
let serverLog = ""
let client

try {
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve))
  const mockPort = mock.address().port

  const fixture = await readFile(path.join(repo, "fixtures/provider.mjs"), "utf8")
  await writeFile(path.join(providerDir, "index.mjs"), fixture)
  await writeFile(
    path.join(providerDir, "package.json"),
    JSON.stringify({ name: "ac-test-provider", type: "module", exports: { ".": "./index.mjs" } }),
  )
  await writeFile(
    path.join(project, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "ac-test/test",
        plugins: [repo, { package: providerDir, options: { baseURL: `http://127.0.0.1:${mockPort}/v1` } }],
      },
      null,
      2,
    ),
  )

  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  child = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.on("data", (data) => (serverLog += data))
  child.stderr.on("data", (data) => (serverLog += data))
  // A missing binary surfaces here, not as an exit: the wait for the server then times out with this hint.
  child.on("error", (error) => {
    serverLog += `\n[could not start ${opencode}: ${error.code ?? error.message}. OPENCODE_BIN must point at the OpenCode executable itself, not at the npm shim on PATH.]\n`
  })
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) serverLog += `\n[server exited with ${code}]\n`
  })

  const password = await wait(() => {
    const match = serverLog.match(/server password (\S+)/)
    return match?.[1]
  }, "server credentials")
  env.OPENCODE_PASSWORD = password

  const baseUrl = `http://127.0.0.1:${port}`
  client = OpenCode.make({
    baseUrl,
    fetch: (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set("Authorization", `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`)
      return fetch(url, { ...init, headers })
    },
  })

  await wait(() => client.server.info(), "server startup")
  await wait(
    async () => {
      const inventory = await client.plugin.list({ location: { directory: project } })
      return inventory.data.some((info) => info.id === "abort-confirm" && info.state.status === "active")
    },
    "plugin activation",
  )

  // -------------------------------------------------------------------------
  // Scenario 1: main agent, held in the retry hook, continued as-is
  // -------------------------------------------------------------------------
  scenario.mode = "reject"
  const main = await client.session.create({ title: "Abort confirm main" })
  await client.session.prompt({ sessionID: main.id, text: "Please answer." })

  const mainForm = await pendingForm(main.id)
  assert.match(mainForm.metadata.message, /rejected by the abort-confirm test/)
  assert.equal(mainForm.fields[0].options.length, 3, "a main agent is offered three actions")
  // While the dialog is open the session is still busy and has not failed.
  const busy = await client.session.get({ sessionID: main.id })
  assert.equal(busy.outcome, undefined, "the execution must not have ended while the dialog is open")
  await client.session.form.reply({ sessionID: main.id, formID: mainForm.id, answer: { action: "continue" } })
  await client.session.wait({ sessionID: main.id })

  const mainMessages = await listMessages(main.id)
  const mainFinal = finalAssistant(mainMessages)
  assert.ok(mainFinal, "main session produced no assistant message")
  assert.equal(mainFinal.error, undefined, `main assistant failed: ${JSON.stringify(mainFinal.error)}`)
  assert.match(messageText(mainFinal), /DONE/)
  const mainRequests = requests.filter((request) => request.kind === "main")
  assert.equal(mainRequests.length, 2, `expected 2 main model calls, got ${mainRequests.length}`)
  assert.deepEqual(mainRequests[0].body.messages, mainRequests[1].body.messages, "the retry must resend the same request")

  // -------------------------------------------------------------------------
  // Scenario 2: subagent stops; the parent is told while it was held, and
  // reads the failure report once it is stopped
  // -------------------------------------------------------------------------
  requests.length = 0
  scenario.mode = "subagent"
  const root = await client.session.create({ title: "Abort confirm subagent" })
  await client.session.prompt({ sessionID: root.id, text: "SPAWN_CHILD" })
  const childSession = await wait(async () => {
    const page = await client.session.list({ parentID: root.id, order: "asc", limit: 10 })
    return page.data[0]
  }, "subagent child session")
  const childForm = await pendingForm(childSession.id)
  assert.equal(childForm.fields.length, 1, "stopping has no return choice")
  assert.notEqual((await client.session.get({ sessionID: root.id })).outcome, "failed")
  assert.ok(
    !requests.some((request) => request.kind === "parent" && userText(request.body).includes('state="error"')),
    "while the child is held, the parent is not told of the failure",
  )
  await client.session.form.reply({ sessionID: childSession.id, formID: childForm.id, answer: { action: "stop" } })
  await client.session.wait({ sessionID: childSession.id })
  await wait(() => requests.some((request) => request.kind === "parent" && userText(request.body).includes('state="error"')), "parent woken with the report")
  assert.equal((await client.session.get({ sessionID: childSession.id })).outcome, "failed")

  // Stop takes OpenCode's normal path: the report reaches the parent's model untouched.
  const afterReport = requests.filter((request) => request.kind === "parent").at(-1)
  const afterText = userText(afterReport.body)
  assert.ok(afterText.includes('kind="subagent"') && afterText.includes('state="error"'), "the parent reads the failure report")
  assert.ok(!afterText.includes("set aside by the user"), "nothing is set aside when the user stops the subagent")
  const childMessages = await listMessages(childSession.id)
  assert.ok(finalAssistant(childMessages)?.error, "the child step is recorded as failed")

  // -------------------------------------------------------------------------
  // Scenario 3: a failure that bypasses the retry hook is handled afterwards
  // -------------------------------------------------------------------------
  requests.length = 0
  scenario.mode = "truncate"
  scenario.truncations = 0
  const reactive = await client.session.create({ title: "Abort confirm reactive" })
  await client.session.prompt({ sessionID: reactive.id, text: "Please write a long answer." })
  const reactiveForm = await pendingForm(reactive.id)
  assert.match(reactiveForm.metadata.message, /output-limit/)
  const beforeContinue = requests.filter((request) => request.kind === "main")
  assert.equal(beforeContinue.length, 3, "three truncated responses exhaust the continuation allowance")
  await client.session.form.reply({ sessionID: reactive.id, formID: reactiveForm.id, answer: { action: "continue" } })
  await client.session.wait({ sessionID: reactive.id })

  const reactiveMessages = await listMessages(reactive.id)
  const reactiveFinal = finalAssistant(reactiveMessages)
  assert.equal(reactiveFinal.error, undefined, `reactive assistant failed: ${JSON.stringify(reactiveFinal.error)}`)
  assert.match(messageText(reactiveFinal), /DONE/)
  const reactiveRequests = requests.filter((request) => request.kind === "main")
  assert.equal(reactiveRequests.length, 4, `expected 4 main model calls, got ${reactiveRequests.length}`)
  assert.deepEqual(
    reactiveRequests[2].body.messages,
    reactiveRequests[3].body.messages,
    "the resumed execution must send the request of the truncated step",
  )
  assert.ok(
    !userText(reactiveRequests[3].body).includes("[abort-confirm] resume"),
    "the resume trigger must not reach the model",
  )

  console.log("PASS: abort-confirm integration (hold, subagent stop, reactive)")
  console.log(`  workdir: ${work}`)
} catch (error) {
  console.error("FAIL: abort-confirm integration")
  console.error(`  workdir: ${work}`)
  console.error(`  ${error?.stack ?? error}`)
  if (serverLog) console.error(`  server log:\n${serverLog.slice(-4000)}`)
  process.exitCode = 1
} finally {
  try {
    child?.kill()
  } catch {
    // ignore
  }
  if (child && child.exitCode === null) {
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 3000))])
  }
  try {
    await new Promise((resolve) => mock.close(resolve))
  } catch {
    // ignore
  }
  if (process.exitCode === 0) {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}
