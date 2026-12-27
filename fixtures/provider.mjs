import { Plugin, Provider, Model } from "@opencode/plugin"

// Test-only provider. All inference is served by the local mock HTTP server.
export default Plugin.define({
  id: "abort-confirm.test-provider",
  async setup(context) {
    const providerID = Provider.ID.make("ac-test")
    const model = {
      ...Model.Info.default(providerID, Model.ID.make("test")),
      name: "Abort Confirm Test",
      limit: { context: 128000, output: 4096 },
      cost: [],
    }
    const alt = {
      ...Model.Info.default(providerID, Model.ID.make("alt")),
      name: "Abort Confirm Alt",
      limit: { context: 128000, output: 4096 },
      cost: [],
    }
    await context.provider.transform((editor) =>
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Abort Confirm Test",
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: context.options.baseURL },
        },
        models: [model, alt],
      }),
    )
  },
})
