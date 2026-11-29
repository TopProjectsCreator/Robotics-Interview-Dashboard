import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMemoryManager } from "./AssistantMemoryManager";

type Memory = {
  id: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
};

let records: Memory[] = [];
let audit: { id: string; memoryId: string; action: "created" | "updated" | "deleted"; actorId: string; actorName: string; createdAt: string }[] = [];
let nextId = 1;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), window.location.origin).pathname;
  const method = (init?.method ?? "GET").toUpperCase();
  const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
  if (path === "/api/assistant/memory" && method === "GET") {
    return jsonResponse({ items: records, audit });
  }
  if (path === "/api/assistant/memory" && method === "POST") {
    const data = JSON.parse(String(init?.body ?? "{}")) as { title: string; content: string };
    const now = new Date().toISOString();
    const created = { ...data, id: `memory-${nextId++}`, createdAt: now, updatedAt: now };
    records = [created, ...records];
    audit = [{ id: `audit-${nextId}`, memoryId: created.id, action: "created", actorId: "coord-1", actorName: "Coordinator", createdAt: now }, ...audit];
    return jsonResponse(created, 201);
  }
  const id = path.split("/").at(-1) ?? "";
  const index = records.findIndex((record) => record.id === id);
  if (index < 0) return jsonResponse({ error: "Assistant memory not found." }, 404);
  if (method === "PATCH") {
    const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<Memory>;
    records[index] = { ...records[index], ...patch, updatedAt: new Date().toISOString() };
    audit = [{ id: `audit-${nextId++}`, memoryId: id, action: "updated", actorId: "coord-1", actorName: "Coordinator", createdAt: new Date().toISOString() }, ...audit];
    return jsonResponse(records[index]);
  }
  if (method === "DELETE") {
    records = records.filter((record) => record.id !== id);
    audit = [{ id: `audit-${nextId++}`, memoryId: id, action: "deleted", actorId: "coord-1", actorName: "Coordinator", createdAt: new Date().toISOString() }, ...audit];
    return new Response(null, { status: 204 });
  }
  return jsonResponse({ error: "Not found" }, 404);
});

function renderManager() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AssistantMemoryManager teamId="team-1" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  records = [];
  audit = [];
  nextId = 1;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AssistantMemoryManager", () => {
  it("starts collapsed and explains that memory is deliberately team-scoped", async () => {
    renderManager();
    const toggle = screen.getByTestId("toggle-assistant-memory");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(await screen.findByText("No team memories yet")).toBeInTheDocument();
    expect(screen.getByText(/never saves chat details automatically/i)).toBeInTheDocument();
  });

  it("creates, edits, and removes a memory while refreshing audit metadata", async () => {
    renderManager();
    fireEvent.click(screen.getByTestId("toggle-assistant-memory"));
    await screen.findByText("No team memories yet");
    fireEvent.click(screen.getByRole("button", { name: "Add team memory" }));
    fireEvent.change(screen.getByTestId("input-memory-title"), { target: { value: "Build night" } });
    fireEvent.change(screen.getByTestId("input-memory-content"), { target: { value: "The team meets on Tuesdays." } });
    fireEvent.click(screen.getByRole("button", { name: "Save memory" }));

    expect(await screen.findByTestId("assistant-memory-memory-1")).toHaveTextContent("The team meets on Tuesdays.");
    expect(records[0]?.title).toBe("Build night");
    expect(screen.getByTestId("assistant-memory-audit")).toHaveTextContent("Coordinator");

    fireEvent.click(screen.getByRole("button", { name: "Edit Build night" }));
    fireEvent.change(screen.getByTestId("input-memory-content"), { target: { value: "The team meets on Wednesdays." } });
    fireEvent.click(screen.getByRole("button", { name: "Save memory" }));
    await waitFor(() => expect(records[0]?.content).toBe("The team meets on Wednesdays."));
    expect(await screen.findByTestId("assistant-memory-memory-1")).toHaveTextContent("Wednesdays");

    fireEvent.click(screen.getByRole("button", { name: "Delete Build night" }));
    fireEvent.click(screen.getByTestId("confirm-delete-memory-memory-1"));
    await waitFor(() => expect(records).toHaveLength(0));
    expect(await screen.findByText("No team memories yet")).toBeInTheDocument();
  });

  it("keeps the draft visible when a save request fails", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ items: [], audit: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Private details cannot be saved." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    }));
    renderManager();
    fireEvent.click(screen.getByTestId("toggle-assistant-memory"));
    fireEvent.click(await screen.findByRole("button", { name: "Add team memory" }));
    fireEvent.change(screen.getByTestId("input-memory-title"), { target: { value: "Restricted" } });
    fireEvent.change(screen.getByTestId("input-memory-content"), { target: { value: "A private detail" } });
    fireEvent.click(screen.getByRole("button", { name: "Save memory" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("input-memory-title")).toHaveValue("Restricted");
  });

  it("uses a separate cached memory list for each active team", async () => {
    const listResponse = (id: string, title: string) => new Response(JSON.stringify({
      items: [{ id, title, content: `${title} fact`, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      audit: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    fetchMock
      .mockImplementationOnce(async () => listResponse("memory-a", "Team A"))
      .mockImplementationOnce(async () => listResponse("memory-b", "Team B"));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AssistantMemoryManager teamId="team-a" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("toggle-assistant-memory"));
    expect(await screen.findByText("Team A fact")).toBeInTheDocument();
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AssistantMemoryManager teamId="team-b" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Team B fact")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
