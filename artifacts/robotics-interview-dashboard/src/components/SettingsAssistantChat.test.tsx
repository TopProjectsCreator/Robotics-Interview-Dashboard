import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantConversation, AuthSession } from "@workspace/api-client-react";
import { SettingsAssistantChat } from "./SettingsAssistantChat";

vi.mock("../authSession", () => ({
  getStoredAuthToken: vi.fn(() => null),
}));

const coordinator: AuthSession = {
  authenticated: true,
  role: "coordinator",
  teamId: "team-fixture",
  interviewerId: "coordinator-1",
};

const localSettings: Record<string, unknown> = {
  "profile.displayName": "Ava",
  "profile.initials": "A",
  "appearance.theme": "light",
  "appearance.density": "comfortable",
  "appearance.showPhotos": true,
  "appearance.reduceMotion": false,
  "applicants.defaultSort": "rank",
  "live.autoRefresh": true,
  "live.realtime": true,
  "live.refreshMs": 3000,
};

type FetchCall = { url: string; init?: RequestInit };
type StreamResponse = Response | (() => Promise<Response>);

const fetchCalls: FetchCall[] = [];
const streamQueue: StreamResponse[] = [];
let conversationList: AssistantConversation[] = [];
let messageMap: Record<string, unknown[]> = {};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function sseResponse(frames: (unknown | string)[], options: { split?: boolean } = {}): Response {
  const encoded = new TextEncoder().encode(
    frames.map((frame) => typeof frame === "string" ? frame : `data: ${JSON.stringify(frame)}\n\n`).join(""),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.split && encoded.length > 8) {
        const midpoint = Math.floor(encoded.length / 2);
        controller.enqueue(encoded.slice(0, midpoint));
        setTimeout(() => {
          controller.enqueue(encoded.slice(midpoint));
          controller.close();
        }, 15);
      } else {
        controller.enqueue(encoded);
        controller.close();
      }
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function doneFrame(
  answer: string,
  settings: Record<string, unknown> = {},
  activities: unknown[] = [],
): Record<string, unknown> {
  return {
    done: true,
    answer,
    activities,
    model: "model-a",
    settings: { localUpdates: {}, changes: [], pendingConfirmation: false, ...settings },
  };
}

function conversation(id: string, title: string, updatedAt = "2026-01-01T00:00:00Z"): AssistantConversation {
  return { id, title, createdAt: "2026-01-01T00:00:00Z", updatedAt, messageCount: 0 };
}

function askCalls(): FetchCall[] {
  return fetchCalls.filter((call) => new URL(call.url, window.location.origin).pathname.endsWith("/api/assistant/ask/stream"));
}

function bodyOf(call: FetchCall | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init?.body ?? "{}")) as Record<string, unknown>;
}

beforeEach(() => {
  fetchCalls.length = 0;
  streamQueue.length = 0;
  conversationList = [];
  messageMap = {};
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url, window.location.origin).pathname;
    fetchCalls.push({ url, init });
    if (path.endsWith("/api/assistant/models")) {
      return jsonResponse({
        items: [{ id: "model-a", name: "Model A" }, { id: "model-b", name: "Model B" }],
        catalogItems: [],
      });
    }
    if (path.endsWith("/api/assistant/conversations") && (!init?.method || init.method === "GET")) {
      return jsonResponse({ items: conversationList });
    }
    if (path.endsWith("/api/assistant/conversations") && init?.method === "POST") {
      const created = conversation("conv-new", "New conversation", "2030-01-02T00:00:00Z");
      conversationList = [created, ...conversationList];
      return jsonResponse(created);
    }
    const messagesMatch = path.match(/\/api\/assistant\/conversations\/([^/]+)\/messages$/);
    if (messagesMatch) {
      return jsonResponse({ items: messageMap[decodeURIComponent(messagesMatch[1])] ?? [] });
    }
    if (path.endsWith("/api/assistant/ask/stream")) {
      const next = streamQueue.shift();
      if (typeof next === "function") return await next();
      if (next) return next;
      throw new Error("Unexpected settings assistant stream request");
    }
    if (path.endsWith("/queue")) return jsonResponse({ items: [], isRunning: true });
    if (path.endsWith("/stop")) return jsonResponse({ items: [], isRunning: false });
    throw new Error(`Unhandled fetch: ${path}`);
  }));
});

