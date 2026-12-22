// Shaped like Claude Code's initialize reply, trimmed
export const INIT = {
  account: { email: "someone@example.com", organization: "Example Org", subscriptionType: "Claude Team" },
  models: [
    {
      value: "default",
      resolvedModel: "claude-opus-5-5",
      displayName: "Default (recommended)",
      description: "Opus 5.5 · Best for everyday, complex tasks",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "claude-sonnet-4-6", displayName: "Sonnet 4.6", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
    { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "" },
    { value: "claude-opus-4-1", displayName: "Opus 4.1", description: "", supportsEffort: true },
    { displayName: "No value" },
  ],
};
