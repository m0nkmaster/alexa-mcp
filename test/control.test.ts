import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetch, Response } from "undici";
import { AlexaClient } from "../src/client.js";
import { authenticate } from "../src/auth.js";
import acknowledgement from "./fixtures/control-response.json";

vi.mock("undici", async importOriginal => ({ ...await importOriginal<typeof import("undici")>(), fetch: vi.fn() }));
vi.mock("../src/auth.js", () => ({ authenticate: vi.fn() }));
const api = vi.mocked(fetch);
const id = "amzn1.alexa.endpoint.fixture";
const lamp = { entityId: id, endpointId: id, friendlyName: "Spot 1", capabilities: ["brightness"] };
let client: AlexaClient;

beforeEach(() => {
  api.mockReset();
  vi.mocked(authenticate).mockReset().mockResolvedValue({ cookies: "fixture", csrf: "fixture" });
  client = new AlexaClient({ refreshToken: "fixture" });
});

describe("control acknowledgements", () => {
  it("preserves per-operation outcomes and order across GraphQL and Phoenix", async () => {
    api.mockImplementation(async url => String(url).endsWith("/graphql")
      ? Response.json(acknowledgement)
      : Response.json({ errors: [{ message: "offline" }] }));
    const result = await client.batchControlAppliancesCustom([
      { entityId: id, action: "setBrightness", brightness: 20 },
      { entityId: "opaque", action: "turnOff" },
      { entityId: id, action: "turnOff" },
    ]);
    expect(result.map(r => r.success)).toEqual([false, false, true]);
    expect(result[0].error).toContain("acknowledgement");
    expect(result[1].error).toContain("offline");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("reports a GraphQL error even on HTTP 200", async () => {
    api.mockResolvedValueOnce(Response.json({ errors: [{ message: "denied" }] }));
    expect(await client.batchControlAppliances([id], "turnOff"))
      .toEqual([{ entityId: id, success: false, error: "denied" }]);
  });
});

describe("room planning and status", () => {
  const group = { groupId: "room", name: "Kitchen", applianceCount: 3, type: "SPACE", chrEntityIds: ["fixture", "kettle", "stale"] };
  it("previews only room lights and sends one mutation for a multi-light room", async () => {
    vi.spyOn(client, "listDeviceGroupsWithAppliances").mockResolvedValue([group]);
    const kettle = { ...lamp, entityId: "amzn1.alexa.endpoint.kettle", endpointId: "amzn1.alexa.endpoint.kettle", friendlyName: "Kettle", capabilities: ["power"] };
    const inventory = vi.spyOn(client, "listAppliances").mockResolvedValue([lamp, kettle]);
    const preview = await client.controlAppliancesByPattern("kitchen lights", "turnOff", { dryRun: true });
    expect(preview.planned?.map(t => t.name)).toEqual(["Spot 1"]);
    expect(preview.unresolved).toEqual(["amzn1.alexa.endpoint.stale"]);
    expect(api).not.toHaveBeenCalled();
    inventory.mockResolvedValue([lamp, { ...kettle, friendlyName: "Lamp" }]);
    api.mockResolvedValueOnce(Response.json(acknowledgement));
    const actual = await client.controlAppliancesByGroup("Kitchen", "turnOff");
    expect(actual.controlled).toEqual(["Spot 1"]);
    expect(actual.partial).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("returns weak matches as suggestions and preserves duplicate names", async () => {
    vi.spyOn(client, "listDeviceGroupsWithAppliances").mockResolvedValue([]);
    vi.spyOn(client, "listAppliances").mockResolvedValue([
      lamp, { ...lamp, entityId: "second", endpointId: "second" },
    ]);
    await expect(client.controlAppliancesByPattern("spot light", "turnOff")).rejects.toThrow("Suggestions");
    await expect(client.resolveApplianceByName("Spot 1")).rejects.toThrow("second");
    expect((await client.resolveApplianceByName("second"))?.entityId).toBe("second");
    expect(api).not.toHaveBeenCalled();
  });

  it("reads room states once and reports unavailable and unresolved members", async () => {
    vi.spyOn(client, "listGroupMembers").mockResolvedValue({
      group: "Kitchen", groupId: "g", unresolved: ["stale"],
      members: [lamp, { ...lamp, entityId: "other", endpointId: "other" }],
    });
    api.mockResolvedValueOnce(Response.json([{ data: { endpoint: { id, features: [
      { properties: [{ brightnessStateValue: 0 }, { reachabilityStatusValue: "UNREACHABLE" }] },
    ] } } }, { errors: [{ message: "unavailable" }] }]));
    const status = await client.getGroupStatus("Kitchen");
    expect(status.members).toMatchObject([{ status: "observed", brightness: 0, isReachable: false }, { status: "unknown" }]);
    expect(status.unresolved).toEqual(["stale"]);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe("authentication recovery", () => {
  it("shares concurrent authentication and retries a rejected read once", async () => {
    api.mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ devices: [] }))
      .mockResolvedValueOnce(Response.json({ devices: [] }));
    await Promise.all([client.getDevices(), client.getDevices()]);
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("clears failed logins and never replays a rejected write", async () => {
    vi.mocked(authenticate).mockRejectedValueOnce(new Error("login failed"));
    await expect(client.getDevices()).rejects.toThrow("login failed");
    api.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(client.controlAppliance(id, "turnOff")).rejects.toThrow("403");
    expect(api).toHaveBeenCalledTimes(1);
    api.mockResolvedValueOnce(Response.json({ devices: [] }));
    await client.getDevices();
    expect(authenticate).toHaveBeenCalledTimes(3);
  });
});
