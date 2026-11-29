import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { AssistantActivity, AssistantConversation, AssistantConversationList, AssistantModel, AssistantModelList, AuthSession } from "@workspace/api-client-react";
import { ArrowUp, Check, CircleAlert, History, LoaderCircle, LockKeyhole, Plus, RotateCcw, Settings2, ShieldCheck, Square, X } from "lucide-react";
import { getStoredAuthToken } from "../authSession";

type SettingsChange = { tool: string; detail: string };
type SettingsConfirmation = { token: string; summary: string; expiresAt: string };
type ActivityItem = AssistantActivity & { id: number; index?: number };
type ChatTurn = {
  id: number;
  kind: "user" | "assistant";
  text: string;
  activities?: AssistantActivity[];
  changes?: SettingsChange[];
};
type StreamSettings = {
  localUpdates?: Record<string, unknown>;
  changes?: SettingsChange[];
  pendingConfirmation?: boolean;
};

export interface SettingsAssistantChatProps {
  session: AuthSession | undefined;
  localSettings: Record<string, unknown>;
  onApplyLocalUpdates: (updates: Record<string, unknown>) => void | Promise<void>;
  onTeamSettingsSaved: () => void;
  renderMarkdown: (source: string) => ReactNode;
}

const SETTINGS_CONVERSATION_PREFIX = "[Settings] ";
const SETTINGS_TITLE = `${SETTINGS_CONVERSATION_PREFIX}Settings assistant`;
const STORAGE_PREFIX = "robotics-settings-assistant-conversation:";
const SETTINGS_SCOPE = "settings" as const;

const suggestions = [
  "What's the current theme?",
  "Show me the team inbox settings",
  "Set my density to compact",
];

// Local/browser-only writes never require refreshing server-backed team settings.
const PERSONAL_SETTINGS_TOOLS = new Set([
  "update_local_setting",
  "update_personal_notepad",
  "edit_own_feature_request",
  "delete_own_feature_request",
  "create_feature_request",
  "ack_broadcast",
  "create_snapshot",
]);

function apiPath(path: string): string {
  const base = import.meta.env.BASE_URL.endsWith("/")
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  return `${base}api${path.startsWith("/") ? path : `/${path}`}`;
}

async function apiFetchJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const token = getStoredAuthToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(apiPath(path), { ...init, headers, credentials: "include" });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
    throw new Error(typeof body?.error === "string" ? body.error : `Request failed (${response.status}).`);
  }
  return await response.json() as T;
}

function storageKey(session: AuthSession | undefined): string {
  return `${STORAGE_PREFIX}${session?.interviewerId ?? "account"}:${session?.teamId ?? "team"}`;
}

function readStoredConversationId(session: AuthSession | undefined): string {
  try {
    return window.localStorage.getItem(storageKey(session)) ?? "";
  } catch {
    return "";
  }
}

function conversationLabel(title: string): string {
  return title.startsWith(SETTINGS_CONVERSATION_PREFIX)
    ? title.slice(SETTINGS_CONVERSATION_PREFIX.length)
    : title;
}

function isTeamSettingsWrite(tool: string): boolean {
  return typeof tool === "string" && tool.length > 0 && !PERSONAL_SETTINGS_TOOLS.has(tool);
}

function isSettingsChange(value: unknown): value is SettingsChange {
  if (!value || typeof value !== "object") return false;
  const change = value as Record<string, unknown>;
  return typeof change.tool === "string" && typeof change.detail === "string";
}

function isActivity(value: unknown): value is AssistantActivity {
  if (!value || typeof value !== "object") return false;
  const activity = value as Record<string, unknown>;
  return typeof activity.tool === "string" && typeof activity.detail === "string";
}

function formatExpiry(expiresAt: string): string {
  const parsed = new Date(expiresAt);
  return Number.isNaN(parsed.getTime()) ? expiresAt : parsed.toLocaleString();
}

