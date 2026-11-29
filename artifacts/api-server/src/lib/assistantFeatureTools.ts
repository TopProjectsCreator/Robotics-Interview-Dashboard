/**
 * One concrete assistant tool per dashboard operation.
 *
 * The names, paths, methods, and request-body shapes come from the OpenAPI
 * spec, so adding a user-facing endpoint gives the assistant a matching named
 * tool without a generic "call any API" tool. Each runner is bound to one
 * baked-in endpoint; the model can never pick an arbitrary path. The route
 * layer executes the call with the signed-in account's own session, so the
 * normal requireAdmin/requireCoordinator/requireStaff gates still apply.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EMBEDDED_FEATURE_OPERATIONS } from "./assistantFeatureCatalog.generated.ts";

type JsonSchema = {
  type: string;
  description?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  enum?: string[];
  nullable?: boolean;
  items?: { type: string };
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

type Param = { name: string; in: "path" | "query" | "header"; required: boolean; schema: JsonSchema };

export type FeatureOperation = {
  name: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  description: string;
  tag: string;
  params: Param[];
  body: JsonSchema | null;
};

export type WorkspaceRouteCaller = (request: {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}) => Promise<{ status: number; contentType: string; text: string }>;

const BLOCKED_PREFIXES = ["/platform", "/health", "/healthz", "/diagnostics", "/objects"];
const BLOCKED_PATHS = new Set(["/assistant/ask", "/assistant/ask/stream"]);
const SKIP_OPERATIONS = new Set([
  "login", "logout", "refreshSession", "registerPasskey", "verifyEventPasscode",
  "createTeam", "deleteTeam", "resetAllPasswords", "startCustomMcpConnection",
  "finishCustomMcpAuthorization", "startOnshapeAuthorization", "finishOnshapeAuthorization",
  // These endpoints exist for the coordinator settings UI; the assistant has
  // explicit intent-checked memory tools instead of generic CRUD capabilities.
  "list_assistant_team_memory", "create_assistant_team_memory",
  "update_assistant_team_memory", "delete_assistant_team_memory",
]);
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

function specCandidates(): string[] {
  const urls = [new URL("../../../../lib/api-spec/openapi.yaml", import.meta.url), new URL("../../../lib/api-spec/openapi.yaml", import.meta.url)];
  const candidates = urls.map((url) => {
    try { return url.pathname; } catch { return ""; }
  });
  candidates.push(
    path.resolve(process.cwd(), "../lib/api-spec/openapi.yaml"),
    path.resolve(process.cwd(), "lib/api-spec/openapi.yaml"),
  );
  return candidates.filter(Boolean);
}

function unquote(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, "");
}

function parseScalarList(value: string): string[] {
  const trimmed = value.trim().replace(/^\[|\]$/g, "").trim();
  if (!trimmed) return [];
  return trimmed.split(",").map(unquote).filter(Boolean);
}

function parseSchemaDetails(lines: string[], nameLine: number, detailIndent: number): JsonSchema {
  const schema: JsonSchema = { type: "object" };
  let section: "properties" | "items" | null = null;
  for (let index = nameLine + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const currentIndent = line.length - line.trimStart().length;
    if (currentIndent < detailIndent) break;
    const key = line.trim();
    if (currentIndent > detailIndent) {
      if (section === "properties" && currentIndent === detailIndent + 2) {
        const propertyMatch = /^([A-Za-z0-9_]+):\s*$/.exec(key);
        if (propertyMatch) {
          schema.properties ??= {};
          schema.properties[propertyMatch[1]] = parseSchemaDetails(lines, index, currentIndent + 2);
        }
      } else if (section === "items" && currentIndent === detailIndent + 2) {
        const itemType = /^type:\s*(\S+)/.exec(key);
        if (itemType) schema.items = { type: itemType[1] };
      }
      continue;
    }
    section = null;
    if (key === "properties:") { section = "properties"; continue; }
    if (key === "items:") { section = "items"; continue; }
    let match: RegExpExecArray | null;
    if ((match = /^type:\s*\[([^\]]*)\]/.exec(key))) {
      const types = parseScalarList(match[1]);
      schema.type = types[0] ?? "object";
      schema.nullable = types.includes("null");
    }
    else if ((match = /^type:\s*(\S+)/.exec(key))) schema.type = match[1];
    else if ((match = /^description:\s*(.*)$/.exec(key))) schema.description = unquote(match[1]);
    else if ((match = /^minLength:\s*(\d+)/.exec(key))) schema.minLength = Number(match[1]);
    else if ((match = /^maxLength:\s*(\d+)/.exec(key))) schema.maxLength = Number(match[1]);
    else if ((match = /^minimum:\s*(-?\d+)/.exec(key))) schema.minimum = Number(match[1]);
    else if ((match = /^maximum:\s*(-?\d+)/.exec(key))) schema.maximum = Number(match[1]);
    else if ((match = /^minItems:\s*(\d+)/.exec(key))) schema.minItems = Number(match[1]);
    else if ((match = /^maxItems:\s*(\d+)/.exec(key))) schema.maxItems = Number(match[1]);
    else if ((match = /^required:\s*\[(.*)\]/.exec(key))) schema.required = parseScalarList(match[1]);
    else if ((match = /^enum:\s*\[(.*)\]/.exec(key))) schema.enum = parseScalarList(match[1]);
  }
  return schema;
}

function snakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

let cached: FeatureOperation[] | null = null;

/** All generated names, including duplicates of dedicated tools: the dispatcher checks the dedicated sets first. */
export const ASSISTANT_FEATURE_TOOL_NAMES = new Set(listFeatureOperations().map((op) => op.name));

