import { SONAR_CLOUD_API } from "./config.js";

export type SonarIssueType = "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT" | "UNKNOWN";
export type SonarQualityGateStatus = "OK" | "ERROR" | "WARN" | "NONE" | "UNKNOWN";

export interface SonarIssue {
  readonly key: string;
  readonly projectKey: string;
  readonly ruleKey: string;
  readonly component: string;
  readonly filePath: string;
  readonly line?: number;
  readonly type: SonarIssueType;
  readonly severity?: string;
  readonly status?: string;
  readonly resolution?: string;
  readonly softwareQualities: readonly string[];
  readonly securityCategory?: string;
}

export interface SonarHotspot {
  readonly key: string;
  readonly projectKey: string;
  readonly status?: string;
}

export interface SonarProjectFindings {
  readonly projectKey: string;
  readonly issues: readonly SonarIssue[];
  readonly hotspots: readonly SonarHotspot[];
}

export interface SonarAnalysis {
  readonly key: string;
  readonly date: string;
  readonly revision?: string;
}

export interface SonarQualityGate {
  readonly status: SonarQualityGateStatus;
}

export interface SonarCloudClientOptions {
  readonly projectKey: string;
  readonly organization: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly pageSize?: number;
}

export type SonarApiFailureKind = "network" | "timeout" | "http" | "invalid_response";

export class SonarApiError extends Error {
  constructor(
    readonly kind: SonarApiFailureKind,
    message: string,
    readonly statusCode?: number
  ) {
    super(message);
    this.name = "SonarApiError";
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SonarApiError("invalid_response", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SonarApiError("invalid_response", `${label} must be a non-empty string`);
  }
  return value;
}

function optionalUpperString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new SonarApiError("invalid_response", `${label} must be a string`);
  }
  return value.toUpperCase();
}

