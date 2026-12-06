import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

it("saves new and existing credential files with owner-only permissions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "alexa-config-"));
  try {
    vi.doMock("node:os", () => ({ homedir: () => directory }));
    const { saveConfig, getConfigPath } = await import("../src/config-store.js");
    const config = { refreshToken: "fixture", domain: "amazon.de" as const };
    saveConfig(config);
    expect(statSync(getConfigPath()).mode & 0o777).toBe(0o600);
    chmodSync(getConfigPath(), 0o644);
    saveConfig(config);
    expect(statSync(getConfigPath()).mode & 0o777).toBe(0o600);
  } finally {
    vi.doUnmock("node:os");
    rmSync(directory, { recursive: true, force: true });
  }
});