export function parseFeatureOperationsFromSpec(): FeatureOperation[] {
  if (cached) return cached;
  const specPath = specCandidates().find((candidate) => existsSync(candidate));
  if (!specPath) return [];
  const lines = readFileSync(specPath, "utf8").split(/\r?\n/);
  const schemas: Record<string, JsonSchema> = {};
  let inComponents = false;
  let inSchemas = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^components:\s*$/.test(line)) { inComponents = true; continue; }
    if (inComponents && /^  schemas:\s*$/.test(line)) { inSchemas = true; continue; }
    if (inComponents && inSchemas && /^  \S/.test(line)) break;
    if (inSchemas) {
      const match = /^    ([A-Za-z0-9_]+):\s*$/.exec(line);
      if (match) schemas[match[1]] = parseSchemaDetails(lines, index, 6);
    }
  }

  const operations: FeatureOperation[] = [];
  let currentPath = "";
  let method = "";
  let op: {
    name: string; method: string; summary: string; description: string; tag: string;
    params: Param[]; body: JsonSchema | null; contentType: string; streaming: boolean;
  } | null = null;
  const flush = () => {
    if (!op || !currentPath || !method) return;
    if (BLOCKED_PREFIXES.some((prefix) => currentPath === prefix || currentPath.startsWith(`${prefix}/`))) return;
    if (BLOCKED_PATHS.has(currentPath)) return;
    if (SKIP_OPERATIONS.has(op.name)) return;
    if (op.streaming) return;
    if (!op.body || op.contentType === "application/json") {
      operations.push({
        name: op.name,
        method: op.method.toUpperCase() as FeatureOperation["method"],
        path: currentPath,
        summary: op.summary,
        description: op.description,
        tag: op.tag,
        params: op.params,
        body: op.body,
      });
    }
  };

  let inParameters = false;
  let inRequestBody = false;
  let inContent = false;
  let inJsonContent = false;
  let inInlineBody = false;
  let currentParam: Param | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const pathMatch = /^  (\/[^ ]*):\s*$/.exec(line);
    if (pathMatch) {
      flush();
      currentPath = pathMatch[1];
      method = "";
      op = null;
      inParameters = inRequestBody = inContent = inJsonContent = inInlineBody = false;
      currentParam = null;
      continue;
    }
    const methodMatch = /^    (get|post|put|patch|delete):\s*$/.exec(line);
    if (methodMatch) {
      flush();
      method = methodMatch[1];
      inParameters = inRequestBody = inContent = inJsonContent = inInlineBody = false;
      currentParam = null;
      op = {
        name: "", method, summary: "", description: "", tag: "", params: [], body: null,
        contentType: "application/json", streaming: false,
      };
      continue;
    }
    if (!op) continue;
    const indent = line.length - line.trimStart().length;
    const key = line.trim();
    if (indent === 4 && /^\S/.test(key)) { flush(); op = null; method = ""; continue; }
    if (!key || key.startsWith("#")) continue;
    if (inInlineBody) {
      if (indent >= 14) {
        const ref = /^\$ref:\s*['"]?#\/components\/schemas\/([A-Za-z0-9_]+)/.exec(key);
        if (ref && schemas[ref[1]]) { op.body = schemas[ref[1]]; inInlineBody = false; continue; }
        if (/^type:\s*object/.test(key)) { op.body = parseSchemaDetails(lines, index, 14); continue; }
      }
      if (indent < 14) inInlineBody = false;
    }
    if (inParameters) {
      if (indent === 8 && /^- name:\s*(\S+)/.test(key)) {
        currentParam = { name: key.replace(/^- name:\s*/, ""), in: "query", required: false, schema: { type: "string" } };
        op.params.push(currentParam);
        continue;
      }
      if (indent === 8 && !key.startsWith("-")) { inParameters = false; currentParam = null; }
      else if (currentParam && indent >= 10) {
        let match: RegExpExecArray | null;
        if ((match = /^in:\s*(\S+)/.exec(key))) currentParam.in = match[1] as Param["in"];
        else if (/^required:\s*true/.test(key)) currentParam.required = true;
        else if ((match = /^type:\s*(\S+)/.exec(key))) currentParam.schema.type = match[1];
      }
    }
    if (inRequestBody) {
      if (/^application\/json:\s*$/.test(key) && indent === 10) { inContent = true; continue; }
      if (/^multipart\/form-data:/.test(key)) op.contentType = "multipart/form-data";
      if (inContent && indent === 14) {
        const ref = /^\$ref:\s*['"]?#\/components\/schemas\/([A-Za-z0-9_]+)/.exec(key);
        if (ref && schemas[ref[1]]) { op.body = schemas[ref[1]]; inContent = false; inRequestBody = false; continue; }
        if (/^type:\s*object/.test(key)) { op.body = parseSchemaDetails(lines, index, 14); inInlineBody = true; inContent = false; inRequestBody = false; }
      }
      if (indent === 6 && !/^requestBody:/.test(key)) inRequestBody = false;
    }
    if (indent !== 6) continue;
    let match: RegExpExecArray | null;
    if ((match = /^operationId:\s*(\S+)/.exec(key))) { op.name = snakeCase(match[1]); continue; }
    if ((match = /^tags:\s*\[([^\]]*)\]/.exec(key))) { op.tag = parseScalarList(match[1])[0] ?? ""; continue; }
    if ((match = /^summary:\s*(.*)$/.exec(key))) { op.summary = unquote(match[1]); continue; }
    if ((match = /^description:\s*(.*)$/.exec(key))) { op.description = unquote(match[1]).slice(0, 260); continue; }
    if (key === "parameters:") { inParameters = true; continue; }
    if (key === "requestBody:") { inRequestBody = true; continue; }
    if (/text\/event-stream/.test(key)) op.streaming = true;
  }
  flush();
  cached = operations;
  return operations;
}

