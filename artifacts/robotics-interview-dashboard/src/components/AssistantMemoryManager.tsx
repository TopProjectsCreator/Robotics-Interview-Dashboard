import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Brain, Check, ChevronDown, ChevronRight, LoaderCircle, Pencil, Plus, RotateCcw, Save, Trash2, X } from "lucide-react";
import {
  getListAssistantTeamMemoryQueryKey,
  useCreateAssistantTeamMemory,
  useDeleteAssistantTeamMemory,
  useListAssistantTeamMemory,
  useUpdateAssistantTeamMemory,
} from "@workspace/api-client-react";
import type { AssistantTeamMemory } from "@workspace/api-client-react";

type Draft = { title: string; content: string };
const EMPTY_DRAFT: Draft = { title: "", content: "" };
const memoryQueryKeyForTeam = (teamId?: string) => [
  ...getListAssistantTeamMemoryQueryKey(),
  teamId ?? "unknown-team",
];

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

function formatDate(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function AssistantMemoryManager({ teamId }: { teamId?: string }) {
  const queryClient = useQueryClient();
  const memoryQueryKey = memoryQueryKeyForTeam(teamId);
  const memoryQuery = useListAssistantTeamMemory({
    query: { queryKey: memoryQueryKey, enabled: Boolean(teamId) },
  });
  const createMemory = useCreateAssistantTeamMemory();
  const updateMemory = useUpdateAssistantTeamMemory();
  const deleteMemory = useDeleteAssistantTeamMemory();
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const items = memoryQuery.data?.items ?? [];
  const audit = memoryQuery.data?.audit ?? [];
  const beginCreate = () => {
    setFeedback(null);
    setEditingId("new");
    setDraft({ ...EMPTY_DRAFT });
    setConfirmDeleteId(null);
  };
  const beginEdit = (memory: AssistantTeamMemory) => {
    setFeedback(null);
    setEditingId(memory.id);
    setDraft({ title: memory.title, content: memory.content });
    setConfirmDeleteId(null);
  };
  const cancelEdit = () => {
    setEditingId(null);
    setDraft({ ...EMPTY_DRAFT });
  };
  const save = async () => {
    if (!draft.title.trim() || !draft.content.trim()) {
      setFeedback({ kind: "error", text: "Add a title and team fact before saving." });
      return;
    }
    setFeedback(null);
    setSaving(true);
    try {
      const data = { title: draft.title.trim(), content: draft.content.trim() };
      if (editingId === "new") {
        await createMemory.mutateAsync({ data });
        setFeedback({ kind: "success", text: "Team memory saved." });
      } else if (editingId) {
        await updateMemory.mutateAsync({ memoryId: editingId, data });
        setFeedback({ kind: "success", text: "Team memory updated." });
      }
      await queryClient.invalidateQueries({ queryKey: memoryQueryKey });
      cancelEdit();
    } catch (error) {
      setFeedback({ kind: "error", text: messageFromError(error) });
    } finally {
      setSaving(false);
    }
  };
  const remove = async (memory: AssistantTeamMemory) => {
    setFeedback(null);
    try {
      await deleteMemory.mutateAsync({ memoryId: memory.id });
      await queryClient.invalidateQueries({ queryKey: memoryQueryKey });
      setConfirmDeleteId(null);
      if (editingId === memory.id) cancelEdit();
      setFeedback({ kind: "success", text: "Team memory removed." });
    } catch (error) {
      setFeedback({ kind: "error", text: messageFromError(error) });
    }
  };
  const namesById = new Map(items.map((item) => [item.id, item.title]));

  return (
    <section className="assistant-memory-manager" aria-label="Team assistant memory" data-testid="assistant-memory-manager">
      <div className="assistant-memory-heading">
        <button
          type="button"
          className="assistant-memory-heading-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          data-testid="toggle-assistant-memory"
        >
          {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <span className="assistant-memory-heading-icon"><Brain size={15} /></span>
          <span className="assistant-memory-heading-copy">
            <strong>Team memory</strong>
            <small>Facts the assistant can remember</small>
          </span>
          <span className="assistant-memory-total">{items.length}</span>
        </button>
        {expanded && (
          <button
            type="button"
            className="assistant-memory-add"
            onClick={beginCreate}
            aria-label="Add team memory"
            data-testid="create-assistant-memory"
            disabled={items.length >= 30}
            title={items.length >= 30 ? "This team has reached the 30-memory limit." : undefined}
          >
            <Plus size={14} /> New
          </button>
        )}
      </div>

      {expanded && (
        <div className="assistant-memory-content">
          <p className="assistant-memory-note">
            Shared only with this team. Save durable team facts, not applicant details or contact information. The assistant never saves chat details automatically.
            {items.length >= 30 && " Remove or edit an entry before adding another."}
          </p>
          {feedback && (
            <p className={`assistant-memory-feedback assistant-memory-feedback-${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"} data-testid="assistant-memory-feedback">
              {feedback.kind === "success" ? <Check size={13} /> : <Brain size={13} />}
              <span>{feedback.text}</span>
              <button type="button" onClick={() => setFeedback(null)} aria-label="Dismiss message"><X size={13} /></button>
            </p>
          )}

          {editingId && (
            <div className="assistant-memory-editor" data-testid="assistant-memory-editor">
              <div className="assistant-memory-editor-title">
                <strong>{editingId === "new" ? "New team memory" : "Edit team memory"}</strong>
                <button type="button" onClick={cancelEdit} aria-label="Close memory editor"><X size={15} /></button>
              </div>
              <label className="assistant-memory-field">
                <span>Title</span>
                <input
                  autoFocus
                  maxLength={80}
                  value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                  placeholder="e.g. Weekly build night"
                  data-testid="input-memory-title"
                />
              </label>
              <label className="assistant-memory-field">
                <span>Team fact</span>
                <textarea
                  maxLength={1200}
                  rows={4}
                  value={draft.content}
                  onChange={(event) => setDraft({ ...draft, content: event.target.value })}
                  placeholder="A durable team preference, convention, or fact…"
                  data-testid="input-memory-content"
                />
              </label>
              <p className="assistant-memory-privacy">Private applicant information and credentials are rejected by the server.</p>
              <div className="assistant-memory-editor-actions">
                <button type="button" className="assistant-memory-cancel" onClick={cancelEdit} disabled={saving}>Cancel</button>
                <button type="button" className="assistant-memory-save" onClick={save} disabled={saving} data-testid="save-assistant-memory">
                  {saving ? <LoaderCircle size={13} className="assistant-memory-spin" /> : <Save size={13} />}
                  {saving ? "Saving…" : "Save memory"}
                </button>
              </div>
            </div>
          )}

          {memoryQuery.isLoading && (
            <div className="assistant-memory-skeleton" role="status" aria-label="Loading team memory"><span /><span /></div>
          )}
          {memoryQuery.isError && !memoryQuery.isLoading && (
            <div className="assistant-memory-load-error" role="alert">
              <span>Team memory could not be loaded.</span>
              <button type="button" onClick={() => memoryQuery.refetch()} data-testid="retry-assistant-memory"><RotateCcw size={12} /> Retry</button>
            </div>
          )}
          {!memoryQuery.isLoading && !memoryQuery.isError && items.length === 0 && !editingId && (
            <div className="assistant-memory-empty" data-testid="assistant-memory-empty">
              <div className="assistant-memory-empty-mark"><Brain size={17} /></div>
              <strong>No team memories yet</strong>
              <span>Ask the assistant to remember a team fact, or add one here.</span>
              <button type="button" onClick={beginCreate}>Add the first memory <Plus size={13} /></button>
            </div>
          )}

          {!memoryQuery.isLoading && items.length > 0 && (
            <div className="assistant-memory-list">
              {items.map((memory) => (
                <article key={memory.id} className="assistant-memory-card" data-testid={`assistant-memory-${memory.id}`}>
                  <div className="assistant-memory-card-top">
                    <strong>{memory.title}</strong>
                    <div className="assistant-memory-card-actions">
                      <button type="button" onClick={() => beginEdit(memory)} aria-label={`Edit ${memory.title}`} data-testid={`edit-memory-${memory.id}`}><Pencil size={13} /></button>
                      <button type="button" onClick={() => setConfirmDeleteId(confirmDeleteId === memory.id ? null : memory.id)} aria-label={`Delete ${memory.title}`} data-testid={`delete-memory-${memory.id}`}><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <p className="assistant-memory-entry-content">{memory.content}</p>
                  <p className="assistant-memory-updated">Updated {formatDate(memory.updatedAt)}</p>
                  {confirmDeleteId === memory.id && (
                    <div className="assistant-memory-delete-confirm" role="group" aria-label={`Confirm deletion of ${memory.title}`}>
                      <span>Remove this shared memory?</span>
                      <button type="button" onClick={() => setConfirmDeleteId(null)}>Keep</button>
                      <button type="button" onClick={() => void remove(memory)} disabled={deleteMemory.isPending} data-testid={`confirm-delete-memory-${memory.id}`}>
                        {deleteMemory.isPending ? "Removing…" : "Remove"}
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}

          {!memoryQuery.isLoading && !memoryQuery.isError && audit.length > 0 && (
            <details className="assistant-memory-audit" data-testid="assistant-memory-audit">
              <summary>Recent changes <span>Latest {audit.length}</span></summary>
              <ol>
                {audit.map((event) => (
                  <li key={event.id}>
                    <span><strong>{event.action}</strong> · {namesById.get(event.memoryId) ?? `removed entry ${event.memoryId.slice(0, 8)}`}</span>
                    <small>{event.actorName} · {formatDate(event.createdAt)}</small>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
