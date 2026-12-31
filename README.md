# opencode-abort-confirm

When any OpenCode 2 session — the main agent's or a subagent's — is about to abort with an error, this plugin holds it and asks what to do instead of letting the run end:

- **Continue with the original model**: the failed step is re-run as-is (same messages, tools and system prompt).
- **Continue with another model**: you pick a model with OpenCode's own picker; the step is re-run as-is on it and the session keeps that model.
- **Stop the session**: the execution ends with the error; a subagent reports to its parent as OpenCode normally does.

Until you choose *stop*, nothing is reported to the parent: a subagent waiting at the dialog does not wake its main agent, and one you continue does not tell it of the failure.

Built against **OpenCode 2.6.7** (plugin types and server source). It needs session forms, which exist from OpenCode 2.6.

## Why a plugin is needed

OpenCode retries a failed model call up to ten times, then ends the execution with an error. A subagent that ends reports to its parent session, and that report wakes the parent. There is no built-in way to intervene between "given up" and "ended".

The plugin uses the session `retry` hook, which runs inside the failing step before the execution ends. While the hook waits for the user, the session stays busy: no model call, no termination, no report. This is the only point at which a subagent can be stopped from reporting.

## What it does

1. **Asks before the step gives up.** The `retry` hook is called on every failed model attempt. The plugin asks when OpenCode has decided not to retry (`decision.retry === false`), or on the last attempt its retry policy still schedules. Transient failures that OpenCode retries on its own never show a dialog.
2. **Continues as-is.** "Continue" returns `{ retry: true, delay: 0 }`: OpenCode re-runs the same step with the same messages. "Continue with another model" waits until the session's model is switched (OpenCode publishes `session.model.selected`), then does the same.
3. **Asks afterwards for failures that bypass the hook.** Output-limit and empty-response exhaustion, compaction failures, certificate errors and a spent retry budget end the execution without consulting the hook. The plugin listens for `session.execution.failed` and asks then. "Continue" admits a synthetic message that starts a new execution; the `context` hook strips that message and, for output-limit and empty-response exhaustion, the failed step's trailing partial or empty assistant message, so the model sees exactly the request that failed.
4. **Keeps a failing subagent's report from the parent while the plugin holds it, and after a continue.** A failure that bypasses the hook ends the execution before the plugin can ask, and OpenCode delivers the failure report to the parent at once; a plugin cannot stop that. For the step the report triggers, the plugin replaces it in the parent's context with a short note that tells the parent to carry on with its own work or, if none is pending, to end its turn. This holds while the dialog is open and, if you continue, until the child's next execution ends some other way. *Stop* takes the normal path: the plugin shows the report again and wakes the parent to read it.
5. **Keeps a dismissed dialog parked.** Closing the dialog (Esc, or a client cancel) keeps the session held without asking again. A new message to the session gives the failed step up so the message runs; stopping the session ends it as usual. For a subagent, the report of the step given up is set aside, as after a continue.
6. **Closes a dialog that is no longer needed.** When the session starts retrying or a new step, when its model changes, when another plugin takes over (a fresh model-fallback `switching` claim), or when another window handles the dialog, the dialog closes without deciding anything: it is treated as no new action, leaving OpenCode's own decision and any fallback takeover in place. The same applies to the TUI model picker: when one window picks or dismisses it, or the session moves on, the pickers in other windows close without switching a model or continuing the session.

## The dialog

| Choice | Main agent | Subagent |
| --- | --- | --- |
| Continue with the original model | Retry the step as-is. | Same. Nothing is reported to the parent. |
| Continue with another model | OpenCode's model picker opens for this session; retry as-is once the model is switched. | Same; the picker switches the child session's model. |
| Stop the session | The execution ends with the error, as without the plugin. | Same; the failure report is delivered to the parent as OpenCode normally does. |

The dialog is an OpenCode session form. The TUI shows it while you view the failing session or any of its ancestors, and marks the session tab for attention. Its message shows the error type, status and message, the session title, the agent and the model.

