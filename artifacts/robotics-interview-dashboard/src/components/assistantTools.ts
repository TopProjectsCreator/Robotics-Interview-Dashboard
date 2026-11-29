import { ASSISTANT_GENERATED_TOOL_GROUPS } from "./assistantGeneratedTools";

export type AssistantToolItem = {
  name: string;
  label: string;
  hint: string;
  write: boolean;
  skillContextOnly?: boolean;
};

export type AssistantToolGroup = {
  id: string;
  label: string;
  description: string;
  tools: AssistantToolItem[];
};

export const ASSISTANT_TOOL_GROUPS: AssistantToolGroup[] = [
  {
    id: "search",
    label: "Search & analysis",
    description: "Web, code, images, and reviewed SVG diagrams.",
    tools: [
      { name: "web_search", label: "Web search", hint: "Live web facts", write: false },
      { name: "search_skill_repository", label: "Linked skill repository", hint: "Read-only public files", write: false, skillContextOnly: true },
      { name: "python_exec", label: "Python", hint: "Calculations", write: false },
      { name: "generate_image", label: "Generate image", hint: "Posters & graphics", write: false },
      { name: "generate_cad_model", label: "Generate CAD model", hint: "Downloadable STL/STEP", write: true },
      { name: "create_chat_mini_tool", label: "Interactive mini-tools", hint: "Quizzes, checklists & counters", write: true },
      { name: "show_svg", label: "Show SVG", hint: "Diagrams with review", write: false },
    ],
  },
  {
    id: "applicant-read",
    label: "Applicants · read",
    description: "Look up records without changing them.",
    tools: [
      { name: "search_applicants", label: "Search applicants", hint: "Filter & list", write: false },
      { name: "get_applicant", label: "Get applicant", hint: "Full details", write: false },
      { name: "list_interviewers", label: "List interviewers", hint: "Valid labels", write: false },
      { name: "list_uploads", label: "List uploads", hint: "Roster files", write: false },
      { name: "preview_import", label: "Preview import", hint: "Dry run only", write: false },
      { name: "list_snapshots", label: "List snapshots", hint: "Saved versions", write: false },
      { name: "list_conversations", label: "List chats", hint: "Past threads", write: false },
      { name: "read_conversation", label: "Read chat", hint: "Recall context", write: false },
      { name: "list_presence", label: "List presence", hint: "Who is online", write: false },
      { name: "presence_stats", label: "Presence stats", hint: "Per-person detail", write: false },
    ],
  },
  {
    id: "applicant-write",
    label: "Applicants · write",
    description: "Change records, queue, imports, and access.",
    tools: [
      { name: "create_applicant", label: "Create applicant", hint: "Add record", write: true },
      { name: "update_applicant", label: "Update applicant", hint: "Edit any field", write: true },
      { name: "delete_applicant", label: "Delete applicant", hint: "Irreversible", write: true },
      { name: "reorder_queue", label: "Reorder queue", hint: "Full order", write: true },
      { name: "move_applicant_in_queue", label: "Move in queue", hint: "Single move", write: true },
      { name: "transfer_interviewer", label: "Transfer interviewer", hint: "Move everyone", write: true },
      { name: "assign_interviewers", label: "Assign interviewers", hint: "Bulk assign", write: true },
      { name: "commit_import", label: "Commit import", hint: "Write roster file", write: true },
      { name: "create_snapshot", label: "Create snapshot", hint: "Save version", write: true },
      { name: "restore_snapshot", label: "Restore snapshot", hint: "Undoable restore", write: true },
      { name: "kick_presence", label: "Kick presence", hint: "Revoke login", write: true },
    ],
  },
  {
    id: "artifacts",
    label: "Boards & docs",
    description: "Whiteboards, boards, documents, sheets, calendars.",
    tools: [
      { name: "list_collaboration_artifacts", label: "List artifacts", hint: "Find by kind", write: false },
      { name: "read_collaboration_artifact", label: "Read artifact", hint: "Before editing", write: false },
      { name: "create_board", label: "Create board", hint: "Kanban tasks", write: true },
      { name: "create_document", label: "Create document", hint: "Notes & prose", write: true },
      { name: "create_spreadsheet", label: "Create spreadsheet", hint: "Workbook grid", write: true },
      { name: "create_whiteboard", label: "Create whiteboard", hint: "Freeform canvas", write: true },
      { name: "create_calendar", label: "Create calendar", hint: "Team schedule", write: true },
      { name: "edit_board", label: "Edit board", hint: "Cards & columns", write: true },
      { name: "edit_board_checklist", label: "Board subtasks", hint: "Add/toggle/remove", write: true },
      { name: "add_board_card_comment", label: "Card comment", hint: "Status & handoffs", write: true },
      { name: "add_board_card_link", label: "Card link", hint: "Specs & PRs", write: true },
      { name: "edit_document", label: "Edit document", hint: "Append/replace", write: true },
      { name: "edit_spreadsheet", label: "Edit spreadsheet", hint: "Cells & rows", write: true },
      { name: "edit_whiteboard", label: "Edit whiteboard", hint: "Shapes & text", write: true },
      { name: "edit_calendar", label: "Edit calendar", hint: "Events & feeds", write: true },
    ],
  },
  {
    id: "parts",
    label: "Parts",
    description: "Supplier search and shared inventory.",
    tools: [
      { name: "search_supplier_parts", label: "Search supplier parts", hint: "Verified pages", write: false },
      { name: "list_parts_robots", label: "List robots", hint: "Existing IDs", write: false },
      { name: "list_parts_catalog", label: "List catalog", hint: "Stock & IDs", write: false },
      { name: "get_parts_inventory_details", label: "Get inventory details", hint: "Cost, notes & quote history", write: false },
      { name: "update_parts_inventory_details", label: "Update inventory details", hint: "Image, location, cost & notes", write: true },
      { name: "create_parts_robot", label: "Create robot", hint: "Add robot", write: true },
      { name: "rename_parts_robot", label: "Rename robot", hint: "By exact ID", write: true },
      { name: "create_parts_catalog_item", label: "Create catalog item", hint: "Save part", write: true },
      { name: "update_parts_stock", label: "Update stock", hint: "Set quantity", write: true },
      { name: "set_parts_robot_allocation", label: "Set allocation", hint: "Assign to robot", write: true },
    ],
  },
  {
    id: "workspaces",
    label: "Workspaces & code",
    description: "Team chat, CAD library, code projects, and custom apps.",
    tools: [
      { name: "create_scheduled_assistant_task", label: "Create recurring task", hint: "Draft + confirmation", write: true },
      { name: "activate_scheduled_assistant_task", label: "Activate recurring task", hint: "Confirmation code required", write: true },
      { name: "list_scheduled_assistant_tasks", label: "List recurring tasks", hint: "Status & run history", write: false },
      { name: "update_scheduled_assistant_task", label: "Edit recurring task", hint: "Prompt, cadence & destination", write: true },
      { name: "pause_scheduled_assistant_task", label: "Pause recurring task", hint: "Stop future runs", write: true },
      { name: "resume_scheduled_assistant_task", label: "Resume recurring task", hint: "Continue future runs", write: true },
      { name: "cancel_scheduled_assistant_task", label: "Cancel recurring task", hint: "Keep existing history", write: true },
      { name: "list_team_chat_messages", label: "Read team chat", hint: "Recent shared messages", write: false },
      { name: "list_team_chat_channels", label: "List team chat channels", hint: "Accessible channels", write: false },
      { name: "read_team_chat_channel_history", label: "Read channel history", hint: "Date-bounded, accessible channels", write: false },
      { name: "send_team_chat_message", label: "Send team chat message", hint: "Post when asked", write: true },
      { name: "create_team_chat_channel", label: "Create team chat channel", hint: "Coordinator-only", write: true },
      { name: "list_cad_library", label: "List CAD library", hint: "Bots, folders & models", write: false },
      { name: "create_cad_bot", label: "Create CAD bot", hint: "Organize CAD assets", write: true },
      { name: "create_cad_folder", label: "Create CAD folder", hint: "Organize library files", write: true },
      { name: "update_cad_model_details", label: "Update CAD model details", hint: "Rename or edit notes", write: true },
      { name: "list_code_projects", label: "List code projects", hint: "Team projects", write: false },
      { name: "create_code_project", label: "Create code project", hint: "Start a new project", write: true },
      { name: "create_custom_workspace", label: "Create custom workspace", hint: "Build a team app draft", write: true },
      { name: "list_custom_workspaces", label: "List custom workspaces", hint: "Find current team apps", write: false },
      { name: "delete_custom_workspace", label: "Delete custom workspace", hint: "Exact app + confirmation required", write: true },
      { name: "critique_custom_workspace", label: "Review custom workspace", hint: "Independent design critique", write: true },
      { name: "verify_custom_workspace_fixes", label: "Verify workspace fixes", hint: "Check critique changes", write: true },
      { name: "spawn_workspace_subagent", label: "Delegate workspace work", hint: "Work on a focused task", write: true },
      { name: "ask_user", label: "Ask coordinator", hint: "Request required details", write: true },
      { name: "list_custom_workspace_files", label: "List custom app files", hint: "Inspect draft source", write: false },
      { name: "read_custom_workspace_file", label: "Read custom app file", hint: "Inspect draft source", write: false },
      { name: "create_custom_workspace_file", label: "Create custom app file", hint: "Add draft source", write: true },
      { name: "write_custom_workspace_file", label: "Edit custom app file", hint: "Replace draft source", write: true },
      { name: "execute_workspace_tools", label: "Script tool batch", hint: "Run tools via script (beta)", write: true },
      { name: "list_code_project_files", label: "List code files", hint: "Find project sources", write: false },
      { name: "read_code_file", label: "Read code file", hint: "Inspect project source", write: false },
      { name: "create_code_file", label: "Create code file", hint: "Add project source", write: true },
      { name: "write_code_file", label: "Edit code file", hint: "Replace project source", write: true },
    ],
  },
  {
    id: "chat",
    label: "Chat",
    description: "Titles and model switching.",
    tools: [
      { name: "rename_conversation", label: "Rename chat", hint: "Short title", write: false },
      { name: "set_assistant_model", label: "Switch model", hint: "On request", write: false },
      { name: "request_custom_mcp_connection", label: "Request MCP connection", hint: "Ask before connecting", write: true },
    ],
  },
  {
    id: "team-memory",
    label: "Team memory",
    description: "Shared facts the assistant only saves or removes when asked.",
    tools: [
      { name: "list_team_memory", label: "Read team memory", hint: "Active team only", write: false },
      { name: "remember_team_memory", label: "Remember team fact", hint: "Only when asked", write: true },
      { name: "forget_team_memory", label: "Forget team memory", hint: "Only when asked", write: true },
    ],
  },
  ...ASSISTANT_GENERATED_TOOL_GROUPS,
];

