import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import pkg from "../package.json";

it("serves tools from the package binary and recovers after initial configuration", async () => {
  const directory = mkdtempSync(join(tmpdir(), "alexa-serve-"));
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(pkg.bin["alexa-mcp"]), "serve"],
      env: { HOME: directory, ALEXA_REFRESH_TOKEN: "" },
    }));
    expect(client.getServerVersion()?.version).toBe(pkg.version);
    expect((await client.listTools()).tools.map(t => t.name)).toContain("alexa_group_status");
    const request = { name: "alexa_control_appliance", arguments: { entityId: "fixture", action: "setBrightness" } };
    expect((await client.callTool(request)).content).toMatchObject([{ text: expect.stringContaining("No refresh token") }]);
    mkdirSync(join(directory, ".alexa-mcp"));
    writeFileSync(join(directory, ".alexa-mcp/config.json"), JSON.stringify({ refreshToken: "fixture" }));
    expect((await client.callTool(request)).content).toMatchObject([{ text: expect.stringContaining("brightness required") }]);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