> **Plugin order matters.** OpenCode calls session hooks in the order plugins appear in the `plugins` array, so that order determines which plugin's decision is final. When using related plugins together (for example rate-limit retry, model fallback, abort-confirm, or output-limit retry), set their order in the configuration to match the priority you expect.

## Install locally

Add the plugin directory to `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "D:/workspaces/opencode/abort confirm/opencode-abort-confirm"
  ]
}
```

OpenCode loads the package through its `exports` field, so the compiled `dist/` directory is used. The repository already contains the built files. To rebuild after changing the source:

```powershell
npm install
npm run build
```

No separate installation into OpenCode is required. Relative paths resolve from the configuration file that contains them; use `/` or escaped backslashes on Windows.

### Options

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "D:/workspaces/opencode/abort confirm/opencode-abort-confirm",
      "options": {
        "language": "zh-CN",
        "timeoutMs": 0
      }
    }
  ]
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | `false` loads the plugin without registering anything. |
| `language` | `"en"` \| `"zh-CN"` | `"en"` | Language of the dialog labels, the notes injected into a model's context and the TUI picker. |
| `timeoutMs` | `number` | `0` | How long a dialog may stay unanswered before the session ends as it would without the plugin (a subagent's failure report is then delivered). `0` waits forever. Set a value for unattended runs. |
| `lastAttempt` | `integer` | `11` | The retry-hook attempt from which the plugin treats the step as about to be given up. `11` is the last hook call of OpenCode 2.6.x's ten-retry policy. |
| `includeVariants` | `boolean` | `true` | Whether the TUI model picker lists reasoning variants (`provider/model#high`) as separate entries. |

Malformed options are reported on stderr and replaced with the default.

### The TUI entry

The package has a second entry (`./tui`) that the OpenCode TUI loads. When the server entry creates its form, the TUI entry syncs the session's forms from the API into the TUI store: OpenCode publishes plugin-created `form.created` events without a location, and the TUI ignores those, so without the sync the dialog would only appear after the session is reopened. When you choose "Continue with another model", the TUI entry opens OpenCode's own searchable select dialog over the models the TUI knows and switches the held session's model; the server part resumes the step. Every TUI window that saw the form opens its own picker; once one of them switches the model or reports the choice, the others close themselves without switching a model or continuing the session. Without the TUI entry — another client, or the TUI part not loaded — switch the session's model yourself, for example with `/model`; the plugin continues as soon as the model changes. For a subagent, switch the child session's model.

## Behaviour notes and limits

- **A set-aside report is an approximation.** It applies when a subagent fails without passing the retry hook: OpenCode delivers the report inside its own settlement code, with no hook, and the plugin can only rewrite what the parent's model sees. If the parent is idle, it still runs one model step whose only input is the placeholder; the step is cheap and the model is told to end its turn. If the parent is busy with work of its own, the placeholder reaches it at its next step and tells it to carry on with that work and leave the report alone. The set-aside ends when you stop the subagent — the plugin then shows the report and wakes the parent to read it — when the subagent's next execution ends some other way (it succeeds, or you stop it by hand, which reports "cancelled" as OpenCode does), or when the plugin is reloaded.
- **Ten holds per step.** The retry hook runs at most ten times per step, so each "Continue" uses one of OpenCode's attempts. Once the budget is spent the step fails for good; the plugin then asks afterwards (point 3 above) and "Continue" starts a new execution with a fresh budget. For a subagent, that failure has already been reported and the report is set aside.
- **A rare race on failures that bypass the hook.** The plugin marks a child's report as "to be set aside" at `session.step.failed`, the earliest event of a failing step, and again when the execution fails. The mark is set a few scheduler ticks after the event; the parent's request needs several database round trips. The plugin wins this race in practice, but a parent that reads its context before the mark is set sees the real report.
- **A parked session is busy.** After a dismissed dialog the session shows as running until you message or stop it. Stopping a parked subagent reports "cancelled" to the parent, as OpenCode does for any stop.
- **The model switch is persistent.** "Continue with another model" changes the session's model for the rest of the session, like the model picker does.
- **Together with a model-fallback plugin.** In the `retry` hook both decide in the same call chain: this plugin asks only once the fallback plugin has run out of models and left the decision at "do not retry". Failures that bypass the hook are handled through the event stream, which has no plugin order, so the two plugins hand off through session metadata: model-fallback publishes `metadata["model-fallback"].claim = { state: "switching" | "declined", at: <epoch ms> }`, and a claim is fresh while `now - at <= 30000` ms (30 s TTL); an older claim is treated as absent. Only `provider.*` failures take part — every other failure asks directly. On a provider failure this plugin reads the claim from the session snapshot: a fresh `switching` claim keeps the dialog hidden and waits event-driven without polling; a missing, expired or `declined` claim triggers one re-read right before the dialog opens. During the hidden wait a fresh `declined` claim (through `session.metadata.updated`) or the claim's TTL running out opens the dialog, while a new execution or step or a model change silently cancels it as a fallback takeover; a subagent's failure report stays set aside as usual. If a fresh `switching` claim arrives while the dialog is open or while waiting for a model pick, the dialog and picker are closed silently and the failure is abandoned without resuming. **This claim contract is shared with the model-fallback repository; change both plugins together.** Both plugins write different keys of the session metadata read-modify-write without a transaction, so concurrent writes can drop a key; the worst case is that this plugin reads the claim as missing and opens the dialog as usual.
- **Dialogs close when the session moves on.** A scheduled retry (`session.retry.scheduled`), a new step or execution, a model switch, a deletion or a new user message closes the open dialog and the model picker without deciding anything; the retry hook or reactive handler then leaves OpenCode's own decision or the other plugin's takeover in place. A retry hook that is still reading its session when such an event arrives does not open a dialog. A user's own dismissal of the dialog still parks the session, and dismissing the model picker still continues on the session's current model.
- **What counts as a synthetic notice in the parent's context.** When the context rewrite scans the end of the parent's context for deferred subagent reports, it skips only this plugin's marker, model-fallback's `metadata["model-fallback"]` `trigger: true`/`notice: true` flags, and OpenCode's own synthetic shapes (`type: "synthetic"`, `source: "synthetic"`, `metadata.synthetic`). A flag under any other plugin's metadata, or a loose top-level `trigger`/`notice`, is treated as real input so a third-party message is never hidden.
- **Unattended runs cannot answer.** `opencode run` has no dialog. Set `timeoutMs` or `enabled: false` there.
- **Reloading the plugin** releases every held session to OpenCode's own decision and forgets every set-aside report.
- **The event stream reconnects.** If OpenCode's event subscription ends or fails, the plugin logs it and subscribes again with backoff. Events published while it was disconnected are missed.
- **Older OpenCode versions.** Without session forms (before 2.6) the plugin logs one line and stays inactive.

## Development

Requires Node.js 22.18+.

```powershell
npm install
npm run typecheck
npm test
npm run build
```

The unit tests cover the options, the dialog, the context rewrites (including dropping the failed step's partial response), the signal queue, the server-side controller (hold, parked, timeout, model switch, reactive path, set-aside reports, event subscription reconnect) and the TUI entry (including syncing plugin forms into the TUI store).

The end-to-end check starts an isolated OpenCode server with a local mock provider and verifies a held main agent continued as-is, a held subagent was stopped and its parent then read the failure report, and a failure that bypassed the hook:

```powershell
$env:OPENCODE_BIN = "C:/path/to/opencode-2.6.7.exe"
npm run test:integration
```

`OPENCODE_BIN` must point at an OpenCode 2.6.x executable file, not at the `opencode` shim an npm install puts on PATH (with an npm install on Windows, that is `%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.exe`). The integration test uses temporary XDG directories and does not modify the user's OpenCode configuration.

## License

MIT