export const ALL_ASSISTANT_TOOL_NAMES = ASSISTANT_TOOL_GROUPS.flatMap((group) =>
  group.tools.map((tool) => tool.name),
);

export const WRITE_TOOL_NAMES = new Set(
  ASSISTANT_TOOL_GROUPS.flatMap((group) => group.tools.filter((tool) => tool.write).map((tool) => tool.name)),
);

export const ASSISTANT_TOOLS_STORAGE_KEY = "robotics-assistant-disabled-tools";
const DYNAMIC_TOOL_NAME_PATTERNS = [
  /^onshape_[a-zA-Z0-9_-]{1,55}$/,
  /^custom_mcp_[a-zA-Z0-9_-]{0,54}$/,
  /^cw_[a-f0-9]{16}_[a-z][a-z0-9_]{0,31}$/,
];

export function isDynamicAssistantToolName(value: string): boolean {
  return DYNAMIC_TOOL_NAME_PATTERNS.some((pattern) => pattern.test(value));
}

export function normalizeDisabledTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const known = new Set(ALL_ASSISTANT_TOOL_NAMES);
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (!name || (!known.has(name) && !isDynamicAssistantToolName(name)) || seen.has(name)) continue;
    seen.add(name);
  }
  return [...seen].sort();
}

export function loadDisabledTools(): string[] {
  try {
    const raw = window.localStorage.getItem(ASSISTANT_TOOLS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeDisabledTools(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveDisabledTools(tools: string[]): void {
  try {
    window.localStorage.setItem(ASSISTANT_TOOLS_STORAGE_KEY, JSON.stringify(normalizeDisabledTools(tools)));
  } catch {
    // Storage can be unavailable in private browsing.
  }
}

export type AssistantToolExposureMode = "direct" | "execute";

export const ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY = "robotics-assistant-tool-exposure";

export function loadToolExposure(): AssistantToolExposureMode {
  try {
    const stored = window.localStorage.getItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY);
    return stored === "direct" ? "direct" : "execute";
  } catch {
    return "direct";
  }
}

export function saveToolExposure(mode: AssistantToolExposureMode): void {
  try {
    window.localStorage.setItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY, mode);
  } catch {
    // Storage can be unavailable in private browsing.
  }
}

/** Removes the on-device assistant tool preferences so they fall back to
 * their defaults. Used by the settings "Reset all settings" action. */
export function resetOnDeviceAssistantToolPreferences(): void {
  try {
    window.localStorage.removeItem(ASSISTANT_TOOLS_STORAGE_KEY);
    window.localStorage.removeItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private browsing.
  }
}
