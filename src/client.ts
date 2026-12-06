import { getConfig, type Domain } from "./config.js";
import { authenticate, type AlexaCredentials } from "./auth.js";
import { fetch, type RequestInit, type Response } from "undici";
import {
  AmbiguousMatchError,
  controlResultFlags,
  matchByName,
  resolveUniqueMatch,
} from "./match.js";

export { AmbiguousMatchError } from "./match.js";

export interface Device {
  accountName: string;
  serialNumber: string;
  deviceType: string;
  deviceFamily: string;
  deviceOwnerCustomerId: string;
  online: boolean;
  capabilities?: string[];
}

export interface Appliance {
  entityId: string;
  /** GraphQL endpoint ID (amzn1.alexa.endpoint.*) when available from layout; used for eu-api control */
  endpointId?: string;
  applianceId?: string;
  friendlyName: string;
  friendlyDescription?: string;
  applianceTypes?: string[];
  isReachable?: boolean;
  /** Amazon customer ID of the account that owns this device (for profile matching) */
  deviceOwnerCustomerId?: string;
  /** Alexa interface capabilities (e.g., Alexa.BrightnessController, Alexa.ColorTemperatureController) */
  capabilities?: string[];
}

export interface Routine {
  automationId: string;
  name: string;
  sequence: unknown;
  status?: string;
  type?: string;
}

export interface DeviceGroup {
  name: string;
  groupId: string;
  type: string;
  applianceCount: number;
}

export interface DeviceGroupWithAppliances extends DeviceGroup {
  /** Chr entity IDs (UUIDs) for direct control; use as amzn1.alexa.endpoint.{id} for GraphQL. */
  chrEntityIds: string[];
}

export interface GroupMembersResult {
  group: string;
  groupId: string;
  members: Appliance[];
  /** Stale group endpoint IDs that no longer resolve to a known appliance. */
  unresolved: string[];
}

export interface ControlTarget {
  name: string;
  endpointId: string;
  resolved: boolean;
}

export interface GroupControlResult {
  controlled: string[];
  errors: string[];
  unresolved: string[];
  success: boolean;
  partial: boolean;
  /** Present when dryRun: planned targets without controlling. */
  planned?: ControlTarget[];
}

export interface AudioGroup {
  id: string;
  name: string;
  members: Array<{ deviceType: string; dsn: string; speakerChannel: string }>;
}

export interface ClientOptions {
  refreshToken: string;
  domain?: Domain;
}

interface EndpointState {
  status: "unknown" | "observed";
  brightness?: number;
  colorTemperatureInKelvin?: number;
  powerState?: string;
  isReachable?: boolean;
}
interface StateResponse {
  errors?: unknown[];
  data?: {
    endpoint?: {
      id?: string;
      features?: Array<{
        properties?: Array<{
          brightnessStateValue?: number;
          colorTemperatureInKelvinStateValue?: number;
          powerStateValue?: string;
          reachabilityStatusValue?: string;
        }>;
      }>;
    };
  };
}

type ControlAction = "turnOn" | "turnOff" | "setBrightness" | "setColorTemperature";
interface ControlRequest {
  entityId: string;
  action: ControlAction;
  brightness?: number;
  colorTemperatureInKelvin?: number;
}
interface ControlResult {
  entityId: string;
  success: boolean;
  error?: string;
}

export class AlexaClient {
  private auth?: Promise<AlexaCredentials>;
  private discovery?: Promise<Appliance[]>;
  private inventory?: { appliances: Appliance[]; expires: number };
  private readonly refreshToken: string;
  private readonly domain: Domain;

  constructor(options: ClientOptions) {
    this.refreshToken = options.refreshToken;
    this.domain = options.domain ?? "amazon.co.uk";
  }

  private async authenticatedFetch(url: string, init: RequestInit, retryRead: boolean): Promise<Response> {
    const auth = this.auth ??= authenticate({
      refreshToken: this.refreshToken, domain: this.domain,
    }).catch((error) => {
      this.auth = undefined;
      throw error;
    });
    const { cookies, csrf } = await auth;
    const response = await fetch(url, {
      ...init, headers: { ...init.headers, Cookie: cookies, csrf },
    });
    if (response.status === 401 || response.status === 403) {
      if (this.auth === auth) this.auth = undefined;
      await response.text();
      if (retryRead) return this.authenticatedFetch(url, init, false);
      throw new Error(`Alexa authorization rejected (HTTP ${response.status})`);
    }
    return response;
  }