async function readSse(
  response: Response,
  onFrame: (frame: Record<string, unknown>) => void | Promise<void>,
): Promise<void> {
  if (!response.body) throw new Error("The settings assistant stream was unavailable.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const processFrame = async (rawFrame: string) => {
    const data = rawFrame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // A malformed frame should not discard the rest of the stream.
      return;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      await onFrame(parsed as Record<string, unknown>);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) await processFrame(frame);
      if (done) break;
    }
    if (buffer.trim()) await processFrame(buffer);
  } finally {
    reader.releaseLock();
  }
}

function SettingsActivityPills({ activities }: { activities: AssistantActivity[] }) {
  if (!activities.length) return null;
  return (
    <div className="mt-3 overflow-hidden rounded-xl border border-[#dce9e8] bg-[#f8faf9] dark:border-slate-700 dark:bg-slate-900/40" data-testid="settings-assistant-activities">
      <div className="flex items-center gap-1.5 bg-[#edf4f3] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#3d6b72] dark:bg-slate-800 dark:text-teal-200">
        <Settings2 size={12} className="text-[#16869a]" />
        {activities.length} tool call{activities.length > 1 ? "s" : ""}
      </div>
      <div className="divide-y divide-[#edf1f1] dark:divide-slate-700">
        {activities.map((activity, index) => (
          <div key={`${activity.tool}-${index}`} className="flex items-start gap-2.5 px-3 py-2" data-testid="settings-assistant-activity" data-tool={activity.tool}>
            <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#dce9e8] bg-white text-[#16869a] dark:border-slate-600 dark:bg-slate-800 dark:text-teal-300">
              <Settings2 size={12} aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="break-words text-xs font-semibold leading-none text-[#38555e] dark:text-slate-100">{activity.tool}</p>
              <p className="mt-1 truncate text-xs leading-none text-[#7c8c91] dark:text-slate-300" title={activity.detail}>
                {activity.detail || "—"}
              </p>
              {(activity.input || activity.output) && <details className="mt-1.5">
                <summary className="cursor-pointer text-[11px] font-medium text-[#16869a] dark:text-teal-300">Tool call details</summary>
                {activity.input && <><span className="mt-1 block text-[10px] font-semibold uppercase text-[#52666e] dark:text-slate-300">Input</span><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-white p-2 text-[11px] leading-4 text-[#33464d] dark:bg-slate-950 dark:text-slate-200">{activity.input}</pre></>}
                {activity.output && <><span className="mt-1 block text-[10px] font-semibold uppercase text-[#52666e] dark:text-slate-300">Result</span><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-white p-2 text-[11px] leading-4 text-[#33464d] dark:bg-slate-950 dark:text-slate-200">{activity.output}</pre></>}
              </details>}
            </div>
            <Check size={12} className="mt-1 shrink-0 text-[#3aa582]" aria-hidden="true" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function SettingsAssistantChat({
  session,
  localSettings,
  onApplyLocalUpdates,
  onTeamSettingsSaved,
  renderMarkdown,
}: SettingsAssistantChatProps) {
  const allowed = session?.authenticated === true && (session.role === "coordinator" || session.role === "admin");
  const [draft, setDraft] = useState("");
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [streamText, setStreamText] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<SettingsConfirmation | null>(null);
  const [model, setModel] = useState("");
  const [models, setModels] = useState<AssistantModel[]>([]);
  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const [conversationId, setConversationId] = useState(() => readStoredConversationId(session));
  const [historyLoading, setHistoryLoading] = useState(true);
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);
  const [lastQuestion, setLastQuestion] = useState("");
  const [lastToken, setLastToken] = useState("");

  const nextId = useRef(0);
  const streamRef = useRef("");
  const activitiesRef = useRef<ActivityItem[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(conversationId);
  const busyRef = useRef(false);
  const queueRef = useRef<string[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (transcriptRef.current) transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [turns, activities, streamText, pending, error, notice]);

  useEffect(() => {
    if (conversationId) {
      try {
        window.localStorage.setItem(storageKey(session), conversationId);
      } catch {
        // Private browsing can deny storage.
      }
    }
  }, [conversationId, session]);

  const loadMessages = async (id: string) => {
    const response = await apiFetchJson<{ items?: { question?: string; answer?: string; activities?: AssistantActivity[] }[] }>(
      `/assistant/conversations/${encodeURIComponent(id)}/messages?limit=50`,
    );
    const restored: ChatTurn[] = [];
    for (const item of response.items ?? []) {
      restored.push({ id: ++nextId.current, kind: "user", text: typeof item.question === "string" ? item.question : "" });
      restored.push({
        id: ++nextId.current,
        kind: "assistant",
        text: typeof item.answer === "string" ? item.answer : "",
        activities: Array.isArray(item.activities) ? item.activities.filter(isActivity) : [],
      });
    }
    if (mountedRef.current && activeIdRef.current === id) setTurns(restored);
  };

  const loadConversations = async (mode: "initial" | "keep" | "none") => {
    try {
      const response = await apiFetchJson<AssistantConversationList>("/assistant/conversations");
      const scoped = (response.items ?? [])
        .filter((item) => item.title.startsWith(SETTINGS_CONVERSATION_PREFIX))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      if (!mountedRef.current) return;
      setConversations(scoped);
      if (mode === "none") return;
      const stored = readStoredConversationId(session);
      const desired = mode === "initial" && !stored ? scoped[0]?.id ?? "" : stored || activeIdRef.current;
      const selected = desired && scoped.some((item) => item.id === desired) ? desired : scoped[0]?.id ?? "";
      if (selected) {
        const changed = selected !== activeIdRef.current;
        if (changed) {
          activeIdRef.current = selected;
          setConversationId(selected);
        }
        // A stored id is already in the ref on mount, but its transcript still needs loading.
        if (mode === "initial" || changed) await loadMessages(selected);
      } else if (mode === "initial") {
        activeIdRef.current = "";
        setConversationId("");
        setTurns([]);
      }
    } catch {
      // History is best-effort; the assistant still works without it.
    } finally {
      if (mountedRef.current) setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (!allowed) return;
    let active = true;
    void apiFetchJson<AssistantModelList>("/assistant/models")
      .then((list) => {
        if (!active || !mountedRef.current) return;
        const options = list.items?.length ? list.items : list.catalogItems ?? [];
        setModels(options);
        setModel((current) => current || options[0]?.id || "");
      })
      .catch(() => undefined);
    void loadConversations("initial");
    return () => {
      active = false;
    };
    // Session identity keys localStorage history; localSettings changes do not reload it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, session?.interviewerId, session?.teamId]);

  const buildPayload = (question: string, confirmationToken?: string, id = activeIdRef.current): Record<string, unknown> => ({
    question,
    scope: SETTINGS_SCOPE,
    settingsLocal: localSettings,
    ...(model ? { model } : {}),
    ...(id ? { conversationId: id } : {}),
    ...(confirmationToken ? { confirmationToken } : {}),
  });

  const pushActivity = (activity: AssistantActivity, index?: number) => {
    const id = ++nextId.current;
    const item: ActivityItem = { ...activity, id, ...(index === undefined ? {} : { index }) };
    if (index === undefined) {
      activitiesRef.current.push(item);
    } else {
      const at = activitiesRef.current.findIndex((entry) => entry.index === index);
      if (at >= 0) activitiesRef.current[at] = { ...item, id: activitiesRef.current[at].id };
      else activitiesRef.current.push(item);
    }
    if (mountedRef.current) setActivities([...activitiesRef.current]);
  };

  // Queue locally instead of POSTing to /queue: the server's queue schema does
  // not carry `scope`/`settingsLocal`, so a queued settings prompt would run in
  // general scope. Holding it in the browser preserves the settings allowlist.
  const queuePrompt = (question: string) => {
    const trimmed = question.trim();
    if (!allowed || !trimmed) return;
    queueRef.current.push(trimmed);
    setQueuedPrompts([...queueRef.current]);
    setNotice("Queued — it will run after this answer finishes.");
    setDraft("");
  };

  const send = async (question: string, confirmationToken?: string) => {
    const trimmed = question.trim();
    if (!allowed) return;
    if (busyRef.current) {
      if (trimmed && !confirmationToken) queuePrompt(trimmed);
      return;
    }
    if (!trimmed) return;
    setError("");
    setNotice("");
    setPending(null);
    setActivities([]);
    activitiesRef.current = [];
    setStreamText("");
    streamRef.current = "";
    busyRef.current = true;
    setBusy(true);

    let id = activeIdRef.current;
    if (!id) {
      try {
        const created = await apiFetchJson<AssistantConversation>("/assistant/conversations", {
          method: "POST",
          body: JSON.stringify({ title: SETTINGS_TITLE }),
        });
        id = created.id;
        activeIdRef.current = id;
        setConversationId(id);
      } catch (caught) {
        busyRef.current = false;
        setBusy(false);
        if (mountedRef.current) {
          setError(caught instanceof Error ? caught.message : "A settings conversation could not be started.");
        }
        return;
      }
    }
    if (!confirmationToken) {
      setTurns((current) => [...current, { id: ++nextId.current, kind: "user", text: trimmed }]);
      setLastQuestion(trimmed);
      setLastToken("");
    } else {
      setLastToken(confirmationToken);
    }
    setDraft("");

    const controller = new AbortController();
    abortRef.current = controller;
    let finalReceived = false;
    let cancelled = false;
    try {
      const headers = new Headers({ "Content-Type": "application/json", Accept: "text/event-stream" });
      const token = getStoredAuthToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      const response = await fetch(apiPath("/assistant/ask/stream"), {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(buildPayload(confirmationToken ? "confirm" : trimmed, confirmationToken, id)),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
        throw new Error(typeof body?.error === "string"
          ? body.error
          : `The settings assistant could not respond (${response.status}).`);
      }

      await readSse(response, async (frame) => {
        if (typeof frame.error === "string" && frame.error) throw new Error(frame.error);
        if (frame.cancelled === true) {
          cancelled = true;
          return;
        }
        if (typeof frame.model === "string" && frame.model) setModel(frame.model);
        if (typeof frame.delta === "string" && frame.delta) {
          streamRef.current += frame.delta;
          if (mountedRef.current) setStreamText(streamRef.current);
          return;
        }
        if (frame.toolCallStart) return; // toolCallStart is a progress hint; activity frames carry the detail.
        if (frame.activity && typeof frame.activity === "object") {
          const activity = frame.activity as AssistantActivity;
          if (isActivity(activity)) {
            pushActivity(activity, typeof frame.activityIndex === "number" ? frame.activityIndex : undefined);
          }
          return;
        }
        if (frame.confirmation && typeof frame.confirmation === "object") {
          const confirmation = frame.confirmation as Record<string, unknown>;
          if (typeof confirmation.token === "string" && typeof confirmation.summary === "string") {
            setPending({
              token: confirmation.token,
              summary: confirmation.summary,
              expiresAt: typeof confirmation.expiresAt === "string" ? confirmation.expiresAt : "",
            });
          }
          return;
        }
        if (frame.done === true) {
          finalReceived = true;
          const rawSettings = frame.settings && typeof frame.settings === "object"
            ? frame.settings as Record<string, unknown>
            : {};
          const settings: StreamSettings = {
            localUpdates: rawSettings.localUpdates && typeof rawSettings.localUpdates === "object" && !Array.isArray(rawSettings.localUpdates)
              ? rawSettings.localUpdates as Record<string, unknown>
              : {},
            changes: Array.isArray(rawSettings.changes) ? rawSettings.changes.filter(isSettingsChange) : [],
            pendingConfirmation: rawSettings.pendingConfirmation === true,
          };
          if (Object.keys(settings.localUpdates ?? {}).length > 0) await onApplyLocalUpdates(settings.localUpdates ?? {});
          if (settings.changes?.some((change) => isTeamSettingsWrite(change.tool))) onTeamSettingsSaved();
          const answer = typeof frame.answer === "string" && frame.answer
            ? frame.answer
            : streamRef.current || "Settings check complete.";
          const doneActivities = Array.isArray(frame.activities) ? frame.activities.filter(isActivity) : activitiesRef.current;
          setTurns((current) => [...current, {
            id: ++nextId.current,
            kind: "assistant",
            text: answer,
            activities: doneActivities,
            changes: settings.changes ?? [],
          }]);
          streamRef.current = "";
          activitiesRef.current = [];
          if (mountedRef.current) {
            setStreamText("");
            setActivities([]);
            setPending((current) => settings.pendingConfirmation ? current : null);
          }
        }
      });
      if (cancelled) {
        if (mountedRef.current) setNotice("Stopped before an answer was returned.");
      } else if (!finalReceived) {
        throw new Error("The settings assistant stream ended before a result arrived.");
      }
      if (finalReceived) void loadConversations("keep");
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (mountedRef.current) {
        setError(caught instanceof Error ? caught.message : "The settings assistant could not complete that request.");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        if (!controller.signal.aborted && queueRef.current.length > 0) {
          const next = queueRef.current.shift() ?? "";
          setQueuedPrompts([...queueRef.current]);
          queueMicrotask(() => {
            if (mountedRef.current && !abortRef.current) void send(next);
          });
        }
      }
    }
  };

  const stop = () => {
    abortRef.current?.abort();
    busyRef.current = false;
    queueRef.current = [];
    setQueuedPrompts([]);
    streamRef.current = "";
    setStreamText("");
    setBusy(false);
    setNotice("Stopped.");
    const id = activeIdRef.current;
    if (id) void apiFetchJson(`/assistant/conversations/${encodeURIComponent(id)}/stop`, { method: "POST" }).catch(() => undefined);
  };

  const startNewConversation = () => {
    abortRef.current?.abort();
    busyRef.current = false;
    setBusy(false);
    activeIdRef.current = "";
    setConversationId("");
    setTurns([]);
    setActivities([]);
    activitiesRef.current = [];
    setStreamText("");
    streamRef.current = "";
    setPending(null);
    setNotice("");
    queueRef.current = [];
    setQueuedPrompts([]);
    void loadConversations("none");
  };

  const selectConversation = (id: string) => {
    if (!id) {
      startNewConversation();
      return;
    }
    if (id === activeIdRef.current) return;
    abortRef.current?.abort();
    busyRef.current = false;
    setBusy(false);
    activeIdRef.current = id;
    setConversationId(id);
    setTurns([]);
    setActivities([]);
    activitiesRef.current = [];
    setStreamText("");
    streamRef.current = "";
    setPending(null);
    setError("");
    setNotice("");
    queueRef.current = [];
    setQueuedPrompts([]);
    setHistoryLoading(true);
    void loadMessages(id).finally(() => {
      if (mountedRef.current) setHistoryLoading(false);
    });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send(draft);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send(draft);
    }
  };

  if (!allowed) {
    return (
      <section
        aria-labelledby="settings-assistant-title"
        className="rounded-xl border border-border bg-card p-5 text-card-foreground"
        data-testid="settings-assistant-denied"
      >
        <div className="flex items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
            <LockKeyhole size={17} aria-hidden="true" />
          </span>
          <div>
            <h3 id="settings-assistant-title" className="text-sm font-semibold">Settings assistant unavailable</h3>
            <p className="mt-1 text-sm leading-5 text-muted-foreground">
              Sign in with a coordinator or admin account to inspect settings.
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-labelledby="settings-assistant-title"
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground"
      data-testid="settings-assistant-panel"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
            <Settings2 size={17} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h3 id="settings-assistant-title" className="text-sm font-semibold">Settings assistant</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              A private lane for personal and team preferences{model ? ` · ${model}` : ""}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-[10px] font-medium text-muted-foreground" data-testid="settings-assistant-scope">
            <ShieldCheck size={12} className="text-primary" aria-hidden="true" />
            Settings only
          </span>
          {busy && (
            <button
              type="button"
              onClick={stop}
              data-testid="button-settings-assistant-stop"
              aria-label="Stop settings assistant"
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-semibold text-foreground hover:bg-muted"
            >
              <Square size={12} aria-hidden="true" /> Stop
            </button>
          )}
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/15 px-4 py-2" data-testid="settings-assistant-toolbar">
        <History size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <label htmlFor="settings-assistant-history" className="sr-only">Settings conversation history</label>
        <select
          id="settings-assistant-history"
          value={conversationId}
          onChange={(event) => selectConversation(event.target.value)}
          data-testid="settings-assistant-history-select"
          className="h-8 min-w-0 max-w-[16rem] flex-1 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="">New settings conversation</option>
          {conversations.map((conversation) => (
            <option key={conversation.id} value={conversation.id}>{conversationLabel(conversation.title)}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={startNewConversation}
          data-testid="button-settings-assistant-new"
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-muted"
        >
          <Plus size={12} aria-hidden="true" /> New
        </button>
        <label htmlFor="settings-assistant-model" className="sr-only">Settings assistant model</label>
        <select
          id="settings-assistant-model"
          value={model}
          onChange={(event) => setModel(event.target.value)}
          data-testid="settings-assistant-model-picker"
          className="h-8 min-w-0 max-w-[12rem] flex-1 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {model && !models.some((option) => option.id === model) && <option value={model}>{model}</option>}
          {models.map((option) => (
            <option key={option.id} value={option.id}>{option.name || option.id}</option>
          ))}
        </select>
        {queuedPrompts.length > 0 && (
          <span className="rounded-full border border-primary/20 bg-primary/5 px-2 py-0.5 text-[10px] font-medium text-primary" data-testid="settings-assistant-queue-count">
            {queuedPrompts.length} queued
          </span>
        )}
      </div>

      <div
        ref={transcriptRef}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-4"
        aria-label="Settings assistant conversation"
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        data-testid="settings-assistant-transcript"
      >
        {historyLoading ? (
          <div className="mx-auto my-auto text-xs text-muted-foreground" role="status">Loading settings conversation…</div>
        ) : turns.length === 0 && activities.length === 0 && !busy && !streamText ? (
          <div className="mx-auto my-auto w-full max-w-md py-5 text-center" data-testid="settings-assistant-empty">
            <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl border border-border bg-background text-primary">
              <Settings2 size={20} aria-hidden="true" />
            </div>
            <h4 className="mt-3 text-sm font-semibold">A clear view of your settings</h4>
            <p className="mx-auto mt-1 max-w-sm text-xs leading-5 text-muted-foreground">
              Ask about a preference or request a change. Shared team changes wait for your approval.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {suggestions.map((suggestion, index) => (
                <button
                  type="button"
                  key={suggestion}
                  onClick={() => setDraft(suggestion)}
                  data-testid={`settings-assistant-suggestion-${index + 1}`}
                  className="rounded-full border border-border bg-background px-3 py-1.5 text-left text-[11px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {turns.map((turn) => (
              <article
                key={turn.id}
                className={`max-w-[92%] rounded-xl border px-3.5 py-3 sm:max-w-[82%] ${
                  turn.kind === "user"
                    ? "ml-auto border-primary/20 bg-primary/10"
                    : "mr-auto border-border bg-background"
                }`}
                data-testid={`settings-assistant-turn-${turn.kind}-${turn.id}`}
              >
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-[.1em] text-muted-foreground">
                  {turn.kind === "user" ? "You" : "Settings assistant"}
                </p>
                {turn.kind === "assistant"
                  ? renderMarkdown(turn.text)
                  : <p className="whitespace-pre-wrap break-words text-sm leading-5">{turn.text}</p>}
                {turn.kind === "assistant" && <SettingsActivityPills activities={turn.activities ?? []} />}
                {turn.kind === "assistant" && turn.changes && turn.changes.length > 0 && (
                  <div className="mt-3 rounded-lg border border-primary/20 bg-primary/5 p-3" data-testid="settings-assistant-saved-summary">
                    <p className="flex items-center gap-1.5 text-[11px] font-semibold text-primary">
                      <Check size={13} aria-hidden="true" /> Saved settings
                    </p>
                    <ul className="mt-2 space-y-1.5">
                      {turn.changes.map((change, index) => (
                        <li key={`${change.tool}-${index}`} className="flex min-w-0 flex-wrap justify-between gap-x-3 text-xs" data-testid={`settings-assistant-saved-change-${index + 1}`}>
                          <span className="text-muted-foreground">{change.detail}</span>
                          <span className="break-all font-mono text-[10px] text-muted-foreground">{change.tool}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </article>
            ))}
            {streamText && (
              <article className="mr-auto max-w-[92%] rounded-xl border border-border bg-background px-3.5 py-3 sm:max-w-[82%]" data-testid="settings-assistant-streaming">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-[.1em] text-muted-foreground">Settings assistant</p>
                <div className="text-sm leading-5 text-foreground">{renderMarkdown(streamText)}</div>
              </article>
            )}
            <SettingsActivityPills activities={activities} />
            {busy && (
              <div className="mr-auto flex items-center gap-2 rounded-lg bg-muted/35 px-3 py-2 text-xs text-muted-foreground" role="status" data-testid="settings-assistant-working">
                <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                Working through your settings…
              </div>
            )}
            {notice && (
              <p className="mx-auto text-center text-xs text-muted-foreground" role="status" data-testid="settings-assistant-notice">{notice}</p>
            )}
          </>
        )}
      </div>

      {pending && (
        <div className="mx-4 mb-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5" data-testid="settings-assistant-confirmation">
          <div className="flex items-start gap-2">
            <ShieldCheck size={16} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold">Approval required</p>
              <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{pending.summary}</p>
              <p className="mt-1 text-[10px] text-muted-foreground" data-testid="settings-assistant-confirmation-expiry">
                Expires {formatExpiry(pending.expiresAt)}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void send("confirm", pending.token)}
                  disabled={busy}
                  data-testid="button-settings-assistant-approve"
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Check size={14} aria-hidden="true" /> Approve change
                </button>
                <button
                  type="button"
                  onClick={() => setPending(null)}
                  disabled={busy}
                  data-testid="button-settings-assistant-cancel"
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50"
                >
                  <X size={14} aria-hidden="true" /> Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mx-4 mb-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs text-destructive" role="alert" aria-live="assertive" data-testid="settings-assistant-error">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
          <button
            type="button"
            onClick={() => {
              setError("");
              if (lastToken) void send("confirm", lastToken);
              else void send(lastQuestion || "Review my settings");
            }}
            className="ml-auto inline-flex shrink-0 items-center gap-1 font-semibold underline underline-offset-2"
            data-testid="button-settings-assistant-retry"
            aria-label="Retry the last settings request"
          >
            <RotateCcw size={12} aria-hidden="true" /> Retry
          </button>
        </div>
      )}

      <form onSubmit={submit} className="border-t border-border bg-muted/20 p-3 sm:p-4" data-testid="settings-assistant-composer">
        <label htmlFor="settings-assistant-input" className="sr-only">Ask about your settings</label>
        <div className="flex items-end gap-2 rounded-xl border border-input bg-background p-2 transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/20">
          <textarea
            id="settings-assistant-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            maxLength={8000}
            placeholder="Ask about a setting or describe a change…"
            data-testid="input-settings-assistant-question"
            className="max-h-32 min-h-[48px] min-w-0 flex-1 resize-y bg-transparent px-1 py-1.5 text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground"
          />
          {busy && activeIdRef.current && (
            <button
              type="button"
              onClick={() => queuePrompt(draft)}
              disabled={!draft.trim()}
              data-testid="button-settings-assistant-queue"
              className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-2.5 text-xs font-semibold text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
            >
              Queue
            </button>
          )}
          <button
            type="submit"
            disabled={busy || !draft.trim()}
            data-testid="button-settings-assistant-send"
            aria-label="Send settings question"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp size={17} aria-hidden="true" />
          </button>
        </div>
        <p className="mt-2 px-1 text-[10px] leading-4 text-muted-foreground" data-testid="settings-assistant-composer-hint">
          Enter to send · Shift+Enter for a new line · Shared changes ask before saving
        </p>
      </form>
    </section>
  );
}