/**
 * The production image does not ship lib/api-spec/openapi.yaml, so the
 * generated catalog is embedded in the bundle. The parser stays available for
 * the freshness test that compares the embedded catalog with the spec.
 */
export function listFeatureOperations(): FeatureOperation[] {
  return EMBEDDED_FEATURE_OPERATIONS as unknown as FeatureOperation[];
}

export function featureToolDeclarations(): {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}[] {
  return listFeatureOperations().map((op) => {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const param of op.params) {
      if (!["path", "query"].includes(param.in)) continue;
      properties[param.name] = {
        type: param.schema.type === "integer" || param.schema.type === "number" ? "integer" : "string",
        description: `${param.in} parameter${param.required ? " (required)" : ""}`,
      };
      if (param.required) required.push(param.name);
    }
    if (op.body) {
      properties.input = {
        ...op.body,
        description: op.body.description || `JSON body: ${Object.keys(op.body.properties ?? {}).join(", ") || "see the dashboard form"}`,
      };
      if (op.body.required?.length) required.push("input");
    }
    const description = `${op.summary}${op.description ? `. ${op.description}` : ""}`.slice(0, 900);
    return {
      type: "function" as const,
      function: {
        name: op.name,
        description,
        parameters: { type: "object", properties, required },
      },
    };
  });
}

