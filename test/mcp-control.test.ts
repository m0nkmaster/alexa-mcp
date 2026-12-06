import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AlexaClient } from "../src/client.js";
import { registerAlexaTools } from "../src/mcp-tools.js";

it("exposes previews on both room tools and returns failed custom operations", async () => {
  const alexa = new AlexaClient({ refreshToken: "fixture" });
  const plan = { controlled: [], errors: [], unresolved: ["stale"], success: true, partial: false,
    planned: [{ endpointId: "fixture", name: "Lamp", resolved: true }] };
  const group = vi.spyOn(alexa, "controlAppliancesByGroup").mockResolvedValue(plan);
  const pattern = vi.spyOn(alexa, "controlAppliancesByPattern").mockResolvedValue(plan);
  vi.spyOn(alexa, "batchControlAppliancesCustom").mockResolvedValue([
    { entityId: "fixture", success: false, error: "offline" },
  ]);
  const server = new McpServer({ name: "fixture", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  registerAlexaTools(server, async () => alexa);
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(a), server.connect(b)]);
    for (const [tool, param] of [
      ["alexa_control_group", "group"], ["alexa_control_by_group", "groupName"], ["alexa_control_by_pattern", "pattern"],
    ]) {
      const response = await client.callTool({ name: tool, arguments: { [param]: "Kitchen", state: "off", dryRun: true } });
      expect(response.content).toMatchObject([{ text: JSON.stringify(plan) }]);
    }
    expect(group).toHaveBeenCalledWith("Kitchen", "turnOff", { lightsOnly: true, dryRun: true });
    expect(pattern).toHaveBeenCalledWith("Kitchen", "turnOff", { dryRun: true });
    const failure = await client.callTool({ name: "alexa_batch_control_appliances_custom",
      arguments: { requests: [{ entityId: "fixture", action: "turnOff" }] } });
    expect(failure.isError).toBe(true);
    expect(failure.content).toMatchObject([{ text: expect.stringContaining("offline") }]);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
