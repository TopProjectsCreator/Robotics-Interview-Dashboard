import { readFileSync } from "node:fs";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { AssistantModelPicker } from "./AssistantModelPicker";
import {
  ALL_ASSISTANT_TOOL_NAMES,
  ASSISTANT_TOOL_GROUPS,
  ASSISTANT_TOOLS_STORAGE_KEY,
  ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY,
} from "./assistantTools";

const dashboardCss = readFileSync("src/index.css", "utf8");

function renderWithQuery(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });
}

function openAssistantSettings(tabName: "Other settings" | "Tool permissions" = "Other settings") {
  fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
  const tab = screen.queryByRole("tab", { name: tabName });
  if (tab) fireEvent.click(tab);
}

describe("AssistantModelPicker", () => {
  it("moves recurring tasks into settings when requested", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        showRecurringTasks
      />,
    );

    expect(screen.queryByTestId("assistant-scheduled-tasks-link")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assistant settings" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    const section = await screen.findByRole("region", { name: "Recurring Tasks" });
    const link = screen.getByRole("link", { name: "Manage recurring tasks" });
    expect(section).toContainElement(link);
    expect(link).toHaveAttribute("href", "/assistant/scheduled-tasks");
    expect(link).toHaveClass("assistant-recurring-tasks-link");

    fireEvent.click(link);
    expect(window.location.pathname).toBe("/assistant/scheduled-tasks");
  });

  it("does not show recurring tasks in settings when disabled", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("assistant-scheduled-tasks-link")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(await screen.findByText("Assistant settings")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-recurring-tasks")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Manage recurring tasks" })).not.toBeInTheDocument();
  });

  it("lets coordinators edit and save the team model policy", async () => {
    const onSaveModelPolicy = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="text-model"
        models={[{ id: "text-model", name: "Text model" }]}
        catalogModels={[
          { id: "text-model", name: "Text model" },
          { id: "vision-model", name: "Vision model", inputModalities: ["text", "image"] },
        ]}
        modelPolicy={{
          defaultModel: "text-model",
          locked: false,
          listMode: null,
          modelIds: [],
          availableModelIds: ["text-model", "vision-model"],
        }}
        loading={false}
        error={false}
        canManageAssistantPolicy
        onChange={vi.fn()}
        onSaveModelPolicy={onSaveModelPolicy}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    fireEvent.change(await screen.findByLabelText("Team default model"), { target: { value: "vision-model" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Lock model choice to this default" }));
    fireEvent.change(screen.getByLabelText("Model restriction mode"), { target: { value: "allow" } });
    fireEvent.change(screen.getByLabelText("Restricted model IDs"), { target: { value: "vision-model" } });
    fireEvent.click(screen.getByTestId("assistant-policy-save"));

    expect(onSaveModelPolicy).toHaveBeenCalledWith({
      defaultModel: "vision-model",
      locked: true,
      listMode: "allow",
      modelIds: ["vision-model"],
    });
  });

  it("warns coordinators about unavailable policy IDs without replacing them", async () => {
    const onSaveModelPolicy = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="current-model"
        models={[{ id: "current-model" }]}
        catalogModels={[{ id: "current-model", name: "Current model" }]}
        modelPolicy={{
          defaultModel: "provider/removed-default",
          locked: false,
          listMode: "allow",
          modelIds: ["provider/removed-restriction"],
          availableModelIds: [],
          unavailableModelIds: ["provider/removed-default", "provider/removed-restriction"],
        }}
        loading={false}
        error={false}
        canManageAssistantPolicy
        onChange={vi.fn()}
        onSaveModelPolicy={onSaveModelPolicy}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    const warning = await screen.findByTestId("assistant-policy-unavailable-models");
    expect(warning).toHaveTextContent("provider/removed-default");
    expect(warning).toHaveTextContent("provider/removed-restriction");
    expect(warning).toHaveTextContent("No model has been substituted automatically.");
    expect(screen.getByRole("option", { name: "provider/removed-default · unavailable" }))
      .toBeDisabled();
    expect(onSaveModelPolicy).not.toHaveBeenCalled();
  });

  it("shows coordinator, timestamp, and before-and-after values in read-only policy history", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="vision-model"
        models={[{ id: "vision-model" }]}
        loading={false}
        error={false}
        canManageAssistantPolicy
        modelPolicyHistory={[{
          id: "change-1",
          coordinatorId: "coordinator-1",
          coordinatorName: "Avery Coordinator",
          previousPolicy: {
            defaultModel: "text-model",
            locked: false,
            listMode: null,
            modelIds: [],
          },
          newPolicy: {
            defaultModel: "vision-model",
            locked: true,
            listMode: "allow",
            modelIds: ["vision-model"],
          },
          createdAt: "2026-10-30T12:30:00.000Z",
        }]}
        onChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    const history = await screen.findByTestId("assistant-model-policy-history");
    expect(history).toHaveTextContent("Avery Coordinator");
    expect(history).toHaveTextContent("coordinator-1");
    expect(history).toHaveTextContent("Before:");
    expect(history).toHaveTextContent("Default: text-model · Unlocked");
    expect(history).toHaveTextContent("After:");
    expect(history).toHaveTextContent("Default: vision-model · Locked · Allow only: vision-model");
    expect(history.querySelector("button")).toBeNull();
    expect(history.querySelector("time")).toHaveAttribute("dateTime", "2026-10-30T12:30:00.000Z");
  });

  it("does not expose admin policy controls to members and disables locked model selection", () => {
    renderWithQuery(
      <AssistantModelPicker
        model="text-model"
        models={[{ id: "text-model", name: "Text model" }]}
        loading={false}
        error={false}
        modelLocked
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Assistant model" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(screen.queryByTestId("assistant-model-policy")).not.toBeInTheDocument();
    expect(screen.queryByTestId("assistant-model-policy-history")).not.toBeInTheDocument();
  });

  it("shows the provider catalog name for the selected MiniMax default", () => {
    renderWithQuery(
      <AssistantModelPicker
        model="minimax/minimax-m3.1-flash:free"
        models={[{
          id: "minimax/minimax-m3.1-flash:free",
          name: "MiniMax: MiniMax M3.1 Flash (free)",
        }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Assistant model" }))
      .toHaveTextContent("MiniMax: MiniMax M3.1 Flash (free)");
  });

  it("shows provider models and reports the selected id", async () => {
    const onChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[
          { id: "openrouter/free" },
          { id: "provider/new-model", name: "New provider model" },
        ]}
        loading={false}
        error={false}
        onChange={onChange}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Assistant model" });
    expect(picker).toHaveTextContent("openrouter/free");

    fireEvent.keyDown(picker, { key: "ArrowDown" });
    expect(await screen.findByRole("listbox")).toHaveAttribute("data-align", "start");
    fireEvent.click(await screen.findByRole("option", { name: "New provider model" }));
    expect(onChange).toHaveBeenCalledWith("provider/new-model");
  });

  it("keeps the current model visible and disables selection while loading", () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[]}
        loading
        error={false}
        onChange={vi.fn()}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Assistant model" });
    expect(picker).toBeDisabled();
    expect(picker).toHaveTextContent("openrouter/free");
  });

  it("offers thinking levels only for models whose provider metadata advertises reasoning", async () => {
    const onThinkingLevelChange = vi.fn();
    const { rerender } = renderWithQuery(
      <AssistantModelPicker
        model="plain-model"
        models={[{ id: "plain-model", thinkingLevels: [] }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        onThinkingLevelChange={onThinkingLevelChange}
      />,
    );
    const thinkingPicker = screen.getByRole("combobox", { name: "Assistant thinking level" });
    expect(thinkingPicker).toBeDisabled();
    expect(thinkingPicker).toHaveAttribute("title", "This model does not expose thinking controls");

    rerender(
      <AssistantModelPicker
        model="reasoning-model"
        models={[{ id: "reasoning-model", thinkingLevels: ["low", "medium", "high"] }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        onThinkingLevelChange={onThinkingLevelChange}
      />,
    );
    const supportedPicker = screen.getByRole("combobox", { name: "Assistant thinking level" });
    expect(supportedPicker).toBeEnabled();
    fireEvent.click(supportedPicker);
    fireEvent.click(await screen.findByRole("option", { name: "Medium" }));
    expect(onThinkingLevelChange).toHaveBeenCalledWith("medium");
  });

  it("shows a gear inline with the model dropdown that opens the tools menu", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Assistant model" });
    const gear = screen.getByRole("button", { name: "Assistant settings" });
    // Gear sits in the same inline row as the dropdown.
    expect(gear.closest(".assistant-model-picker-row")).toContainElement(picker);
    expect(screen.getByTestId("assistant-tools-gear")).toBe(gear);

    fireEvent.click(gear);
    fireEvent.click(await screen.findByRole("tab", { name: "Tool permissions" }));
    expect(await screen.findByText("Assistant settings")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-tools-count")).toHaveTextContent(`${ALL_ASSISTANT_TOOL_NAMES.length} of ${ALL_ASSISTANT_TOOL_NAMES.length} enabled`);
    expect(screen.getByTestId("toggle-assistant-skills")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("checkbox", { name: "Web search tool" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Generate image tool" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Show SVG tool" })).toBeChecked();
  });

  it("opens other settings directly and keeps tool permissions in a separate accessible tab", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        canManageAssistantPolicy
        onConnectOnshape={vi.fn()}
        dynamicTools={[{
          name: "custom_mcp_test",
          label: "Connected service test",
          hint: "External service action",
          write: false,
        }]}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
      />,
    );

    openAssistantSettings();
    const settingsTab = screen.getByRole("tab", { name: "Other settings" });
    const toolsTab = screen.getByRole("tab", { name: "Tool permissions" });
    const remainingSettings = screen.getByTestId("assistant-settings-content");
    const toolPanel = screen.getByTestId("assistant-settings-panel-tools");
    expect(remainingSettings.closest(".assistant-tools-popover"))
      .toHaveAttribute("data-assistant-settings-manager", "true");
    expect(settingsTab).toHaveAttribute("aria-selected", "true");
    expect(remainingSettings).not.toHaveAttribute("hidden");
    expect(toolPanel).toHaveAttribute("hidden");
    expect(remainingSettings).toContainElement(screen.getByTestId("assistant-model-policy"));
    expect(remainingSettings).toContainElement(screen.getByTestId("assistant-onshape-setting"));
    expect(remainingSettings).toContainElement(screen.getByTestId("assistant-custom-mcp-setting"));

    fireEvent.keyDown(settingsTab, { key: "ArrowLeft" });
    expect(toolsTab).toHaveFocus();
    expect(toolsTab).toHaveAttribute("aria-selected", "true");
    const toolControls = await screen.findByTestId("assistant-tool-controls");
    const webSearch = screen.getByRole("checkbox", { name: "Web search tool" });
    const connectedService = screen.getByRole("checkbox", { name: "Connected service test tool" });
    expect(toolControls).toContainElement(webSearch);
    expect(toolControls).toContainElement(screen.getByTestId("assistant-dynamic-tools"));

    webSearch.focus();
    expect(document.activeElement).toBe(webSearch);
    fireEvent.click(connectedService);
    expect(onDisabledToolsChange).toHaveBeenCalledWith(["custom_mcp_test"]);
  });

  it("keeps each settings section independently scrollable on short and narrow screens", () => {
    expect(dashboardCss).toContain(
      ".assistant-tools-popover { z-index: 110; width: 340px; max-width: calc(100vw - 24px); max-height: min(720px, var(--radix-popover-content-available-height, calc(100dvh - 24px))); overflow: hidden;",
    );
    expect(dashboardCss).toContain(
      ".assistant-settings-views { display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; }",
    );
    expect(dashboardCss).toContain(
      ".assistant-settings-panel { min-height: 0; flex: 1 1 auto; overflow-y: auto; overscroll-behavior-y: contain;",
    );
    expect(dashboardCss).toContain(
      '.assistant-tools-popover[data-assistant-settings-manager="true"] { height: min(560px, calc(100dvh - 24px)); max-height: min(560px, calc(100dvh - 24px)); }',
    );
    expect(dashboardCss).toContain(
      ".assistant-settings-tabs { display: grid; grid-template-columns: 1fr 1fr; flex: 0 0 auto;",
    );
    expect(dashboardCss).toContain(
      ".assistant-tools-groups { padding: 8px 14px 4px; display: flex; flex-direction: column; gap: 10px; }",
    );
    expect(dashboardCss).toContain("@media (max-width: 360px)");
    expect(dashboardCss).toContain("background-color: hsl(var(--popover)); color: hsl(var(--popover-foreground));");
    expect(dashboardCss).toContain("--popover: 0 0% 100%;");
    expect(dashboardCss).toContain("--popover: 218 28% 11%;");
  });

  it("keeps provider discovery and credential entry out of the assistant settings popover", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        canManageAssistantPolicy
      />,
    );

    openAssistantSettings();
    expect(await screen.findByText("Assistant settings")).toBeInTheDocument();
    expect(screen.queryByLabelText("Search providers")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/API key/)).not.toBeInTheDocument();
    expect(screen.queryByText("Choose a model")).not.toBeInTheDocument();
  });

  it("shows only private MCP connection controls to non-coordinators", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        canManageAssistantTools={false}
        onConnectOnshape={vi.fn()}
        onDisconnectOnshape={vi.fn()}
      />,
    );

    openAssistantSettings();
    expect(await screen.findByText("Your assistant connections")).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Assistant settings sections" })).not.toBeInTheDocument();
    expect(screen.getByTestId("assistant-settings-content")).not.toHaveAttribute("hidden");
    expect(screen.getByText("Only you can use these connections. Provider credentials are not shared with your team.")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-onshape-setting")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-custom-mcp-setting")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-skill-manager")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Web search tool" })).not.toBeInTheDocument();
    expect(screen.queryByText("Enable all")).not.toBeInTheDocument();
  });

  it("collapses expanded team skills and still applies a tool selection", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    openAssistantSettings();
    const skillsToggle = await screen.findByTestId("toggle-assistant-skills");
    fireEvent.click(skillsToggle);
    expect(skillsToggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("tab", { name: "Tool permissions" }));
    const webSearchTool = screen.getByRole("checkbox", { name: "Web search tool" });
    fireEvent.click(webSearchTool);

    expect(skillsToggle).toHaveAttribute("aria-expanded", "false");
    expect(webSearchTool).not.toBeChecked();
    expect(screen.getByTestId("assistant-tools-count")).toHaveTextContent(`${ALL_ASSISTANT_TOOL_NAMES.length - 1} of ${ALL_ASSISTANT_TOOL_NAMES.length} enabled`);
  });

  it("reports disabled tools when a tool is toggled off", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
      />,
    );

    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Web search tool" }));
    expect(onDisabledToolsChange).toHaveBeenCalledWith(["web_search"]);
  });

  it("covers the complete static assistant tool catalog, including image and workspace actions", () => {
    expect(ALL_ASSISTANT_TOOL_NAMES).toHaveLength(
      ASSISTANT_TOOL_GROUPS.reduce((total, group) => total + group.tools.length, 0),
    );
    expect(new Set(ALL_ASSISTANT_TOOL_NAMES).size).toBe(ALL_ASSISTANT_TOOL_NAMES.length);
    const names = new Set(ALL_ASSISTANT_TOOL_NAMES);
    expect(names.has("create_tiny_url")).toBe(true);
    expect(names.has("create_chat_poll")).toBe(true);
    for (const name of [
      "generate_image",
      "generate_cad_model",
      "show_svg",
      "create_chat_mini_tool",
      "get_parts_inventory_details",
      "update_parts_inventory_details",
      "list_team_chat_messages",
      "list_team_chat_channels",
      "create_scheduled_assistant_task",
      "activate_scheduled_assistant_task",
      "list_scheduled_assistant_tasks",
      "update_scheduled_assistant_task",
      "pause_scheduled_assistant_task",
      "resume_scheduled_assistant_task",
      "cancel_scheduled_assistant_task",
      "read_team_chat_channel_history",
      "create_team_chat_channel",
      "ask_user",
      "create_custom_workspace",
      "list_custom_workspaces",
      "delete_custom_workspace",
      "list_code_project_files",
      "write_code_file",
      "execute_workspace_tools",
      "create_calendar",
      "edit_calendar",
    ]) {
      expect(names.has(name), `${name} should have an individual setting`).toBe(true);
    }
    expect(ASSISTANT_TOOL_GROUPS.find((group) => group.id === "search")?.tools
      .find((tool) => tool.name === "generate_image")?.label).toBe("Generate image");
  });

  it("persists an individual checkbox change in local storage", async () => {
    window.localStorage.removeItem(ASSISTANT_TOOLS_STORAGE_KEY);
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Generate image tool" }));
    expect(window.localStorage.getItem(ASSISTANT_TOOLS_STORAGE_KEY)).toBe('["generate_image"]');
  });

  it("offers direct and scripted tool exposure and persists the choice", async () => {
    window.localStorage.removeItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY);
    const onToolExposureChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        toolExposure="direct"
        onToolExposureChange={onToolExposureChange}
      />,
    );

    openAssistantSettings("Tool permissions");
    const direct = await screen.findByTestId("assistant-tool-exposure-direct");
    const scripted = screen.getByTestId("assistant-tool-exposure-execute");
    expect(direct).toHaveAttribute("aria-checked", "true");
    expect(scripted).toHaveAttribute("aria-checked", "false");

    fireEvent.click(scripted);
    expect(onToolExposureChange).toHaveBeenCalledWith("execute");
  });

  it("stores the scripted exposure mode in local storage when uncontrolled", async () => {
    window.localStorage.removeItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY);
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
      />,
    );

    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByTestId("assistant-tool-exposure-execute"));
    expect(window.localStorage.getItem(ASSISTANT_TOOL_EXPOSURE_STORAGE_KEY)).toBe("execute");
  });

  it("shows connected MCP tools as individual controls and retains disabled selections", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
        dynamicTools={[
          { name: "onshape_getDocument", label: "Onshape: Get Document", hint: "Read document", write: true },
          { name: "custom_mcp_write_file", label: "Custom MCP: Write File", hint: "Write file", write: true },
        ]}
      />,
    );

    openAssistantSettings("Tool permissions");
    expect(await screen.findByTestId("assistant-dynamic-tools")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-tools-count")).toHaveTextContent(`${ALL_ASSISTANT_TOOL_NAMES.length + 2} of ${ALL_ASSISTANT_TOOL_NAMES.length + 2} enabled`);
    fireEvent.click(screen.getByRole("checkbox", { name: "Onshape: Get Document tool" }));
    expect(onDisabledToolsChange).toHaveBeenCalledWith(["onshape_getDocument"]);
    fireEvent.click(screen.getByRole("button", { name: "Read-only" }));
    expect(onDisabledToolsChange.mock.lastCall?.[0]).toContain("onshape_getDocument");
    expect(onDisabledToolsChange.mock.lastCall?.[0]).toContain("custom_mcp_write_file");
  });

  it("lets users disable published custom workspace actions in assistant settings", async () => {
    window.localStorage.removeItem(ASSISTANT_TOOLS_STORAGE_KEY);
    const onDisabledToolsChange = vi.fn();
    const readTool = "cw_0123456789abcdef_lookup_item";
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
        dynamicTools={[
          { name: readTool, label: "Team planner: lookup_item", hint: "Read-only · Team planner", write: false },
          { name: "cw_0123456789abcdef_save_item", label: "Team planner: save_item", hint: "Changes data · Team planner", write: true },
        ]}
      />,
    );

    openAssistantSettings("Tool permissions");
    expect(await screen.findByTestId("assistant-dynamic-tools")).toBeInTheDocument();
    expect(screen.getByText("Read-only · Team planner")).toBeInTheDocument();
    expect(screen.getByText("Changes data · Team planner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Team planner: lookup_item tool" }));
    expect(onDisabledToolsChange).toHaveBeenCalledWith([readTool]);
  });

  it("persists a disabled dynamic MCP tool so subsequent assistant requests can carry it", async () => {
    window.localStorage.removeItem(ASSISTANT_TOOLS_STORAGE_KEY);
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        dynamicTools={[
          { name: "custom_mcp_write_file", label: "Custom MCP: Write File", hint: "Write file", write: true },
        ]}
      />,
    );

    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Custom MCP: Write File tool" }));
    expect(window.localStorage.getItem(ASSISTANT_TOOLS_STORAGE_KEY)).toBe('["custom_mcp_write_file"]');
    window.localStorage.removeItem(ASSISTANT_TOOLS_STORAGE_KEY);
  });

  it("lets coordinators disable linked repository reading", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
      />,
    );
    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Linked skill repository tool" }));
    expect(onDisabledToolsChange).toHaveBeenCalledWith(["search_skill_repository"]);
  });

  it("lets coordinators disable assistant MCP connection requests", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={[]}
        onDisabledToolsChange={onDisabledToolsChange}
      />,
    );
    openAssistantSettings("Tool permissions");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Request MCP connection tool" }));
    expect(onDisabledToolsChange).toHaveBeenCalledWith(["request_custom_mcp_connection"]);
  });

  it("accepts a custom MCP endpoint and starts its connection flow", async () => {
    const onConnectCustomMcp = vi.fn();
    const onCustomMcpEndpointChange = vi.fn();
    const { rerender } = renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        customMcpEndpoint=""
        onCustomMcpEndpointChange={onCustomMcpEndpointChange}
        onConnectCustomMcp={onConnectCustomMcp}
      />,
    );
    openAssistantSettings();
    const endpoint = await screen.findByRole("textbox", { name: "MCP endpoint URL" });
    fireEvent.change(endpoint, { target: { value: "https://tools.example/mcp" } });
    expect(onCustomMcpEndpointChange).toHaveBeenCalledWith("https://tools.example/mcp");
    rerender(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        customMcpEndpoint="https://tools.example/mcp"
        onCustomMcpEndpointChange={onCustomMcpEndpointChange}
        onConnectCustomMcp={onConnectCustomMcp}
      />,
    );
    fireEvent.click(screen.getByTestId("assistant-custom-mcp-toggle"));
    expect(onConnectCustomMcp).toHaveBeenCalledOnce();
  });

  it("shows each connected custom MCP server and disconnects only the selected one", async () => {
    const onDisconnectCustomMcp = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        customMcpConnections={[
          { id: "server-one", endpointUrl: "https://one.example/mcp" },
          { id: "server-two", endpointUrl: "https://two.example/mcp" },
        ]}
        onDisconnectCustomMcp={onDisconnectCustomMcp}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(await screen.findByText("2 connected")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-custom-mcp-connection-server-one")).toHaveTextContent("https://one.example/mcp");
    expect(screen.getByTestId("assistant-custom-mcp-connection-server-two")).toHaveTextContent("https://two.example/mcp");
    fireEvent.click(screen.getByTestId("assistant-custom-mcp-disconnect-server-two"));
    expect(onDisconnectCustomMcp).toHaveBeenCalledWith("server-two");
  });

  it("shows MCP API-key fields only after the server requires an API key", async () => {
    const props = {
      model: "openrouter/free",
      models: [{ id: "openrouter/free" }],
      loading: false,
      error: false,
      onChange: vi.fn(),
      customMcpEndpoint: "https://tools.example/mcp",
      onConnectCustomMcp: vi.fn(),
    };
    const { rerender } = renderWithQuery(<AssistantModelPicker {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(screen.queryByLabelText("MCP API key")).not.toBeInTheDocument();
    rerender(<AssistantModelPicker {...props} customMcpApiKeyRequired />);
    expect(screen.getByLabelText("MCP API key")).toBeInTheDocument();
    expect(screen.getByLabelText("MCP API key header name")).toHaveValue("X-API-Key");
  });

  it("reflects controlled disabled tools with a count and read-only shortcut", async () => {
    const onDisabledToolsChange = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        disabledTools={["web_search"]}
        onDisabledToolsChange={onDisabledToolsChange}
      />,
    );

    const gear = screen.getByTestId("assistant-tools-gear");
    expect(gear).toHaveAttribute("title", expect.stringContaining(`${ALL_ASSISTANT_TOOL_NAMES.length - 1} of ${ALL_ASSISTANT_TOOL_NAMES.length} tools enabled`));

    fireEvent.click(gear);
    fireEvent.click(await screen.findByRole("tab", { name: "Tool permissions" }));
    expect(await screen.findByTestId("assistant-tools-count")).toHaveTextContent(`${ALL_ASSISTANT_TOOL_NAMES.length - 1} of ${ALL_ASSISTANT_TOOL_NAMES.length} enabled`);
    expect(screen.getByRole("checkbox", { name: "Web search tool" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("tab", { name: "Other settings" }));
    const skillsToggle = screen.getByTestId("toggle-assistant-skills");
    fireEvent.click(skillsToggle);
    expect(skillsToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Tool permissions" }));
    fireEvent.click(screen.getByRole("button", { name: "Enable all" }));
    expect(skillsToggle).toHaveAttribute("aria-expanded", "false");
    expect(onDisabledToolsChange).toHaveBeenCalledWith([]);
  });

  it("shows Onshape connection controls inside assistant settings", async () => {
    const onConnectOnshape = vi.fn();
    const onDisconnectOnshape = vi.fn();
    const { rerender } = renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        onshapeConnected={false}
        onConnectOnshape={onConnectOnshape}
        onDisconnectOnshape={onDisconnectOnshape}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(await screen.findByTestId("assistant-onshape-setting")).toHaveTextContent("Not connected");
    fireEvent.click(screen.getByRole("button", { name: "Connect Onshape" }));
    expect(onConnectOnshape).toHaveBeenCalledOnce();

    rerender(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        onshapeConnected
        onDisconnectOnshape={onDisconnectOnshape}
      />,
    );
    expect(screen.getByTestId("assistant-onshape-setting")).toHaveTextContent("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Onshape" }));
    expect(onDisconnectOnshape).toHaveBeenCalledOnce();
  });

  it("lets team admins save MCP and linked-repository blocks with impact feedback", async () => {
    const onSaveIntegrationPolicy = vi.fn();
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        canManageIntegrationPolicy
        integrationPolicy={{
          blockedMcpServers: ["onshape"],
          blockedGithubRepositories: ["https://github.com/team/guide"],
          affectedMcpServers: [{ identifier: "onshape", connectedAccounts: 2 }],
          affectedSkills: [{ repositoryUrl: "https://github.com/team/guide", skillNames: ["Interview review"] }],
          updatedAt: null,
        }}
        onSaveIntegrationPolicy={onSaveIntegrationPolicy}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(await screen.findByTestId("assistant-integration-policy")).toHaveTextContent("2 connected accounts affected");
    expect(screen.getByTestId("assistant-integration-policy")).toHaveTextContent("disables Interview review");
    fireEvent.change(screen.getByLabelText("MCP server to block"), { target: { value: "https://tools.example/mcp" } });
    fireEvent.click(screen.getByTestId("assistant-block-mcp-add"));
    fireEvent.click(screen.getByRole("button", { name: "Remove repository block https://github.com/team/guide" }));
    fireEvent.click(screen.getByTestId("assistant-integration-policy-save"));

    expect(onSaveIntegrationPolicy).toHaveBeenCalledWith({
      blockedMcpServers: ["onshape", "https://tools.example/mcp"],
      blockedGithubRepositories: [],
    });
  });

  it("does not expose integration policy editing to non-admin assistant tool managers", async () => {
    renderWithQuery(
      <AssistantModelPicker
        model="openrouter/free"
        models={[{ id: "openrouter/free" }]}
        loading={false}
        error={false}
        onChange={vi.fn()}
        canManageAssistantPolicy
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Assistant settings" }));
    expect(await screen.findByTestId("assistant-model-policy")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-integration-policy")).not.toBeInTheDocument();
  });
});
