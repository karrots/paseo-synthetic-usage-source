import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { discover, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "synthetic",
    label: "Synthetic",
    icon: "icon.svg",
    providers: ["opencode"],
    locatorEnvKeys: ["OPENCODE_DB"],
    input: inputSchema,
    discover,
    fetch: fetchUsage,
  });
  return () => {};
}
