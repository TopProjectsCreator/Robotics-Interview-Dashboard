import { openai } from "@workspace/integrations-openai-ai-server";
import {
  getTeamAssistantProvider,
} from "./assistantProviderConfiguration";
import { validateCompatibleEndpoint } from "./assistantProviderSecurity";
import {
  invokeAssistantProvider,
  type ChatRequest,
} from "./assistantProviderAdapters";
import { trackAssistantProviderRequest } from "./assistantUsage";
import type { AssistantCatalogModel } from "./assistantModel";
// Namespace import: several tests mock ./assistantModel with only a subset of
// its exports, and a static named import would fail at module load there.
import * as assistantModel from "./assistantModel";

type CompletionCreate = typeof openai.chat.completions.create;

/** Raised when a tool-bearing request cannot be served without dropping its tools. */
export class AssistantToolsUnavailableError extends Error {
  constructor(message = "The model provider is rate limited and no tool-capable fallback is available. Try again shortly.") {
    super(message);
    this.name = "AssistantToolsUnavailableError";
  }
}

// Pollinations' Classic text API is keyless. It is only used for the shared
// server credential when that provider is rate limited, never for a team's
// own BYOK provider (those failures are surfaced to the admin).
const POLLINATIONS_TEXT_BASE_URL = process.env.POLLINATIONS_TEXT_BASE_URL || "https://text.pollinations.ai/openai";
const POLLINATIONS_TEXT_MODEL = process.env.POLLINATIONS_TEXT_MODEL || "openai-fast";
type PollinationsClient = {
  chat: { completions: { create: (request: unknown, options?: unknown) => Promise<unknown> } };
};
let pollinationsClient: PollinationsClient | null = null;
let preferPollinationsUntil = 0;

function isRateLimited(error: unknown): boolean {
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
  return status === 429 || status === 402;
}

function catalogModelSupportsTools(model: AssistantCatalogModel): boolean {
  const parameters = model.supported_parameters ?? model.supportedParameters;
  return Array.isArray(parameters) &&
    (parameters.includes("tools") || parameters.includes("tool_choice"));
}

/** Pick at most one alternate from the cached free catalog of the same shared provider. */
async function alternateToolModel(failedModel: string): Promise<string | undefined> {
  try {
    const catalog = await assistantModel.listAssistantProviderModels();
    return catalog.find((model) =>
      model.id !== failedModel &&
      assistantModel.isFreeAssistantCatalogModel(model) &&
      catalogModelSupportsTools(model),
    )?.id;
  } catch {
    // Without a catalog we cannot verify tool support on any model.
    return undefined;
  }
}

function pollinationsAI(): PollinationsClient {
  if (!pollinationsClient) {
    // Reuse the OpenAI SDK already loaded by the integration package without
    // adding a second dependency or mutating the shared client instance.
    const Client = (openai as unknown as { constructor: new (options: Record<string, unknown>) => PollinationsClient }).constructor;
    pollinationsClient = new Client({
      baseURL: POLLINATIONS_TEXT_BASE_URL,
      apiKey: process.env.POLLINATIONS_TEXT_API_KEY || "not-needed",
      maxRetries: 0,
      timeout: 90_000,
    });
  }
  return pollinationsClient;
}

function isUnsupportedRequest(error: unknown): boolean {
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
  return status === 400 || status === 404 || status === 422;
}

async function callPollinations(request: unknown, signal?: AbortSignal): Promise<unknown> {
  const source = request as Record<string, unknown>;
  const hasTools = Array.isArray(source.tools)
    ? source.tools.length > 0
    : source.tools != null;
  // Tools stay on every attempt. Retrying a tool-bearing request without them
  // would silently turn an agent into a plain-text responder that cannot read
  // live settings or perform actions.
  const fallbackRequest: Record<string, unknown> = {
    ...source,
    model: POLLINATIONS_TEXT_MODEL,
  };
  delete fallbackRequest.stream_options;
  try {
    return await pollinationsAI().chat.completions.create(fallbackRequest as never, { signal });
  } catch (error) {
    if (hasTools) {
      throw new AssistantToolsUnavailableError(
        "The fallback model rejected tool calling and no tool-capable fallback is available. Try again shortly.",
      );
    }
    if (!isUnsupportedRequest(error)) throw error;
    // A plain-text retry is only safe for a genuinely tool-free request:
    // there are no tools to strip, so the retry cannot change the task.
    const textOnlyRequest: Record<string, unknown> = { ...fallbackRequest };
    delete textOnlyRequest.tool_choice;
    return await pollinationsAI().chat.completions.create(textOnlyRequest as never, { signal });
  }
}

/**
 * Returns the shared server client for teams without BYOK. A saved team
 * configuration is authoritative: its failures are surfaced, never retried
 * through the shared credential.
 */
export function teamAssistantAI(teamId: string): typeof openai {
  const create: CompletionCreate = (async (request, options) => {
    const requestedModel = typeof request.model === "string" ? request.model : "unknown";
    const hasTools = Array.isArray(request.tools)
      ? request.tools.length > 0
      : request.tools != null;
    const provider = await getTeamAssistantProvider(teamId);
    return await trackAssistantProviderRequest(provider?.modelId ?? requestedModel, options?.signal ?? undefined, async () => {
      if (!provider) {
        const providerRequest = request.stream
          ? {
            ...request,
            stream_options: { ...request.stream_options, include_usage: true },
          }
          : request;
        // Pollinations emits OpenAI-style tool_calls, so it is usable for
        // tool-bearing requests too after a shared-provider rate limit.
        if (Date.now() < preferPollinationsUntil) {
          return await callPollinations(providerRequest, options?.signal ?? undefined);
        }
        try {
          return await openai.chat.completions.create(providerRequest, options);
        } catch (error) {
          if (!isRateLimited(error)) throw error;
          if (hasTools) {
            // First try one alternate free model from the same provider that is
            // verified to support tools. If that is also rate limited (or there
            // is no alternate), use Pollinations, which does emit tool_calls.
            const alternateModel = await alternateToolModel(providerRequest.model);
            if (alternateModel) {
              try {
                return await openai.chat.completions.create(
                  { ...providerRequest, model: alternateModel },
                  options,
                );
              } catch (alternateError) {
                if (!isRateLimited(alternateError)) throw alternateError;
              }
            }
          }
          // Remember the shared-provider rate limit briefly so follow-up turns
          // don't each pay for another rejected request.
          preferPollinationsUntil = Date.now() + 60_000;
          return await callPollinations(providerRequest, options?.signal ?? undefined);
        }
      }

      if (provider.protocol === "openai-compatible" && provider.endpointUrl) {
        provider.endpointUrl = await validateCompatibleEndpoint(provider.endpointUrl);
      }
      const compatibleRequest = {
        ...(request as unknown as ChatRequest),
        model: provider.modelId,
      };
      return await invokeAssistantProvider(provider, provider.model, compatibleRequest, {
        signal: options?.signal ?? undefined,
      }) as Awaited<ReturnType<CompletionCreate>>;
    }) as Awaited<ReturnType<CompletionCreate>>;
  }) as CompletionCreate;
  return {
    chat: { completions: { create } },
  } as typeof openai;
}

/** Test-only reset for the module-level fallback cooldown/client cache. */
export function resetAssistantFallbackForTests(): void {
  preferPollinationsUntil = 0;
  pollinationsClient = null;
}

export async function getConfiguredTeamProviderModel(teamId: string) {
  const provider = await getTeamAssistantProvider(teamId);
  return provider?.model;
}