function normalizeFilePath(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (!component.startsWith(prefix)) {
    throw new SonarApiError("invalid_response", "issue component does not belong to the requested project");
  }
  return component.slice(prefix.length).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function parseSonarIssue(value: unknown, projectKey: string): SonarIssue {
  const record = asRecord(value, "issue");
  const key = requiredString(record.key, "issue.key");
  const ruleKey = requiredString(record.rule, "issue.rule");
  const component = requiredString(record.component, "issue.component");
  const rawType = typeof record.type === "string" ? record.type.toUpperCase() : "UNKNOWN";
  const knownTypes: readonly SonarIssueType[] = ["BUG", "VULNERABILITY", "CODE_SMELL", "SECURITY_HOTSPOT"];
  const impacts = record.impacts === undefined ? [] : record.impacts;
  if (!Array.isArray(impacts)) {
    throw new SonarApiError("invalid_response", "issue.impacts must be an array when present");
  }
  const softwareQualities = impacts.map((impact, index) => {
    const quality = requiredString(asRecord(impact, `issue.impacts[${index}]`).softwareQuality, `issue.impacts[${index}].softwareQuality`);
    return quality.toUpperCase();
  });
  const line = record.line;
  if (line !== undefined && (!Number.isSafeInteger(line) || (line as number) < 1)) {
    throw new SonarApiError("invalid_response", "issue.line must be a positive integer");
  }
  const securityCategory = record.securityCategory;
  if (securityCategory !== undefined && typeof securityCategory !== "string") {
    throw new SonarApiError("invalid_response", "issue.securityCategory must be a string when present");
  }
  return {
    key,
    projectKey,
    ruleKey,
    component,
    filePath: normalizeFilePath(component, projectKey),
    ...(line === undefined ? {} : { line: line as number }),
    type: knownTypes.includes(rawType as SonarIssueType) ? (rawType as SonarIssueType) : "UNKNOWN",
    ...(typeof record.severity === "string" ? { severity: record.severity.toUpperCase() } : {}),
    ...(optionalUpperString(record.status, "issue.status") === undefined ? {} : { status: optionalUpperString(record.status, "issue.status") }),
    ...(optionalUpperString(record.resolution, "issue.resolution") === undefined ? {} : { resolution: optionalUpperString(record.resolution, "issue.resolution") }),
    softwareQualities,
    ...(securityCategory === undefined ? {} : { securityCategory: securityCategory.toUpperCase() })
  };
}

function parseHotspot(value: unknown, projectKey: string): SonarHotspot {
  const record = asRecord(value, "hotspot");
  const key = requiredString(record.key, "hotspot.key");
  const reportedProject = record.projectKey ?? record.project;
  if (reportedProject !== undefined && reportedProject !== projectKey) {
    throw new SonarApiError("invalid_response", "hotspot belongs to a different project");
  }
  return {
    key,
    projectKey,
    ...(optionalUpperString(record.status, "hotspot.status") === undefined ? {} : { status: optionalUpperString(record.status, "hotspot.status") })
  };
}

interface Page<T> {
  readonly items: readonly T[];
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly total: number;
}

function parsePage<T>(value: unknown, collection: string, requestedPage: number, requestedSize: number): Page<T> {
  const record = asRecord(value, "Sonar response");
  const items = record[collection];
  const paging = asRecord(record.paging, "paging");
  if (!Array.isArray(items)) throw new SonarApiError("invalid_response", `${collection} must be an array`);
  const pageIndex = paging.pageIndex;
  const pageSize = paging.pageSize;
  const total = paging.total;
  if (!Number.isSafeInteger(pageIndex) || pageIndex !== requestedPage ||
      !Number.isSafeInteger(pageSize) || (pageSize as number) < 1 ||
      !Number.isSafeInteger(total) || (total as number) < 0 || (pageSize as number) > requestedSize) {
    throw new SonarApiError("invalid_response", "Sonar paging metadata is invalid");
  }
  if (items.length > (pageSize as number)) {
    throw new SonarApiError("invalid_response", `${collection} exceeds the reported page size`);
  }
  return { items: items as T[], pageIndex: pageIndex as number, pageSize: pageSize as number, total: total as number };
}

function isOpenStatus(status: string | undefined): boolean {
  return status === "OPEN" || status === "CONFIRMED" || status === "REOPENED";
}

export class SonarCloudClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly pageSize: number;

  constructor(readonly options: SonarCloudClientOptions) {
    if (!options.projectKey.trim() || !options.organization.trim()) throw new TypeError("projectKey and organization are required");
    const baseUrl = new URL(options.baseUrl ?? SONAR_CLOUD_API);
    if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
      throw new TypeError("SonarCloud baseUrl must be an HTTPS API base without credentials or query data");
    }
    this.baseUrl = new URL(baseUrl.toString().endsWith("/") ? "" : `${baseUrl.toString()}/`);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.pageSize = options.pageSize ?? 100;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new TypeError("timeoutMs must be a positive integer");
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 500) throw new TypeError("pageSize must be between 1 and 500");
  }

  async fetchProjectFindings(): Promise<SonarProjectFindings> {
    const issueRecords = await this.fetchPages("issues/search", "issues", {
      componentKeys: this.options.projectKey,
      organization: this.options.organization
    });
    const hotspotRecords = await this.fetchPages("hotspots/search", "hotspots", {
      projectKey: this.options.projectKey,
      organization: this.options.organization
    });
    return {
      projectKey: this.options.projectKey,
      issues: issueRecords.map((issue) => parseSonarIssue(issue, this.options.projectKey)),
      hotspots: hotspotRecords.map((hotspot) => parseHotspot(hotspot, this.options.projectKey))
    };
  }

  async fetchIssueByKey(issueKey: string, branch?: string): Promise<SonarIssue | null> {
    const parameters = {
      componentKeys: this.options.projectKey,
      organization: this.options.organization,
      issues: issueKey,
      ...(branch === undefined ? {} : { branch })
    };
    const unresolved = await this.fetchPages("issues/search", "issues", { ...parameters, resolved: "false" });
    const resolved = unresolved.length === 0
      ? await this.fetchPages("issues/search", "issues", { ...parameters, resolved: "true" })
      : [];
    const matching = [...unresolved, ...resolved].filter((record) => {
      const item = asRecord(record, "issue");
      return item.key === issueKey;
    });
    if (matching.length > 1) throw new SonarApiError("invalid_response", "issue-key lookup returned duplicate issues");
    return matching.length === 0 ? null : parseSonarIssue(matching[0], this.options.projectKey);
  }

  async fetchLatestAnalysis(branch?: string): Promise<SonarAnalysis | null> {
    const records = await this.fetchPages("project_analyses/search", "analyses", {
      project: this.options.projectKey,
      ...(branch === undefined ? {} : { branch })
    });
    if (records.length === 0) return null;
    const record = asRecord(records[0], "analysis");
    const key = requiredString(record.key, "analysis.key");
    const date = requiredString(record.date, "analysis.date");
    if (Number.isNaN(Date.parse(date))) throw new SonarApiError("invalid_response", "analysis.date is invalid");
    const revision = record.revision;
    if (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{7,64}$/i.test(revision))) {
      throw new SonarApiError("invalid_response", "analysis.revision is invalid");
    }
    return { key, date, ...(revision === undefined ? {} : { revision }) };
  }

  async fetchQualityGate(target: { readonly branch?: string; readonly pullRequest?: string }): Promise<SonarQualityGate> {
    if ((target.branch === undefined) === (target.pullRequest === undefined)) {
      throw new TypeError("provide exactly one of branch or pullRequest for a Quality Gate lookup");
    }
    const response = await this.requestJson("qualitygates/project_status", {
      projectKey: this.options.projectKey,
      ...(target.branch === undefined ? {} : { branch: target.branch }),
      ...(target.pullRequest === undefined ? {} : { pullRequest: target.pullRequest })
    });
    const root = asRecord(response, "Quality Gate response");
    const projectStatus = asRecord(root.projectStatus, "projectStatus");
    const status = requiredString(projectStatus.status, "projectStatus.status").toUpperCase();
    const accepted: readonly SonarQualityGateStatus[] = ["OK", "ERROR", "WARN", "NONE"];
    return { status: accepted.includes(status as SonarQualityGateStatus) ? status as SonarQualityGateStatus : "UNKNOWN" };
  }

  private async fetchPages(path: string, collection: string, parameters: Readonly<Record<string, string>>): Promise<unknown[]> {
    const all: unknown[] = [];
    const seen = new Set<string>();
    let requestedPage = 1;
    let total = Number.POSITIVE_INFINITY;
    const maximumPages = 1_000;
    while ((requestedPage - 1) * this.pageSize < total) {
      if (requestedPage > maximumPages) throw new SonarApiError("invalid_response", "Sonar pagination exceeded the safety limit");
      const payload = await this.requestJson(path, { ...parameters, p: String(requestedPage), ps: String(this.pageSize) });
      const page = parsePage<unknown>(payload, collection, requestedPage, this.pageSize);
      if (requestedPage === 1) total = page.total;
      if (page.total !== total) throw new SonarApiError("invalid_response", "Sonar result count changed during pagination");
      if (page.items.length === 0 && (requestedPage - 1) * page.pageSize < total) {
        throw new SonarApiError("invalid_response", "Sonar pagination stopped before all reported results were read");
      }
      for (const item of page.items) {
        const record = asRecord(item, collection.slice(0, -1));
        const key = requiredString(record.key, `${collection} item.key`);
        if (seen.has(key)) throw new SonarApiError("invalid_response", "Sonar returned a duplicate result across pages");
        seen.add(key);
        all.push(item);
      }
      requestedPage += 1;
    }
    return all;
  }

  private async requestJson(path: string, parameters: Readonly<Record<string, string>>): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal
      });
      if (!response.ok) throw new SonarApiError("http", `Sonar API returned HTTP ${response.status}`, response.status);
      try {
        return await response.json() as unknown;
      } catch {
        throw new SonarApiError("invalid_response", "Sonar API response was not valid JSON");
      }
    } catch (error) {
      if (error instanceof SonarApiError) throw error;
      if (controller.signal.aborted) throw new SonarApiError("timeout", "Sonar API request timed out");
      throw new SonarApiError("network", "Sonar API request failed");
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function isOpenSonarIssue(issue: SonarIssue): boolean {
  if (issue.resolution === "FIXED" || issue.resolution === "FALSE-POSITIVE" || issue.resolution === "WONTFIX") return false;
  return isOpenStatus(issue.status);
}