  /** Low-level app API request (eu-api / na-api). */
  private async request<T = unknown>(opts: {
    method: "GET" | "POST" | "PUT";
    url: string;
    body?: unknown;
    throwOnError: boolean;
    errorPrefix?: string;
    extraHeaders?: Record<string, string>;
    readOnly?: boolean;
  }): Promise<T> {
    const config = getConfig(this.domain);
    const fullUrl = `${config.appApiBase.replace(/\/$/, "")}${opts.url.startsWith("/") ? opts.url : "/" + opts.url}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...opts.extraHeaders,
    };
    const init: RequestInit = {
      method: opts.method,
      headers,
    };
    if (opts.body !== undefined && opts.method !== "GET") {
      init.body = JSON.stringify(opts.body);
    }
    const res = await this.authenticatedFetch(fullUrl, init, opts.readOnly ?? opts.method === "GET");
    const text = await res.text();
    if (process.env.ALEXA_DEBUG) {
      const bodyPreview = text.slice(0, 500);
      console.error(`[alexa-mcp] ${opts.method} ${fullUrl} → ${res.status} (${text.length}b): ${bodyPreview}`);
    }
    if (!res.ok) {
      if (opts.throwOnError) {
        const prefix = opts.errorPrefix ?? "API error ";
        throw new Error(`${prefix}${res.status}: ${text.slice(0, 200)}`);
      }
      return {} as T;
    }
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return {} as T;
    }
  }

  /** GET from app API. Returns {} on failure (non-throwing). */
  private async getFromAppApi(url: string): Promise<unknown> {
    return this.request({ method: "GET", url, throwOnError: false });
  }

  /** GET app endpoint. Throws on failure. */
  private async getApp(url: string): Promise<unknown> {
    return this.request({ method: "GET", url, throwOnError: true });
  }

  /** POST app endpoint. Throws on failure. */
  private async postApp(url: string, body: unknown): Promise<unknown> {
    return this.request({ method: "POST", url, body, throwOnError: true });
  }

  /** PUT app endpoint. Throws on failure. */
  private async putApp(url: string, body: unknown): Promise<unknown> {
    return this.request({ method: "PUT", url, body, throwOnError: true });
  }

  /** POST to app API (e.g. control-media-session). Throws on failure. */
  private async postFromAppApi(url: string, body: unknown): Promise<{ ok: boolean; data?: unknown }> {
    const data = await this.request<unknown>({
      method: "POST",
      url,
      body,
      throwOnError: true,
      errorPrefix: "Media API error ",
    });
    return { ok: true, data };
  }

  /**
   * GET /api/smarthome/v1/presentation/devices/control — layout IDs to capabilities.
   * Returns layout keys (endpoint IDs like amzn1.alexa.endpoint.*) when available.
   */
  private async fetchLayouts(): Promise<string[]> {
    try {
      const data = (await this.getFromAppApi(
        "/api/smarthome/v1/presentation/devices/control"
      )) as { layouts?: Record<string, unknown> };
      const layouts = data?.layouts;
      if (layouts && typeof layouts === "object") {
        return Object.keys(layouts);
      }
    } catch {
      // ignore
    }
    return [];
  }

  /** GraphQL fragment used by the Alexa app to query endpoint features/capabilities. */
  private static readonly ENDPOINT_FEATURES_QUERY = `query EndpointFeaturesQuery($endpointId: String!) {
  endpoint(id: $endpointId) {
    id
    enablement
    features {
      name
      properties {
        __typename
        name
        type
        accuracy
        ... on Brightness { brightnessStateValue }
        ... on ColorTemperature { colorTemperatureInKelvinStateValue }
        ... on Power { powerStateValue }
        ... on Reachability { reachabilityStatusValue }
      }
      __typename
      name
      instance
    }
    __typename
  }
}`;

  /**
   * Fetch capabilities for a set of endpoint IDs using batched GraphQL endpoint() queries.
   * Returns a map of endpoint ID to array of feature names (e.g. "brightness", "colorTemperature", "power").
   */
  private async fetchEndpointCapabilities(endpointIds: string[]): Promise<Map<string, string[]>> {
    const capabilitiesMap = new Map<string, string[]>();
    if (endpointIds.length === 0) return capabilitiesMap;

    try {
      const batch = endpointIds.map(AlexaClient.stateQuery);

      const results = await this.postGraphqlBatch(batch);

      for (const result of results) {
        const r = result as { data?: { endpoint?: { id?: string; features?: Array<{ name?: string }> } } };
        const endpoint = r?.data?.endpoint;
        if (!endpoint?.id || !endpoint.features) continue;
        const features = endpoint.features
          .map((f) => f.name)
          .filter((n): n is string => !!n && n !== "endpointHealth" && n !== "connectivity");
        if (features.length > 0) {
          capabilitiesMap.set(endpoint.id, features);
        }
      }
    } catch {
      // ignore — capabilities are best-effort
    }
    return capabilitiesMap;
  }

  /**
   * POST /nexus/v1/graphql (eu-api) — power/brightness control. Uses endpointId (amzn1.alexa.endpoint.*).
   * Uses setEndpointFeatures mutation (matches Alexa mobile app); updatePowerFeatureForEndpoints can fail silently.
   */
  private async graphqlBatchControl(requests: ControlRequest[]): Promise<ControlResult[]> {
    const featureControlRequests = requests.map(({ entityId: endpointId, action: featureOperationName, brightness, colorTemperatureInKelvin }) => {
      if (featureOperationName === "setBrightness") {
        if (brightness === undefined) throw new Error("brightness required for setBrightness");
        return { endpointId, featureOperationName, featureName: "brightness", payload: { brightness } };
      }
      if (featureOperationName === "setColorTemperature") {
        if (colorTemperatureInKelvin === undefined) throw new Error("colorTemperatureInKelvin required for setColorTemperature");
        return { endpointId, featureOperationName, featureName: "colorTemperature", payload: { colorTemperatureInKelvin } };
      }
      return { endpointId, featureOperationName, featureName: "power" };
    });
    const result = await this.postGraphql({
      operationName: "batchSetEndpointFeatures",
      variables: { input: { featureControlRequests } },
      query: `mutation batchSetEndpointFeatures($input: SetEndpointFeaturesInput!) {
        setEndpointFeatures(setEndpointFeaturesInput: $input) {
          featureControlResponses { endpointId featureOperationName code }
          errors { code message featureOperationName }
        }
      }`,
    }) as {
      errors?: { message: string }[];
      data?: { setEndpointFeatures?: {
        errors?: { message: string }[];
        featureControlResponses?: { endpointId: string; featureOperationName: string; code: string }[];
      } };
    };
    const mutation = result?.data?.setEndpointFeatures;
    const errors = [...(result?.errors ?? []), ...(mutation?.errors ?? [])].map(e => e.message).join(", ");
    const responses = [...mutation?.featureControlResponses ?? []];
    return requests.map(({ entityId, action }) => {
      const i = responses.findIndex(r => r.endpointId === entityId && r.featureOperationName === action);
      const code = i < 0 ? undefined : responses.splice(i, 1)[0].code;
      return code === "SUCCESS" ? { entityId, success: true }
        : { entityId, success: false, error: code || errors || "No acknowledgement for operation" };
    });
  }

  /** POST to nexus/v1/graphql with app-like headers (matches Alexa mobile app). */
  private async postGraphql(body: { operationName: string; variables: Record<string, unknown>; query: string }): Promise<unknown> {
    return this.request({
      method: "POST",
      url: "/nexus/v1/graphql",
      body,
      throwOnError: true,
      errorPrefix: "GraphQL ",
      readOnly: body.operationName === "EndpointFeaturesQuery",
      extraHeaders: this.graphqlHeaders(),
    });
  }

  /** Batch GraphQL requests (array of operations); used for fetching friendly names. */
  private async postGraphqlBatch(
    bodies: Array<{ operationName: string; variables: Record<string, unknown>; query: string }>
  ): Promise<unknown[]> {
    if (bodies.length === 0) return [];
    const result = await this.request<unknown[]>({
      method: "POST",
      url: "/nexus/v1/graphql",
      body: bodies,
      throwOnError: true,
      errorPrefix: "GraphQL batch ",
      readOnly: true,
      extraHeaders: this.graphqlHeaders(),
    });
    return Array.isArray(result) ? result : [];
  }

  private graphqlHeaders(): Record<string, string> {
    return {
      "x-amzn-client": "AlexaApp",
      "x-amzn-build-version": "2.2.706594",
      "x-amzn-os-name": "ios",
      "x-amzn-devicetype": "phone",
      "x-amzn-devicetype-id": "A2IVLV5VM2W81",
      "x-amzn-marketplace-id": "A1F83G8C2ARO7P",
      "User-Agent": "Alexa/2.2.706594 CFNetwork/3860.500.111 Darwin/25.4.0",
      Accept: "*/*",
    };
  }

  /** GraphQL ControlPageBanner query returns friendlyNameObject.value.text. */
  private static readonly FRIENDLY_NAME_QUERY = `query ControlPageBanner($endpointId: String!) {
    endpoint(id: $endpointId) {
      id
      friendlyNameObject { value { text __typename } __typename }
      __typename
    }
  }`;

  /** Batch-fetch friendly names for endpoint IDs. Returns map endpointId -> friendlyName. */
  private async fetchFriendlyNames(endpointIds: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const amzn = endpointIds.filter((id) => id.startsWith("amzn1."));
    if (amzn.length === 0) return map;
    const bodies = amzn.map((endpointId) => ({
      operationName: "ControlPageBanner",
      variables: { endpointId },
      query: AlexaClient.FRIENDLY_NAME_QUERY,
    }));
    const results = await this.postGraphqlBatch(bodies);
    for (const result of results) {
      const r = result as { data?: { endpoint?: { id?: string; friendlyNameObject?: { value?: { text?: string } } } } } | undefined;
      const id = r?.data?.endpoint?.id;
      const text = r?.data?.endpoint?.friendlyNameObject?.value?.text;
      if (id && text) map.set(id, text);
    }
    return map;
  }

  /**
   * POST /api/smarthome/v2/endpoints — used by the Alexa app for device list.
   * Returns endpoints array; names may be encrypted (we use serialNumber as display when missing).
   */
  private async fetchSmarthomeV2Endpoints(): Promise<{ data: unknown; status: number }> {
    const config = getConfig(this.domain);
    const url = `${config.appApiBase.replace(/\/$/, "")}/api/smarthome/v2/endpoints`;
    const res = await this.authenticatedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json; charset=utf-8",
        "Accept-Language": config.locale + "," + config.locale + ";q=1.0",
        "User-Agent": "AppleWebKit PitanguiBridge/2.2.706594.0 (iPhone; iOS)",
      },
      body: JSON.stringify({ endpointContexts: ["GROUP"] }),
    }, true);
    const text = await res.text();
    if (process.env.ALEXA_DEBUG) {
      console.error(`[alexa-mcp] POST ${url} → ${res.status} (body length ${text.length})`);
    }
    if (!res.ok) {
      return { data: {}, status: res.status };
    }
    if (!text.trim()) {
      return { data: {}, status: res.status };
    }
    try {
      return { data: JSON.parse(text) as unknown, status: res.status };
    } catch {
      return { data: {}, status: res.status };
    }
  }

  async getDevices(): Promise<Device[]> {
    const data = (await this.getFromAppApi("/api/devices-v2/device?cached=true")) as { devices?: Device[] };
    const devices = data?.devices ?? [];
    return devices.map((d) => ({
      accountName: d.accountName,
      serialNumber: d.serialNumber,
      deviceType: d.deviceType,
      deviceFamily: d.deviceFamily,
      deviceOwnerCustomerId: d.deviceOwnerCustomerId,
      online: d.online,
    }));
  }

  async resolveDevice(deviceQuery: string): Promise<Device | null> {
    const devices = await this.getDevices();
    const bySerial = devices.find((d) => d.serialNumber === deviceQuery);
    if (bySerial) return bySerial;
    return resolveUniqueMatch(devices, deviceQuery, (d) => d.accountName);
  }

  async speak(
    deviceSerial: string,
    deviceType: string,
    customerId: string,
    text: string
  ): Promise<void> {
    const config = getConfig(this.domain);
    const sequence = {
      "@type": "com.amazon.alexa.behaviors.model.Sequence",
      startNode: {
        "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode",
        type: "Alexa.Speak",
        operationPayload: {
          deviceType,
          deviceSerialNumber: deviceSerial,
          customerId,
          locale: config.locale,
          textToSpeak: text,
        },
      },
    };
    await this.postApp("/api/behaviors/preview", {
      behaviorId: "PREVIEW",
      sequenceJson: JSON.stringify(sequence),
      status: "ENABLED",
    });
  }

  async announce(customerId: string, text: string): Promise<void> {
    const config = getConfig(this.domain);
    const sequence = {
      "@type": "com.amazon.alexa.behaviors.model.Sequence",
      startNode: {
        "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode",
        type: "AlexaAnnouncement",
        operationPayload: {
          expireAfter: "PT5S",
          content: [
            {
              locale: config.locale,
              display: { title: "Announcement", body: text },
              speak: { type: "text", value: text },
            },
          ],
          target: { customerId },
        },
      },
    };
    await this.postApp("/api/behaviors/preview", {
      behaviorId: "PREVIEW",
      sequenceJson: JSON.stringify(sequence),
      status: "ENABLED",
    });
  }

  async command(
    deviceSerial: string,
    deviceType: string,
    customerId: string,
    text: string
  ): Promise<void> {
    const config = getConfig(this.domain);
    const sequence = {
      "@type": "com.amazon.alexa.behaviors.model.Sequence",
      startNode: {
        "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode",
        type: "Alexa.TextCommand",
        skillId: "amzn1.ask.1p.tellalexa",
        operationPayload: {
          deviceType,
          deviceSerialNumber: deviceSerial,
          customerId,
          locale: config.locale,
          text,
        },
      },
    };
    await this.postApp("/api/behaviors/preview", {
      behaviorId: "PREVIEW",
      sequenceJson: JSON.stringify(sequence),
      status: "ENABLED",
    });
  }

  /** Best-effort display name for write results without another discovery request. */
  cachedApplianceName(id: string): string | undefined {
    if (!this.inventory || this.inventory.expires <= Date.now()) return undefined;
    return this.inventory.appliances.find(a => a.entityId === id)?.friendlyName;
  }

  async listAppliances(): Promise<Appliance[]> {
    if (this.inventory && this.inventory.expires > Date.now()) return this.inventory.appliances;
    this.discovery ??= this.discoverAppliances().then(appliances => {
      if (appliances.length && appliances.every(a => a.capabilities?.length)) {
        this.inventory = { appliances, expires: Date.now() + 30_000 };
      }
      return appliances;
    }).finally(() => { this.discovery = undefined; });
    return this.discovery;
  }

  private async discoverAppliances(): Promise<Appliance[]> {
    const [r, rawLayoutKeys] = await Promise.all([this.fetchSmarthomeV2Endpoints(), this.fetchLayouts()]);
    const layoutIds = rawLayoutKeys
      .filter((id) => id.startsWith("amzn1.") || /^[0-9a-f-]{36}$/i.test(id))
      .map((id) => (id.startsWith("amzn1.") ? id : `amzn1.alexa.endpoint.${id}`));
    const [capabilitiesMap, friendlyNames] = await Promise.all([
      this.fetchEndpointCapabilities(layoutIds), this.fetchFriendlyNames(layoutIds),
    ]);

    const parseSmarthomeV2Response = (
      data: unknown,
      endpointIds?: string[],
      friendlyNames?: Map<string, string>,
      capabilities?: Map<string, string[]>
    ): Appliance[] => {
      const d = data as {
        endpoints?: Array<{
          __type?: string;
          identifier?: { deviceType?: string; deviceSerialNumber?: string };
          serialNumber?: string;
          deviceType?: string;
          deviceAccountId?: string;
          deviceOwnerCustomerId?: string;
        }>;
      };
      const endpoints = d.endpoints ?? [];
      return endpoints.map((ep, i) => {
        const serial = ep.serialNumber ?? ep.identifier?.deviceSerialNumber ?? "";
        const deviceType = ep.deviceType ?? ep.identifier?.deviceType ?? "";
        const endpointId = endpointIds && i < endpointIds.length ? endpointIds[i] : undefined;
        const friendlyName =
          (endpointId && friendlyNames?.get(endpointId)) ?? serial;
        const caps = endpointId && capabilities ? capabilities.get(endpointId) : undefined;
        return {
          entityId: endpointId ?? serial,
          endpointId,
          applianceId: ep.deviceAccountId ?? serial,
          friendlyName,
          applianceTypes: deviceType ? [deviceType] : [],
          deviceOwnerCustomerId: ep.deviceOwnerCustomerId,
          capabilities: caps,
        };
      });
    };

    const endpoints = (r.data as { endpoints?: unknown[] })?.endpoints ?? [];
    const useLayoutIds =
      layoutIds.length === endpoints.length && layoutIds.length > 0;

    if (r.status !== 200) {
      if (layoutIds.length === 0) return [];
      return layoutIds.map((endpointId) => ({
        entityId: endpointId,
        endpointId,
        applianceId: endpointId,
        friendlyName: friendlyNames.get(endpointId) ?? endpointId,
        applianceTypes: [] as string[],
        capabilities: capabilitiesMap.get(endpointId),
      }));
    }

    let appliances: Appliance[];
    if (useLayoutIds) {
      appliances = parseSmarthomeV2Response(r.data, layoutIds, friendlyNames, capabilitiesMap);
    } else if (layoutIds.length > 0) {
      appliances = layoutIds.map((endpointId) => ({
        entityId: endpointId,
        endpointId,
        applianceId: endpointId,
        friendlyName: friendlyNames.get(endpointId) ?? endpointId,
        applianceTypes: [] as string[],
        capabilities: capabilitiesMap.get(endpointId),
      }));
    } else {
      appliances = parseSmarthomeV2Response(r.data, undefined, undefined, capabilitiesMap);
    }
    const filtered = AlexaClient.filterSmartHomeAppliances(appliances);
    return filtered.map((a) => ({
      endpointId: a.endpointId,
      entityId: a.endpointId ?? a.entityId,
      friendlyName: a.friendlyName,
      capabilities: a.capabilities,
    }));
  }

  /**
   * Filter out non-device endpoints from the raw layout list.
   * Removes Fire TV apps (package names), Alexa scenes, Echo devices,
   * VSK endpoints, FireTV launchers, and other non-controllable entries.
   */
  private static filterSmartHomeAppliances(appliances: Appliance[]): Appliance[] {
    const appPackagePattern = /^(com\s|uk\s|org\s)/i;
    const nonDeviceNames = /^(firetv launcher|alexa vsk at unknown)$/i;
    const echoOnlyCaps = new Set(["speaker", "bluetooth", "temperatureSensor", "motionSensor", "detectionEvents"]);
    return appliances.filter((a) => {
      const name = a.friendlyName?.trim() ?? "";
      const caps = a.capabilities ?? [];
      if (appPackagePattern.test(name)) return false;
      if (nonDeviceNames.test(name)) return false;
      if (caps.length === 0) return false;
      if (caps.every((c) => echoOnlyCaps.has(c))) return false;
      return true;
    });
  }

  /**
   * Resolve smart home device by friendly name.
   * Matching priority: exact > startsWith > contains. Ambiguous matches throw AmbiguousMatchError.
   * Last resort: unique reverse match (query contains a short device name).
   */
  async resolveApplianceByName(name: string): Promise<Appliance | null> {
    const appliances = await this.listAppliances();
    const byId = appliances.find(a => a.entityId === name || a.endpointId === name);
    if (byId) return byId;
    const matches = matchByName(appliances, name, a => a.friendlyName);
    if (matches.status === "ambiguous") {
      throw new AmbiguousMatchError(name, matches.items.map(a => `${a.friendlyName} (${a.entityId})`));
    }
    if (matches.status === "matched") return matches.item;
    const q = name.toLowerCase().trim();
    const reverse = appliances.filter((a) => {
      const fn = a.friendlyName?.toLowerCase().trim() ?? "";
      return fn.length > 2 && q.includes(fn);
    });
    if (reverse.length === 1) return reverse[0];
    if (reverse.length > 1) {
      throw new AmbiguousMatchError(
        name,
        reverse.map((a) => a.friendlyName ?? a.entityId)
      );
    }
    return null;
  }

  /**
   * Resolve smart home devices by pattern (e.g. "kitchen lights").
   * Requires all words. Weaker matches are suggestions only.
   */
  async resolveAppliancesByPattern(pattern: string): Promise<Appliance[]> {
    const appliances = await this.listAppliances();
    const words = pattern.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const matchWord = (fn: string, w: string): boolean => {
      if (fn.includes(w)) return true;
      if (w.length > 1 && w.endsWith("s") && fn.includes(w.slice(0, -1))) return true; // "lights" → "light"
      if (!w.endsWith("s") && fn.includes(w + "s")) return true; // "light" → "lights"
      return false;
    };
    const andMatches = appliances.filter((a) => {
      const fn = a.friendlyName?.toLowerCase() ?? "";
      return words.every((w) => matchWord(fn, w));
    });
    if (andMatches.length > 0) return andMatches;
    const candidates = appliances.filter(a => words.some(w => matchWord(a.friendlyName.toLowerCase(), w)));
    if (candidates.length) throw new AmbiguousMatchError(pattern, candidates.map(a => `${a.friendlyName} (${a.entityId})`));
    return [];
  }

  /**
   * Control all appliances matching a pattern (e.g. "kitchen lights").
   * Uses direct GraphQL/phoenix control—avoids profile/account issues from voice commands.
   * Returns names of controlled devices, errors, and success/partial flags.
   */
  async controlAppliancesByPattern(
    pattern: string,
    action: "turnOn" | "turnOff",
    options?: { dryRun?: boolean }
  ): Promise<GroupControlResult> {
    const room = pattern.trim().replace(/\s+(lights?|lamps?|bulbs?)$/i, "");
    const groups = await this.listDeviceGroupsWithAppliances();
    const exact = groups.filter(g => g.name.toLowerCase() === room.toLowerCase());
    if (exact.length) {
      if (exact.length > 1) throw new AmbiguousMatchError(room, exact.map(g => g.groupId));
      return this.controlGroup(exact[0], action, options);
    }
    const appliances = await this.resolveAppliancesByPattern(pattern);
    const targets = appliances.map(a => ({ name: a.friendlyName, endpointId: a.endpointId ?? a.entityId, resolved: true }));
    return this.controlTargets(targets, action, [], options?.dryRun);
  }

  async controlAppliance(
    entityId: string,
    action: "turnOn" | "turnOff" | "setBrightness" | "setColorTemperature",
    brightness?: number,
    colorTemperatureInKelvin?: number
  ): Promise<void> {
    if (entityId.startsWith("amzn1.alexa.endpoint.")) {
      const [result] = await this.graphqlBatchControl([{ entityId, action, brightness, colorTemperatureInKelvin }]);
      if (!result.success) throw new Error(result.error);
      return;
    }
    const params: Record<string, unknown> = { action };
    if (action === "setBrightness") {
      if (brightness === undefined)
        throw new Error("brightness required for setBrightness");
      params.brightness = brightness;
    }
    if (action === "setColorTemperature") {
      if (colorTemperatureInKelvin === undefined)
        throw new Error("colorTemperatureInKelvin required for setColorTemperature");
      params.colorTemperatureInKelvin = colorTemperatureInKelvin;
    }
    const result = await this.putApp("/api/phoenix/state", {
      controlRequests: [
        {
          entityId,
          entityType: "APPLIANCE",
          parameters: params,
        },
      ],
    }) as {
      controlResponses?: { entity?: { entityId?: string }; code?: string }[];
      errors?: { code?: string; message?: string }[];
    };
    if (result.errors?.length) throw new Error(result.errors.map(e => e.message ?? e.code).join(", "));
    const ack = result.controlResponses?.find(r => r.entity?.entityId === entityId);
    if (!ack || (ack.code && ack.code !== "SUCCESS")) throw new Error(ack?.code ?? "No acknowledgement for operation");
  }

  async setBrightness(entityId: string, brightness: number): Promise<void> {
    await this.controlAppliance(entityId, "setBrightness", brightness);
  }

  async setColorTemperature(entityId: string, colorTemperatureInKelvin: number): Promise<void> {
    await this.controlAppliance(entityId, "setColorTemperature", undefined, colorTemperatureInKelvin);
  }

  async batchControlAppliances(entityIds: string[], action: ControlAction, brightness?: number, colorTemperatureInKelvin?: number) {
    return this.batchControlAppliancesCustom(entityIds.map(entityId => ({ entityId, action, brightness, colorTemperatureInKelvin })));
  }

  /** Preserve request order, including multiple operations on one endpoint. */
  async batchControlAppliancesCustom(requests: ControlRequest[]): Promise<ControlResult[]> {
    const graphql = requests.filter(r => r.entityId.startsWith("amzn1.alexa.endpoint."));
    const batch = graphql.length ? this.graphqlBatchControl(graphql).catch(error =>
      graphql.map(({ entityId }) => ({ entityId, success: false, error: String(error) }))
    ) : [];
    let index = 0;
    return Promise.all(requests.map(async request => {
      const { entityId, action, brightness, colorTemperatureInKelvin } = request;
      if (entityId.startsWith("amzn1.alexa.endpoint.")) {
        const j = index++;
        return (await batch)[j];
      }
      try {
        await this.controlAppliance(entityId, action, brightness, colorTemperatureInKelvin);
        return { entityId, success: true };
      } catch (error) {
        return { entityId, success: false, error: String(error) };
      }
    }));
  }

  /** Get full automation (includes sequence) from app API. Used for run. */
  async getAutomation(automationId: string): Promise<{ automationId: string; name?: string; sequence?: unknown; sequenceJson?: string } | null> {
    try {
      const data = (await this.getApp(
        `/api/behaviors/automations/${encodeURIComponent(automationId)}`
      )) as { automationId?: string; name?: string; sequence?: unknown; sequenceJson?: string };
      if (!data?.automationId) return null;
      return {
        automationId: data.automationId,
        name: data.name,
        sequence: data.sequence,
        sequenceJson:
          typeof data.sequenceJson === "string"
            ? data.sequenceJson
            : data.sequence != null
              ? JSON.stringify(data.sequence)
              : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * List Appliance members of a named room/space group.
   * Separates resolved appliances from unresolved/stale group endpoint IDs.
   * Returns null if no group matches.
   */
  async listGroupMembers(groupName: string): Promise<GroupMembersResult | null> {
    const groups = await this.listDeviceGroupsWithAppliances();
    const group = resolveUniqueMatch(groups, groupName, (g) => g.name);
    if (!group) return null;
    return this.groupMembers(group);
  }

  private async groupMembers(group: DeviceGroupWithAppliances): Promise<GroupMembersResult> {
    const appliances = await this.listAppliances();
    const uuidToAppliance = new Map<string, Appliance>();
    for (const a of appliances) {
      const eid = a.endpointId ?? a.entityId;
      if (eid) {
        const uuid = eid.replace("amzn1.alexa.endpoint.", "");
        uuidToAppliance.set(uuid.toLowerCase(), a);
      }
    }
    const members: Appliance[] = [];
    const unresolved: string[] = [];
    for (const chrId of group.chrEntityIds) {
      const app = uuidToAppliance.get(chrId.replace("amzn1.alexa.endpoint.", "").toLowerCase());
      if (app) {
        members.push(app);
      } else {
        const endpointId = chrId.includes(".") ? chrId : `amzn1.alexa.endpoint.${chrId}`;
        unresolved.push(endpointId);
      }
    }
    return {
      group: group.name,
      groupId: group.groupId,
      members,
      unresolved,
    };
  }

  /** GET /api/phoenix/group — room/space groups (Living room, Kitchen, etc.) with appliance membership. */
  async listDeviceGroups(): Promise<DeviceGroup[]> {
    const groups = await this.listDeviceGroupsWithAppliances();
    return groups.map(({ chrEntityIds, ...g }) => ({ ...g, applianceCount: chrEntityIds.length }));
  }

  /** Like listDeviceGroups but includes chrEntityIds for each group (from chrEndpoints). */
  async listDeviceGroupsWithAppliances(): Promise<DeviceGroupWithAppliances[]> {
    const data = (await this.getApp("/api/phoenix/group")) as {
      applianceGroups?: Array<{
        name?: string;
        groupId?: string;
        type?: string;
        chrEndpoints?: Array<{ entityId?: string }>;
      }>;
    };
    const groups = data?.applianceGroups ?? [];
    return groups.map((g) => {
      const chrEntityIds = (g.chrEndpoints ?? [])
        .map((e) => e.entityId)
        .filter((id): id is string => !!id);
      return {
        name: g.name ?? "",
        groupId: g.groupId ?? "",
        type: g.type ?? "SPACE",
        applianceCount: chrEntityIds.length,
        chrEntityIds,
      };
    });
  }

  /**
   * Control appliances in a room/space group by name (e.g. "Kitchen").
   * Uses chrEntityIds from phoenix group → amzn1.alexa.endpoint.{id} for GraphQL.
   * lightsOnly (default true) uses lighting capabilities and friendly names.
   * Unresolved/stale endpoint IDs are skipped by default (reported in `unresolved`);
   * pass includeUnresolved to attempt control on raw IDs.
   */
  async controlAppliancesByGroup(
    groupName: string,
    action: "turnOn" | "turnOff",
    options?: { lightsOnly?: boolean; includeUnresolved?: boolean; dryRun?: boolean }
  ): Promise<GroupControlResult> {
    const groups = await this.listDeviceGroupsWithAppliances();
    const group = resolveUniqueMatch(groups, groupName, (g) => g.name);
    if (!group) {
      throw new Error(`Group not found: "${groupName}". Use list_device_groups to see groups.`);
    }
    return this.controlGroup(group, action, options);
  }

  private async controlGroup(group: DeviceGroupWithAppliances, action: "turnOn" | "turnOff",
    options?: { lightsOnly?: boolean; includeUnresolved?: boolean; dryRun?: boolean }) {
    const { members, unresolved } = await this.groupMembers(group);
    const targets = members.filter(a => options?.lightsOnly === false || AlexaClient.isLight(a))
      .map(a => ({ endpointId: a.endpointId ?? a.entityId, name: a.friendlyName, resolved: true }));
    if (options?.includeUnresolved) {
      targets.push(...unresolved.map(endpointId => ({ endpointId, name: endpointId, resolved: false })));
    }
    return this.controlTargets(targets, action, unresolved, options?.dryRun);
  }

  static isLight(appliance: Appliance): boolean {
    return appliance.capabilities?.some(c => /^(brightness|colorTemperature|color)$/i.test(c)) === true
      || /light|lamp|bulb/i.test(appliance.friendlyName);
  }

  private async controlTargets(targets: ControlTarget[], action: "turnOn" | "turnOff", unresolved: string[], dryRun?: boolean): Promise<GroupControlResult> {
    if (dryRun) {
      return {
        controlled: [],
        errors: [],
        unresolved,
        planned: targets,
        success: targets.length > 0,
        partial: false,
      };
    }

    const results = await this.batchControlAppliances(targets.map(t => t.endpointId), action);
    const controlled: string[] = [];
    const errors: string[] = [];
    results.forEach((r, i) => {
      if (r.success) controlled.push(targets[i].name);
      else errors.push(`${targets[i].name}: ${r.error}`);
    });
    return {
      controlled,
      errors,
      unresolved,
      ...controlResultFlags(controlled.length, errors.length),
    };
  }

  /** GET /api/wholeHomeAudio/v1/groups — multi-room audio speaker groups (Downstairs, Everywhere, etc.). */
  async listAudioGroups(): Promise<AudioGroup[]> {
    const data = (await this.getApp("/api/wholeHomeAudio/v1/groups")) as {
      groups?: Array<{ id?: string; name?: string; members?: Array<{ deviceType?: string; dsn?: string; speakerChannel?: string }> }>;
    };
    const groups = data?.groups ?? [];
    return groups.map((g) => ({
      id: g.id ?? "",
      name: g.name ?? "",
      members: (g.members ?? []).map((m) => ({
        deviceType: m.deviceType ?? "",
        dsn: m.dsn ?? "",
        speakerChannel: m.speakerChannel ?? "all",
      })),
    }));
  }

  async listRoutines(): Promise<Routine[]> {
    const data = (await this.getApp("/api/routines/routinesandgroups")) as {
      routines?: Array<{
        automationId?: string;
        primary?: string;
        secondary?: string;
        utterance?: string;
        utterances?: string[];
        status?: string;
        type?: string;
      }>;
    };
    const routines = data?.routines ?? [];
    return routines.map((r) => ({
      automationId: r.automationId ?? "",
      name: r.primary ?? r.secondary ?? "",
      sequence: undefined,
      status: r.status,
      type: r.type,
    }));
  }

  /** Resolve a routine by exact or partial name match (case-insensitive). */
  async resolveRoutineByName(name: string, partial = false): Promise<Routine | null> {
    const routines = await this.listRoutines();
    const q = name.toLowerCase().trim();
    if (partial) {
      return routines.find((r) => r.name.toLowerCase().includes(q)) ?? null;
    }
    return routines.find((r) => r.name.toLowerCase() === q) ?? null;
  }

  async runRoutine(automationId: string, sequenceJson?: string): Promise<void> {
    let payload = sequenceJson;
    if (!payload) {
      const automation = await this.getAutomation(automationId);
      payload = automation?.sequenceJson ?? automation?.sequence != null ? JSON.stringify(automation.sequence) : undefined;
      if (!payload) {
        throw new Error(`Could not get sequence for routine ${automationId}. Fetch automation failed or list did not include sequence.`);
      }
    }
    await this.postApp("/api/behaviors/preview", {
      behaviorId: automationId,
      sequenceJson: payload,
      status: "ENABLED",
    });
  }

  /** Media: now-playing state for a device. Returns taskSessionId when something is playing. */
  async getNowPlaying(
    deviceSerialNumber: string,
    deviceType: string
  ): Promise<{ taskSessionId?: string; [key: string]: unknown }> {
    const q = new URLSearchParams({
      deviceSerialNumber,
      deviceType,
      screenWidth: "375",
    });
    const data = (await this.getFromAppApi(
      `/api/np/player?${q.toString()}`
    )) as {
      taskSessionId?: string;
      playerInfo?: {
        taskSessionId?: string;
        state?: string;
        mainArt?: { url?: string };
        infoText?: {
          title?: string;
          subText1?: string;
          subText2?: string;
        };
        miniArt?: { url?: string };
        volume?: { volume?: number; muted?: boolean };
        progress?: { mediaProgress?: number; mediaLength?: number };
      };
      [key: string]: unknown;
    };

    // taskSessionId may be at root or nested inside playerInfo
    let taskSessionId: string | undefined =
      data?.taskSessionId ?? data?.playerInfo?.taskSessionId;

    // Fallback: list-media-sessions returns active sessions with taskSessionId
    if (!taskSessionId) {
      const sq = new URLSearchParams({ deviceSerialNumber, deviceType });
      const sessions = (await this.getFromAppApi(
        `/api/np/list-media-sessions?${sq.toString()}`
      )) as { mediaSessionList?: Array<{ taskSessionId?: string }> };
      taskSessionId = sessions?.mediaSessionList?.[0]?.taskSessionId;
    }

    // Extract friendly now-playing fields from playerInfo
    const pi = data?.playerInfo;
    const nowPlaying = pi
      ? {
          state: pi.state,
          title: pi.infoText?.title,
          artist: pi.infoText?.subText1,
          album: pi.infoText?.subText2,
          volume: pi.volume?.volume,
          muted: pi.volume?.muted,
          artUrl: pi.mainArt?.url ?? pi.miniArt?.url,
          mediaProgress: pi.progress?.mediaProgress,
          mediaLength: pi.progress?.mediaLength,
        }
      : undefined;

    return {
      ...(data ?? {}),
      ...(taskSessionId ? { taskSessionId } : {}),
      ...(nowPlaying ? { nowPlaying } : {}),
    };
  }

  /**
   * Get live state for a smart home endpoint via GraphQL.
   * Returns power state, reachability, brightness (0–100), and color temperature (Kelvin) when available.
   * Works for any endpoint type (lights, plugs, switches, etc.).
   */
  async getEndpointState(endpointId: string): Promise<EndpointState> {
    try {
      const result = await this.postGraphql(AlexaClient.stateQuery(endpointId)) as StateResponse;
      if (result?.data?.endpoint?.id === endpointId) return AlexaClient.parseState(result);
    } catch {
      // A failed read must not imply the appliance is reachable or powered off.
    }
    return { status: "unknown" };
  }

  private static stateQuery(endpointId: string) {
    return { operationName: "EndpointFeaturesQuery", variables: { endpointId }, query: AlexaClient.ENDPOINT_FEATURES_QUERY };
  }

  private static parseState(result: StateResponse): EndpointState {
    const state: EndpointState = { status: "unknown" };
    if (result.errors?.length) return state;
    for (const feature of result.data?.endpoint?.features ?? []) {
      for (const p of feature.properties ?? []) {
        if (typeof p.brightnessStateValue === "number") state.brightness = p.brightnessStateValue;
        if (typeof p.colorTemperatureInKelvinStateValue === "number") state.colorTemperatureInKelvin = p.colorTemperatureInKelvinStateValue;
        if (typeof p.powerStateValue === "string") state.powerState = p.powerStateValue;
        if (p.reachabilityStatusValue === "REACHABLE") state.isReachable = true;
        if (p.reachabilityStatusValue === "UNREACHABLE") state.isReachable = false;
      }
    }
    if (Object.keys(state).length > 1) state.status = "observed";
    return state;
  }

  /** Read the current states of room members in a single GraphQL batch. */
  async getGroupStatus(groupName: string, lightsOnly = false) {
    const group = await this.listGroupMembers(groupName);
    if (!group) throw new Error(`Group not found: "${groupName}"`);
    const members = group.members.filter(a => !lightsOnly || AlexaClient.isLight(a));
    const queries = members.filter(a => a.endpointId).map(a => AlexaClient.stateQuery(a.endpointId!));
    const states = new Map<string, EndpointState>();
    const responses = await this.postGraphqlBatch(queries).catch(() => []);
    for (const response of responses as StateResponse[]) {
      const id = response?.data?.endpoint?.id;
      if (id) states.set(id, AlexaClient.parseState(response));
    }
    return { group: group.group, unresolved: group.unresolved, members: members.map(a => ({
      name: a.friendlyName, endpointId: a.endpointId ?? a.entityId, ...(states.get(a.endpointId ?? a.entityId) ?? { status: "unknown" }),
    })) };
  }

  /** Get volume for a device (0–100). */
  async getVolume(
    deviceType: string,
    deviceSerialNumber: string
  ): Promise<{ volume: number; muted?: boolean }> {
    const data = (await this.getFromAppApi(
      `/api/devices/${encodeURIComponent(deviceType)}/${encodeURIComponent(deviceSerialNumber)}/audio/v2/volume`
    )) as { speakerVolume?: number; speakerMuted?: boolean };
    return { volume: data?.speakerVolume ?? 0, muted: data?.speakerMuted };
  }

  /** Set volume for a device (0–100). */
  async setVolume(
    deviceType: string,
    deviceSerialNumber: string,
    volume: number
  ): Promise<void> {
    await this.postApp(
      `/api/devices/${encodeURIComponent(deviceType)}/${encodeURIComponent(deviceSerialNumber)}/audio/v2/speakerVolume`,
      { volume }
    );
  }

  /** Media: list active media sessions. */
  async listMediaSessions(): Promise<unknown> {
    return this.getFromAppApi("/api/np/list-media-sessions");
  }

  /** Media: transport control (play, pause, resume, stop, next, previous). */
  async controlMediaSession(
    device: Device,
    taskSessionId: string,
    command:
      | "play"
      | "pause"
      | "resume"
      | "stop"
      | "next"
      | "previous"
  ): Promise<void> {
    const commandTypes: Record<string, string> = {
      play: "NPPlayCommand",
      pause: "NPPauseCommand",
      resume: "NPResumeCommand",
      stop: "NPStopCommand",
      next: "NPNextCommand",
      previous: "NPPreviousCommand",
    };
    const typeName = commandTypes[command];
    if (!typeName) throw new Error(`Unknown media command: ${command}`);

    const controllerEndpoint = {
      __type: "NPSingletonEndpoint:http://internal.amazon.com/coral/com.amazon.dee.web.coral.model/",
      id: {
        __type: "NPEndpointIdentifier:http://internal.amazon.com/coral/com.amazon.dee.web.coral.model/",
        deviceSerialNumber: device.serialNumber,
        deviceType: device.deviceType,
      },
    };

    await this.postFromAppApi("/api/np/control-media-session", {
      taskSessionId,
      command: { type: typeName },
      controllerEndpoint,
    });
  }
}