function validateValue(value: unknown, schema: JsonSchema, field: string): string | null {
  const expected = schema.type === "integer" || schema.type === "number" ? "number" : schema.type;
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.nullable && value === null) return null;
  if (expected === "object") {
    if (actual !== "object") return `${field} must be an object.`;
    return null;
  }
  if (expected === "array") {
    if (actual !== "array") return `${field} must be an array.`;
    const values = value as unknown[];
    if (schema.minItems !== undefined && values.length < schema.minItems) return `${field} needs at least ${schema.minItems} items.`;
    if (schema.maxItems !== undefined && values.length > schema.maxItems) return `${field} allows at most ${schema.maxItems} items.`;
    for (const item of values) {
      const error = validateValue(item, schema.items ?? { type: "string" }, field);
      if (error) return error;
    }
    return null;
  }
  if (actual !== expected) return `${field} must be ${expected}.`;
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${field} is too short.`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${field} is too long.`;
    if (schema.enum && !schema.enum.includes(value)) return `${field} must be one of ${schema.enum.join(", ")}.`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${field} is below the minimum.`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${field} is above the maximum.`;
  }
  return null;
}

function validateBody(value: unknown, schema: JsonSchema): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "input must be an object.";
  const record = value as Record<string, unknown>;
  for (const field of schema.required ?? []) {
    if (!(field in record) || record[field] === null || record[field] === "") return `${field} is required.`;
  }
  for (const [field, child] of Object.entries(schema.properties ?? {})) {
    if (!(field in record)) continue;
    const error = validateValue(record[field], child, field);
    if (error) return error;
  }
  return null;
}

function serializeQuery(entries: [string, unknown][]): { values: Record<string, string>; error?: string } {
  const values: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (Array.isArray(raw)) values[key] = raw.map(String).join(",");
    else if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") values[key] = String(raw);
    else if (raw !== undefined && raw !== null) return { values, error: `${key} must be a scalar.` };
    if (values[key]?.length > 2000) return { values, error: `${key} is too long.` };
  }
  return { values };
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
    key,
    /token|secret|password|authorization|api.?key|credential|hmac/i.test(key) ? "[redacted]" : redact(child),
  ]));
}

export async function runAssistantFeatureTool(
  name: string,
  args: Record<string, unknown>,
  call: WorkspaceRouteCaller,
  context: { displayName?: string } = {},
): Promise<{ content: string; activity: { tool: string; detail: string } }> {
  const op = listFeatureOperations().find((item) => item.name === name);
  const fail = (error: string) => ({ content: JSON.stringify({ ok: false, error }), activity: { tool: name, detail: "invalid request" } });
  if (!op) return fail("That workspace feature is not available.");
  const pathParams = op.params.filter((param) => param.in === "path");
  const queryParams = op.params.filter((param) => param.in === "query");
  let resolved = op.path;
  for (const param of pathParams) {
    const raw = args[param.name];
    if (typeof raw !== "string" || !raw || /[\/\\?#&]/.test(raw) || raw.length > 200) {
      return fail(`${param.name} is required and must be a single id or name.`);
    }
    resolved = resolved.replace(`{${param.name}}`, encodeURIComponent(raw));
  }
  if (resolved.includes("{")) return fail("A required path parameter is missing.");
  let body: unknown = op.body ? args.input : undefined;
  if (op.body && body && typeof body === "object" && !Array.isArray(body) && context.displayName) {
    const record = { ...(body as Record<string, unknown>) };
    for (const field of ["author", "createdBy", "displayName"]) {
      if (op.body.properties?.[field] && !(field in record)) record[field] = context.displayName;
    }
    body = record;
  }
  if (op.body) {
    const error = validateBody(body, op.body);
    if (error) return fail(error);
  }
  const queryResult = serializeQuery(queryParams.map((param) => [param.name, args[param.name]]));
  if (queryResult.error) return fail(queryResult.error);
  try {
    const response = await call({
      method: op.method,
      path: resolved,
      query: queryResult.values,
      body,
    });
    const text = response.text.slice(0, 200_000);
    let result: unknown = text;
    if (/json/i.test(response.contentType)) {
      try { result = redact(JSON.parse(text)); } catch { result = text.slice(0, 12_000); }
    }
    const ok = response.status >= 200 && response.status < 300;
    const payload: Record<string, unknown> = { ok, status: response.status, result };
    if (!ok) payload.error = "The workspace rejected the request. Check the ids, fields, and permissions, then retry if appropriate.";
    return {
      content: JSON.stringify(payload).slice(0, 16_000),
      activity: { tool: name, detail: `${op.method} ${op.path} · ${response.status}` },
    };
  } catch {
    return { content: JSON.stringify({ ok: false, error: "The workspace feature could not be reached. Try again." }), activity: { tool: name, detail: "unavailable" } };
  }
}