function renderPanel(
  session: AuthSession | undefined = coordinator,
  renderMarkdown: (source: string) => ReactNode = (source) => <p>{source}</p>,
) {
  const onApplyLocalUpdates = vi.fn();
  const onTeamSettingsSaved = vi.fn();
  render(
    <SettingsAssistantChat
      session={session}
      localSettings={localSettings}
      onApplyLocalUpdates={onApplyLocalUpdates}
      onTeamSettingsSaved={onTeamSettingsSaved}
      renderMarkdown={renderMarkdown}
    />,
  );
  return { onApplyLocalUpdates, onTeamSettingsSaved };
}

function ask(question: string) {
  fireEvent.change(screen.getByTestId("input-settings-assistant-question"), { target: { value: question } });
  fireEvent.click(screen.getByTestId("button-settings-assistant-send"));
}

async function selectedModel() {
  await waitFor(() => expect(screen.getByTestId("settings-assistant-model-picker")).toHaveValue("model-a"));
}

describe("SettingsAssistantChat", () => {
  it("denies a missing session or non-admin role without making an API call", () => {
    const { rerender } = render(
      <SettingsAssistantChat
        session={undefined}
        localSettings={{}}
        onApplyLocalUpdates={vi.fn()}
        onTeamSettingsSaved={vi.fn()}
        renderMarkdown={(source) => <p>{source}</p>}
      />,
    );
    expect(screen.getByTestId("settings-assistant-denied")).toHaveTextContent("coordinator or admin");
    rerender(
      <SettingsAssistantChat
        session={{ authenticated: true, role: "treasurer" }}
        localSettings={{}}
        onApplyLocalUpdates={vi.fn()}
        onTeamSettingsSaved={vi.fn()}
        renderMarkdown={(source) => <p>{source}</p>}
      />,
    );
    expect(screen.getByTestId("settings-assistant-denied")).toBeInTheDocument();
    expect(fetchCalls).toHaveLength(0);
  });

  it("streams deltas as markdown and replaces them with the final answer exactly once", async () => {
    let release: () => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ status: "working" })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: "The current " })}\n\n`));
        release = () => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: "theme is light." })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneFrame("The current theme is light."))}\n\n`));
          controller.close();
        };
      },
    });
    streamQueue.push(new Response(body, { status: 200 }));
    renderPanel();
    ask("What's the current theme?");

    expect(await screen.findByTestId("settings-assistant-streaming")).toHaveTextContent("The current");
    expect(screen.getByTestId("settings-assistant-working")).toBeInTheDocument();
    expect(screen.getByTestId("settings-assistant-transcript").textContent).not.toContain("theme is light.");
    act(() => release());
    expect(await screen.findByText("The current theme is light.")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-assistant-streaming")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-assistant-transcript").textContent?.match(/The current theme is light\./g)).toHaveLength(1);
    expect(bodyOf(askCalls()[0])).toMatchObject({ question: "What's the current theme?", scope: "settings", settingsLocal: localSettings });
  });

  it("shows expandable activity pills with tool, detail, input and result", async () => {
    const activity = {
      tool: "get_team_theme",
      detail: "Read the current team theme",
      input: "{}",
      output: '{"theme":"dark"}',
    };
    streamQueue.push(sseResponse([
      { activity, activityIndex: 0 },
      doneFrame("Your current theme is dark.", {}, [activity]),
    ]));
    renderPanel();
    ask("What's the current theme?");

    const row = await screen.findByTestId("settings-assistant-activity");
    expect(row).toHaveAttribute("data-tool", "get_team_theme");
    expect(row).toHaveTextContent("Read the current team theme");
    fireEvent.click(within(row).getByText("Tool call details"));
    expect(within(row).getByText("Input")).toBeInTheDocument();
    expect(within(row).getByText("Result")).toBeInTheDocument();
    expect(within(row).getByText('{"theme":"dark"}')).toBeInTheDocument();
    expect(await screen.findByText("Your current theme is dark.")).toBeInTheDocument();
    expect(screen.getAllByTestId("settings-assistant-activity")).toHaveLength(1);
  });

  it("answers a read-only theme question from the read tool activity", async () => {
    streamQueue.push(sseResponse([
      { toolCallStart: { tool: "get_team_theme", detail: "Reading theme" } },
      { activity: { tool: "get_team_theme", detail: "Checked this browser's theme", output: '{"appearance.theme":"light"}' }, activityIndex: 0 },
      doneFrame("Your current theme is light.", {}, [{ tool: "get_team_theme", detail: "Checked this browser's theme" }]),
    ]));
    renderPanel();
    ask("what is the current theme");
    expect(await screen.findByText("Your current theme is light.")).toBeInTheDocument();
    expect(screen.getByTestId("settings-assistant-activity")).toHaveAttribute("data-tool", "get_team_theme");
  });

  it("waits for approval of the new confirmation frame and resends the token", async () => {
    streamQueue.push(sseResponse([
      { confirmation: { token: "confirm-fixture", summary: "Set the team chat slow mode to 10 seconds.", expiresAt: "2030-01-01T00:00:00Z" } },
      doneFrame("The team slow mode can be changed.", { pendingConfirmation: true }),
    ], { split: true }));
    streamQueue.push(sseResponse([doneFrame("The team setting is now saved.", {
      changes: [{ tool: "update_chat_settings", detail: "Set chat slow mode to 10 seconds." }],
    })]));
    renderPanel();
    ask("Set chat slow mode to 10 seconds");

    const card = await screen.findByTestId("settings-assistant-confirmation");
    expect(card).toHaveTextContent("Set the team chat slow mode to 10 seconds.");
    expect(screen.getByTestId("settings-assistant-confirmation-expiry")).toBeInTheDocument();
    expect(askCalls()).toHaveLength(1);
    expect(bodyOf(askCalls()[0])).not.toHaveProperty("localSettings");
    fireEvent.click(screen.getByTestId("button-settings-assistant-approve"));
    await waitFor(() => expect(askCalls()).toHaveLength(2));
    expect(bodyOf(askCalls()[1])).toMatchObject({
      question: "confirm",
      confirmationToken: "confirm-fixture",
      scope: "settings",
      settingsLocal: localSettings,
      conversationId: "conv-new",
    });
    expect(await screen.findByTestId("settings-assistant-saved-summary")).toHaveTextContent("Set chat slow mode to 10 seconds.");
  });

  it("clears the pending confirmation when the coordinator cancels", async () => {
    streamQueue.push(sseResponse([
      { confirmation: { token: "confirm-fixture", summary: "Replace the team logo.", expiresAt: "2030-01-01T00:00:00Z" } },
      doneFrame("Approval is needed before replacing the logo.", { pendingConfirmation: true }),
    ]));
    renderPanel();
    ask("Replace the team logo");
    expect(await screen.findByTestId("settings-assistant-confirmation")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-assistant-cancel"));
    expect(screen.queryByTestId("settings-assistant-confirmation")).not.toBeInTheDocument();
    expect(askCalls()).toHaveLength(1);
  });

  it("applies local updates, refreshes team settings and lists saved changes", async () => {
    const { onApplyLocalUpdates, onTeamSettingsSaved } = renderPanel({ ...coordinator, role: "admin" });
    streamQueue.push(sseResponse([doneFrame("Your preferences are updated.", {
      localUpdates: { "appearance.density": "compact" },
      changes: [
        { tool: "update_local_setting", detail: "Set density to compact in this browser." },
        { tool: "update_team_theme", detail: "Set the team theme to dark." },
      ],
    })]));
    ask("Use compact view and switch the team theme to dark");

    const summary = await screen.findByTestId("settings-assistant-saved-summary");
    expect(summary).toHaveTextContent("Set density to compact in this browser.");
    expect(summary).toHaveTextContent("Set the team theme to dark.");
    expect(onApplyLocalUpdates).toHaveBeenCalledWith({ "appearance.density": "compact" });
    expect(onTeamSettingsSaved).toHaveBeenCalledTimes(1);
  });

  it("lists only settings conversations and restores a selected transcript across reloads", async () => {
    conversationList = [
      conversation("settings-1", "[Settings] Settings assistant", "2026-02-02T00:00:00Z"),
      conversation("settings-2", "[Settings] Inbox review", "2026-02-03T00:00:00Z"),
      conversation("general-1", "Regular assistant chat", "2026-02-04T00:00:00Z"),
    ];
    messageMap["settings-2"] = [
      { question: "Show me the team inbox settings", answer: "The team inbox is active.", activities: [] },
    ];
    window.localStorage.setItem("robotics-settings-assistant-conversation:coordinator-1:team-fixture", "settings-2");

    renderPanel();
    const picker = screen.getByTestId("settings-assistant-history-select");
    await waitFor(() => expect(within(picker).getAllByRole("option")).toHaveLength(3));
    expect(within(picker).getByRole("option", { name: "Inbox review" })).toBeInTheDocument();
    expect(within(picker).queryByRole("option", { name: "Regular assistant chat" })).not.toBeInTheDocument();
    expect(await screen.findByText("Show me the team inbox settings")).toBeInTheDocument();
    expect(screen.getByText("The team inbox is active.")).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "settings-1" } });
    await waitFor(() => expect(screen.queryByText("The team inbox is active.")).not.toBeInTheDocument());
    expect(window.localStorage.getItem("robotics-settings-assistant-conversation:coordinator-1:team-fixture")).toBe("settings-1");

    fireEvent.click(screen.getByTestId("button-settings-assistant-new"));
    expect(await screen.findByTestId("settings-assistant-empty")).toBeInTheDocument();
    expect(screen.getByTestId("settings-assistant-suggestion-2")).toHaveTextContent("Show me the team inbox settings");
  });

  it("sends the selected model with the settings-scope request", async () => {
    streamQueue.push(sseResponse([doneFrame("Theme checked.")]));
    renderPanel();
    await selectedModel();
    fireEvent.change(screen.getByTestId("settings-assistant-model-picker"), { target: { value: "model-b" } });
    expect(screen.getByTestId("settings-assistant-panel")).toHaveTextContent("model-b");
    ask("What's the current theme?");
    expect(await screen.findByText("Theme checked.")).toBeInTheDocument();
    expect(bodyOf(askCalls()[0])).toMatchObject({ scope: "settings", model: "model-b" });
  });

  it("queues a follow-up locally and runs it in settings scope after the active answer", async () => {
    let release: () => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ status: "working" })}\n\n`));
        release = () => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneFrame("Done."))}\n\n`));
          controller.close();
        };
      },
    });
    streamQueue.push(new Response(body, { status: 200 }));
    streamQueue.push(sseResponse([doneFrame("Queue answer.")]));
    renderPanel();
    ask("What's the current theme?");
    await screen.findByTestId("settings-assistant-working");
    fireEvent.change(screen.getByTestId("input-settings-assistant-question"), { target: { value: "Now show the inbox settings" } });
    fireEvent.click(screen.getByTestId("button-settings-assistant-queue"));
    await waitFor(() => expect(screen.getByTestId("settings-assistant-queue-count")).toHaveTextContent("1 queued"));
    expect(screen.getByTestId("settings-assistant-notice")).toHaveTextContent("Queued");
    expect(fetchCalls.some((call) => new URL(call.url, window.location.origin).pathname.endsWith("/queue"))).toBe(false);

    act(() => release());
    await waitFor(() => expect(askCalls()).toHaveLength(2));
    expect(bodyOf(askCalls()[1])).toMatchObject({
      question: "Now show the inbox settings",
      scope: "settings",
      settingsLocal: localSettings,
    });
    expect(await screen.findByText("Queue answer.")).toBeInTheDocument();
  });

  it("tolerates malformed stream frames and reports server errors accessibly", async () => {
    streamQueue.push(new Response(null, { status: 503 }));
    renderPanel();
    ask("What's the current theme?");
    expect(await screen.findByTestId("settings-assistant-error")).toHaveTextContent("503");

    streamQueue.push(sseResponse([
      "data: {not valid json\n\n",
      doneFrame("The theme is light.", {}, []),
    ]));
    fireEvent.click(screen.getByTestId("button-settings-assistant-retry"));
    expect(await screen.findByText("The theme is light.")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-assistant-error")).not.toBeInTheDocument();
  });

  it("renders replies through the Markdown renderer prop", async () => {
    streamQueue.push(sseResponse([doneFrame("**Dark** theme\n\n- Compact density")]));
    renderPanel(coordinator, (source) => (
      <div data-testid="markdown-renderer-output">
        <strong>{source.match(/\*\*(.*?)\*\*/)?.[1]}</strong>
        <ul><li>Compact density</li></ul>
      </div>
    ));
    ask("What theme am I using?");
    const rendered = await screen.findByTestId("markdown-renderer-output");
    expect(rendered.querySelector("strong")).toHaveTextContent("Dark");
    expect(rendered.querySelector("li")).toHaveTextContent("Compact density");
  });
});
