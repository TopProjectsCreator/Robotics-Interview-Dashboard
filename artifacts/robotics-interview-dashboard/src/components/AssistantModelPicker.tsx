import { useEffect, useMemo, useState } from "react";
import { AlarmClock, Bot, Settings, Sparkles } from "lucide-react";
import { Link } from "wouter";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { AssistantSkillManager } from "./AssistantSkillManager";
import { AssistantMemoryManager } from "./AssistantMemoryManager";
import {
  ALL_ASSISTANT_TOOL_NAMES,
  ASSISTANT_TOOL_GROUPS,
  WRITE_TOOL_NAMES,
  type AssistantToolExposureMode,
  type AssistantToolItem,
  loadDisabledTools,
  loadToolExposure,
  normalizeDisabledTools,
  saveDisabledTools,
  saveToolExposure,
} from "./assistantTools";

export type AssistantModelOption = {
  id: string;
  name?: string;
  thinkingLevels?: ("low" | "medium" | "high")[];
  inputModalities?: string[];
};

export type AssistantModelPolicyView = {
  defaultModel: string;
  locked: boolean;
  listMode: "allow" | "block" | null;
  modelIds: string[];
  availableModelIds: string[];
  unavailableModelIds?: string[];
  policyError?: string;
};

export type AssistantModelPolicyHistoryEntryView = {
  id: string;
  coordinatorId: string;
  coordinatorName: string;
  previousPolicy: Omit<AssistantModelPolicyView, "availableModelIds" | "policyError">;
  newPolicy: Omit<AssistantModelPolicyView, "availableModelIds" | "policyError">;
  createdAt: string;
};

export type AssistantThinkingLevel = "auto" | "low" | "medium" | "high";
export type CustomMcpConnectionItem = { id: string; endpointUrl: string };
export type AssistantIntegrationPolicyView = {
  blockedMcpServers: string[];
  blockedGithubRepositories: string[];
  affectedMcpServers: { identifier: string; connectedAccounts: number }[];
  affectedSkills: { repositoryUrl: string; skillNames: string[] }[];
  updatedAt: string | null;
};

type AssistantModelPickerProps = {
  model: string;
  models: AssistantModelOption[];
  teamId?: string;
  loading: boolean;
  error: boolean;
  onChange: (model: string) => void;
  modelLocked?: boolean;
  canManageAssistantPolicy?: boolean;
  canManageIntegrationPolicy?: boolean;
  catalogModels?: AssistantModelOption[];
  modelPolicy?: AssistantModelPolicyView;
  modelPolicyLoading?: boolean;
  modelPolicyError?: string;
  modelPolicySaving?: boolean;
  modelPolicyHistory?: AssistantModelPolicyHistoryEntryView[];
  modelPolicyHistoryLoading?: boolean;
  modelPolicyHistoryError?: string;
  onSaveModelPolicy?: (policy: Omit<AssistantModelPolicyView, "availableModelIds">) => void;
  integrationPolicy?: AssistantIntegrationPolicyView;
  integrationPolicyLoading?: boolean;
  integrationPolicyError?: string;
  integrationPolicySaving?: boolean;
  onSaveIntegrationPolicy?: (policy: Pick<AssistantIntegrationPolicyView, "blockedMcpServers" | "blockedGithubRepositories">) => void;
  onSettingsOpenChange?: (open: boolean) => void;
  showRecurringTasks?: boolean;
  canManageAssistantTools?: boolean;
  thinkingLevel?: AssistantThinkingLevel;
  onThinkingLevelChange?: (level: AssistantThinkingLevel) => void;
  disabledTools?: string[];
  onDisabledToolsChange?: (tools: string[]) => void;
  toolExposure?: AssistantToolExposureMode;
  onToolExposureChange?: (mode: AssistantToolExposureMode) => void;
  dynamicTools?: AssistantToolItem[];
  dynamicToolsError?: string;
  onshapeConnected?: boolean;
  onshapeBusy?: boolean;
  onshapeError?: string;
  onConnectOnshape?: () => void;
  onDisconnectOnshape?: () => void;
  customMcpEndpoint?: string;
  customMcpConnections?: CustomMcpConnectionItem[];
  customMcpConnectionsLoading?: boolean;
  customMcpApiKeyRequired?: boolean;
  customMcpApiKey?: string;
  customMcpApiKeyHeader?: string;
  customMcpApiKeyPrefix?: string;
  customMcpBusy?: boolean;
  customMcpError?: string;
  onCustomMcpEndpointChange?: (value: string) => void;
  onCustomMcpApiKeyChange?: (value: string) => void;
  onCustomMcpApiKeyHeaderChange?: (value: string) => void;
  onCustomMcpApiKeyPrefixChange?: (value: string) => void;
  onConnectCustomMcp?: () => void;
  onDisconnectCustomMcp?: (connectionId: string) => void;
};

type AssistantToolGroupsProps = {
  disabledSet: Set<string>;
  dynamicToolNames: string[];
  dynamicTools: AssistantToolItem[];
  dynamicToolsError: string;
  onToolToggle: (name: string, checked: boolean) => void;
  onGroupToggle: (names: string[], checked: boolean) => void;
  onInteraction: () => void;
};

function AssistantToolGroups({
  disabledSet,
  dynamicToolNames,
  dynamicTools,
  dynamicToolsError,
  onToolToggle,
  onGroupToggle,
  onInteraction,
}: AssistantToolGroupsProps) {
  return (
    <section
      className="assistant-tool-controls"
      aria-label="Assistant tool controls"
      data-testid="assistant-tool-controls"
    >
      <div className="assistant-tools-groups" onClickCapture={onInteraction}>
        {ASSISTANT_TOOL_GROUPS.map((group) => {
          const names = group.tools.map((tool) => tool.name);
          const enabledInGroup = names.filter((name) => !disabledSet.has(name)).length;
          const allChecked = enabledInGroup === names.length;
          const someChecked = enabledInGroup > 0 && enabledInGroup < names.length;
          return (
            <fieldset key={group.id} className="assistant-tools-group">
              <div className="assistant-tools-group-head">
                <Checkbox
                  id={`assistant-tools-group-${group.id}`}
                  checked={someChecked ? "indeterminate" : allChecked}
                  onCheckedChange={(checked) => onGroupToggle(names, checked === true)}
                  aria-label={`${group.label} tools`}
                />
                <label htmlFor={`assistant-tools-group-${group.id}`} className="assistant-tools-group-label">
                  {group.label}
                  <span className="assistant-tools-group-count">
                    {enabledInGroup}/{names.length}
                  </span>
                </label>
              </div>
              <p className="assistant-tools-group-desc">{group.description}</p>
              <div className="assistant-tools-list">
                {group.tools.map((tool) => {
                  const enabled = !disabledSet.has(tool.name);
                  return (
                    <label key={tool.name} className="assistant-tools-item" title={tool.hint}>
                      <Checkbox
                        checked={enabled}
                        onCheckedChange={(checked) => onToolToggle(tool.name, checked === true)}
                        aria-label={`${tool.label} tool`}
                      />
                      <span className="assistant-tools-item-text">
                        <span className="assistant-tools-item-label">{tool.label}</span>
                        <span className="assistant-tools-item-hint">{tool.hint}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
        {dynamicToolNames.length > 0 && (
          <fieldset className="assistant-tools-group" data-testid="assistant-dynamic-tools">
            <div className="assistant-tools-group-head">
              <Checkbox
                id="assistant-tools-group-dynamic"
                checked={
                  dynamicToolNames.every((name) => disabledSet.has(name))
                    ? false
                    : dynamicToolNames.every((name) => !disabledSet.has(name))
                      ? true
                      : "indeterminate"
                }
                onCheckedChange={(checked) => onGroupToggle(dynamicToolNames, checked === true)}
                aria-label="Connected service tools"
              />
              <label htmlFor="assistant-tools-group-dynamic" className="assistant-tools-group-label">
                Custom app and connected service tools
                <span className="assistant-tools-group-count">
                  {dynamicToolNames.filter((name) => !disabledSet.has(name)).length}/{dynamicToolNames.length}
                </span>
              </label>
            </div>
            <p className="assistant-tools-group-desc">Tools from published custom apps and your connected Onshape or custom MCP services.</p>
            <div className="assistant-tools-list">
              {dynamicTools.filter((tool) => dynamicToolNames.includes(tool.name)).map((tool) => (
                <label key={tool.name} className="assistant-tools-item" title={tool.hint}>
                  <Checkbox
                    checked={!disabledSet.has(tool.name)}
                    onCheckedChange={(checked) => onToolToggle(tool.name, checked === true)}
                    aria-label={`${tool.label} tool`}
                  />
                  <span className="assistant-tools-item-text">
                    <span className="assistant-tools-item-label">{tool.label}</span>
                    <span className="assistant-tools-item-hint">{tool.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {dynamicToolsError && (
          <p role="status" className="assistant-tools-foot" data-testid="assistant-dynamic-tools-error">
            {dynamicToolsError}
          </p>
        )}
        <p className="assistant-tools-foot">
          Disabled tools are hidden from the model and blocked if called.
        </p>
      </div>
    </section>
  );
}

export function AssistantModelPicker({
  model,
  models,
  teamId,
  loading,
  error,
  onChange,
  modelLocked = false,
  canManageAssistantPolicy = false,
  canManageIntegrationPolicy = false,
  catalogModels = [],
  modelPolicy,
  modelPolicyLoading = false,
  modelPolicyError = "",
  modelPolicySaving = false,
  modelPolicyHistory = [],
  modelPolicyHistoryLoading = false,
  modelPolicyHistoryError = "",
  onSaveModelPolicy,
  integrationPolicy,
  integrationPolicyLoading = false,
  integrationPolicyError = "",
  integrationPolicySaving = false,
  onSaveIntegrationPolicy,
  onSettingsOpenChange,
  showRecurringTasks = false,
  canManageAssistantTools = true,
  thinkingLevel = "auto",
  onThinkingLevelChange,
  disabledTools: controlledDisabled,
  onDisabledToolsChange,
  toolExposure: controlledExposure,
  onToolExposureChange,
  dynamicTools = [],
  dynamicToolsError = "",
  onshapeConnected = false,
  onshapeBusy = false,
  onshapeError = "",
  onConnectOnshape,
  onDisconnectOnshape,
  customMcpEndpoint = "",
  customMcpConnections = [],
  customMcpConnectionsLoading = false,
  customMcpApiKeyRequired = false,
  customMcpApiKey = "",
  customMcpApiKeyHeader = "X-API-Key",
  customMcpApiKeyPrefix = "",
  customMcpBusy = false,
  customMcpError = "",
  onCustomMcpEndpointChange,
  onCustomMcpApiKeyChange,
  onCustomMcpApiKeyHeaderChange,
  onCustomMcpApiKeyPrefixChange,
  onConnectCustomMcp,
  onDisconnectCustomMcp,
}: AssistantModelPickerProps) {
  const options = models.length ? models : model ? [{ id: model }] : [];
  const [policyDefault, setPolicyDefault] = useState("");
  const [policyLocked, setPolicyLocked] = useState(false);
  const [policyMode, setPolicyMode] = useState<"none" | "allow" | "block">("none");
  const [policyIdsText, setPolicyIdsText] = useState("");
  const [blockedMcpServers, setBlockedMcpServers] = useState<string[]>([]);
  const [blockedGithubRepositories, setBlockedGithubRepositories] = useState<string[]>([]);
  const [mcpBlockDraft, setMcpBlockDraft] = useState("");
  const [githubBlockDraft, setGithubBlockDraft] = useState("");
  useEffect(() => {
    if (!modelPolicy) return;
    setPolicyDefault(modelPolicy.defaultModel);
    setPolicyLocked(modelPolicy.locked);
    setPolicyMode(modelPolicy.listMode ?? "none");
    setPolicyIdsText(Array.isArray(modelPolicy.modelIds) ? modelPolicy.modelIds.join("\n") : "");
  }, [modelPolicy]);
  useEffect(() => {
    setBlockedMcpServers(integrationPolicy?.blockedMcpServers ?? []);
    setBlockedGithubRepositories(integrationPolicy?.blockedGithubRepositories ?? []);
  }, [integrationPolicy]);
  const policyIds = useMemo(
    () => [...new Set(policyIdsText.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean))],
    [policyIdsText],
  );
  const draftEffectiveModels = useMemo(() => catalogModels.filter((option) =>
    policyMode === "allow"
      ? policyIds.includes(option.id)
      : policyMode === "block"
        ? !policyIds.includes(option.id)
        : true,
  ), [catalogModels, policyIds, policyMode]);
  const unavailablePolicyModels = useMemo(() => {
    if (modelPolicy?.unavailableModelIds) return modelPolicy.unavailableModelIds;
    if (!modelPolicy) return [];
    const availableIds = new Set(catalogModels.map((option) => option.id));
    return [...new Set([modelPolicy.defaultModel, ...modelPolicy.modelIds])]
      .filter((modelId) => !availableIds.has(modelId));
  }, [catalogModels, modelPolicy]);
  const describePolicy = (policy: AssistantModelPolicyHistoryEntryView["previousPolicy"]) => {
    const restriction = policy.listMode === null
      ? "No model list restrictions"
      : `${policy.listMode === "allow" ? "Allow only" : "Block"}: ${policy.modelIds.join(", ")}`;
    return `Default: ${policy.defaultModel} · ${policy.locked ? "Locked" : "Unlocked"} · ${restriction}`;
  };
  const [internalDisabled, setInternalDisabled] = useState<string[]>(() => loadDisabledTools());
  const [internalExposure, setInternalExposure] = useState<AssistantToolExposureMode>(() => loadToolExposure());
  const toolExposure = controlledExposure ?? internalExposure;
  const [toolsOpen, setToolsOpen] = useState(false);
  const [activeSettingsTab, setActiveSettingsTab] = useState<"tools" | "settings">("settings");
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const disabledTools = useMemo(
    () => normalizeDisabledTools(controlledDisabled ?? internalDisabled),
    [controlledDisabled, internalDisabled],
  );
  const disabledSet = useMemo(() => new Set(disabledTools), [disabledTools]);
  const dynamicToolNames = useMemo(
    () => dynamicTools.map((tool) => tool.name).filter((name) => !ALL_ASSISTANT_TOOL_NAMES.includes(name)),
    [dynamicTools],
  );
  const availableToolNames = useMemo(
    () => [...ALL_ASSISTANT_TOOL_NAMES, ...dynamicToolNames],
    [dynamicToolNames],
  );
  const disabledCount = availableToolNames.filter((name) => disabledSet.has(name)).length;
  const enabledCount = availableToolNames.length - disabledCount;
  const readOnlyDisabledTools = [...new Set([
    ...WRITE_TOOL_NAMES,
    ...dynamicTools.filter((tool) => tool.write && dynamicToolNames.includes(tool.name)).map((tool) => tool.name),
  ])];

  const updateDisabled = (next: string[]) => {
    const normalized = normalizeDisabledTools(next);
    if (onDisabledToolsChange) onDisabledToolsChange(normalized);
    else {
      setInternalDisabled(normalized);
      saveDisabledTools(normalized);
    }
  };

  const updateExposure = (mode: AssistantToolExposureMode) => {
    if (onToolExposureChange) onToolExposureChange(mode);
    else {
      setInternalExposure(mode);
      saveToolExposure(mode);
    }
  };

  const toggleTool = (name: string, checked: boolean) => {
    const next = new Set(disabledTools);
    if (checked) next.delete(name);
    else next.add(name);
    updateDisabled([...next]);
  };

  const toggleGroup = (names: string[], checked: boolean) => {
    const next = new Set(disabledTools);
    for (const name of names) {
      if (checked) next.delete(name);
      else next.add(name);
    }
    updateDisabled([...next]);
  };

  const collapseSkillsForToolInteraction = () => {
    if (skillsExpanded) setSkillsExpanded(false);
  };

  return (
    <div className="assistant-model-picker-wrap">
      <div className="assistant-model-picker-row">
        <Select
          value={options.some((option) => option.id === model) ? model : ""}
          disabled={loading || models.length === 0 || modelLocked}
          onValueChange={onChange}
        >
          <SelectTrigger
            aria-label="Assistant model"
            data-testid="assistant-model-picker"
            title={model}
            className="assistant-model-trigger"
          >
            <span className="assistant-model-trigger-label" aria-hidden="true">
              <Bot size={15} />
              <span>Model</span>
            </span>
            <SelectValue
              className="assistant-model-current"
              placeholder={loading ? "Loading…" : error ? "Unavailable" : modelLocked ? "Locked by admin" : "Choose a model"}
            />
          </SelectTrigger>
          <SelectContent
            position="popper"
            align="start"
            className="assistant-model-menu"
          >
            {options.map((option) => (
              <SelectItem
                key={option.id}
                value={option.id}
                className="assistant-model-option"
              >
                {option.name || option.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={thinkingLevel}
          disabled={!options.find((option) => option.id === model)?.thinkingLevels?.length}
          onValueChange={(value) => onThinkingLevelChange?.(value as AssistantThinkingLevel)}
        >
          <SelectTrigger
            aria-label="Assistant thinking level"
            data-testid="assistant-thinking-picker"
            title={options.find((option) => option.id === model)?.thinkingLevels?.length
              ? "Thinking level"
              : "This model does not expose thinking controls"}
            className="assistant-thinking-trigger"
          >
            <span className="assistant-model-trigger-label" aria-hidden="true">
              <Sparkles size={14} />
              <span>Think</span>
            </span>
            <SelectValue className="assistant-thinking-current" />
          </SelectTrigger>
          <SelectContent position="popper" align="end" className="assistant-thinking-menu">
            <SelectItem value="auto">Auto</SelectItem>
            {(options.find((option) => option.id === model)?.thinkingLevels ?? []).map((level) => (
              <SelectItem key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Popover open={toolsOpen} onOpenChange={(open) => {
          setToolsOpen(open);
          onSettingsOpenChange?.(open);
        }}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Assistant settings"
              title={!canManageAssistantTools
                ? "Manage your MCP connections"
                : disabledCount ? `${enabledCount} of ${availableToolNames.length} tools enabled` : "Assistant settings"}
              data-testid="assistant-tools-gear"
              className="assistant-tools-gear"
            >
              <Settings size={15} />
              {canManageAssistantTools && disabledCount > 0 && (
                <span className="assistant-tools-gear-dot" aria-hidden="true" />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            className="assistant-tools-popover"
            data-assistant-settings-manager={canManageAssistantTools ? "true" : undefined}
          >
            <div className="assistant-tools-head">
              <div>
                <p className="assistant-tools-title">{canManageAssistantTools ? "Assistant settings" : "Your assistant connections"}</p>
                <p className="assistant-tools-subtitle" data-testid="assistant-tools-count">
                  {canManageAssistantTools
                    ? `${enabledCount} of ${availableToolNames.length} enabled`
                    : "Private to your account"}
                </p>
              </div>
            </div>
            {canManageAssistantTools && (
              <div className="assistant-settings-tabs" role="tablist" aria-label="Assistant settings sections" data-testid="assistant-settings-tabs">
                <button
                  type="button"
                  id="assistant-settings-tab-settings"
                  role="tab"
                  aria-selected={activeSettingsTab === "settings"}
                  aria-controls="assistant-settings-panel-settings"
                  tabIndex={activeSettingsTab === "settings" ? 0 : -1}
                  className="assistant-settings-tab"
                  onClick={() => setActiveSettingsTab("settings")}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const nextTab = event.key === "Home"
                      ? "tools"
                      : event.key === "End"
                        ? "settings"
                        : activeSettingsTab === "tools" ? "settings" : "tools";
                    setActiveSettingsTab(nextTab);
                    document.getElementById(`assistant-settings-tab-${nextTab}`)?.focus();
                  }}
                  data-testid="assistant-settings-tab-settings"
                >
                  Other settings
                </button>
                <button
                  type="button"
                  id="assistant-settings-tab-tools"
                  role="tab"
                  aria-selected={activeSettingsTab === "tools"}
                  aria-controls="assistant-settings-panel-tools"
                  tabIndex={activeSettingsTab === "tools" ? 0 : -1}
                  className="assistant-settings-tab"
                  onClick={() => setActiveSettingsTab("tools")}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const nextTab = event.key === "Home"
                      ? "tools"
                      : event.key === "End"
                        ? "settings"
                        : activeSettingsTab === "tools" ? "settings" : "tools";
                    setActiveSettingsTab(nextTab);
                    document.getElementById(`assistant-settings-tab-${nextTab}`)?.focus();
                  }}
                  data-testid="assistant-settings-tab-tools"
                >
                  Tool permissions
                </button>
              </div>
            )}
            <div className="assistant-settings-views">
            {canManageAssistantTools && (
              <section
                id="assistant-settings-panel-tools"
                role="tabpanel"
                aria-labelledby="assistant-settings-tab-tools"
                hidden={activeSettingsTab !== "tools"}
                className="assistant-settings-panel assistant-tools-panel"
                data-testid="assistant-settings-panel-tools"
              >
                <div className="assistant-tools-panel-head">
                  <div>
                    <h3 className="assistant-settings-panel-title">Tool permissions</h3>
                    <p className="assistant-tools-subtitle">Choose which tools the assistant can use.</p>
                  </div>
                  <div className="assistant-tools-head-actions" onClickCapture={collapseSkillsForToolInteraction}>
                    <button
                      type="button"
                      className="assistant-tools-link"
                      onClick={() => updateDisabled([])}
                      disabled={disabledTools.length === 0}
                    >
                      Enable all
                    </button>
                    <button
                      type="button"
                      className="assistant-tools-link"
                      onClick={() => updateDisabled(readOnlyDisabledTools)}
                      disabled={readOnlyDisabledTools.every((name) => disabledSet.has(name))}
                    >
                      Read-only
                    </button>
                  </div>
                </div>
                <AssistantToolGroups
                  disabledSet={disabledSet}
                  dynamicToolNames={dynamicToolNames}
                  dynamicTools={dynamicTools}
                  dynamicToolsError={dynamicToolsError}
                  onToolToggle={toggleTool}
                  onGroupToggle={toggleGroup}
                  onInteraction={collapseSkillsForToolInteraction}
                />
                <section className="assistant-tool-exposure" aria-label="Tool exposure" data-testid="assistant-tool-exposure">
                  <div className="assistant-onshape-setting-copy">
                    <p className="assistant-onshape-setting-title">Tool exposure <span className="assistant-tool-exposure-beta">beta</span></p>
                    <p className="assistant-onshape-setting-status">
                      {toolExposure === "execute"
                        ? "Scripted: the assistant only sees execute_workspace_tools and calls every workspace tool through scripts."
                        : "Direct: every workspace tool except execute_workspace_tools is exposed to the assistant."}
                    </p>
                  </div>
                  <div className="assistant-tool-exposure-toggle" role="radiogroup" aria-label="Tool exposure mode">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={toolExposure === "direct"}
                      className={toolExposure === "direct" ? "assistant-tool-exposure-option active" : "assistant-tool-exposure-option"}
                      onClick={() => updateExposure("direct")}
                      data-testid="assistant-tool-exposure-direct"
                    >
                      Direct
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={toolExposure === "execute"}
                      className={toolExposure === "execute" ? "assistant-tool-exposure-option active" : "assistant-tool-exposure-option"}
                      onClick={() => updateExposure("execute")}
                      data-testid="assistant-tool-exposure-execute"
                    >
                      Scripted (beta)
                    </button>
                  </div>
                </section>
              </section>
            )}
            <div
              id={canManageAssistantTools ? "assistant-settings-panel-settings" : undefined}
              role={canManageAssistantTools ? "tabpanel" : undefined}
              aria-labelledby={canManageAssistantTools ? "assistant-settings-tab-settings" : undefined}
              hidden={canManageAssistantTools && activeSettingsTab !== "settings"}
              className="assistant-settings-panel assistant-settings-content"
              data-testid="assistant-settings-content"
            >
            <h3 className="assistant-settings-panel-title">
              {canManageAssistantTools ? "Other assistant settings" : "Your connections and skills"}
            </h3>
            {!canManageAssistantTools && (
              <p className="assistant-tools-subtitle">Only you can use these connections. Provider credentials are not shared with your team.</p>
            )}
            {showRecurringTasks && (
              <section
                className="assistant-recurring-tasks"
                aria-labelledby="assistant-recurring-tasks-title"
                data-testid="assistant-recurring-tasks"
              >
                <h3 id="assistant-recurring-tasks-title" className="assistant-recurring-tasks-title">
                  Recurring Tasks
                </h3>
                <Link
                  href="/assistant/scheduled-tasks"
                  aria-label="Manage recurring tasks"
                  data-testid="assistant-scheduled-tasks-link"
                  className="assistant-recurring-tasks-link"
                >
                  <AlarmClock size={16} aria-hidden="true" />
                  <span>Manage recurring tasks</span>
                </Link>
              </section>
            )}
            {canManageAssistantPolicy && <section className="assistant-model-policy" aria-label="Team model policy" data-testid="assistant-model-policy">
              <div className="assistant-model-policy-heading">
                <div>
                  <p className="assistant-onshape-setting-title">Team model policy</p>
                  <p className="assistant-onshape-setting-status">Applies to assistant and workspace agents.</p>
                </div>
                {modelLocked && <span className="assistant-model-policy-lock">Locked</span>}
              </div>
              {modelPolicyLoading ? <p className="assistant-model-policy-note">Loading team policy…</p> : <>
                <label className="assistant-model-policy-field">
                  Default model
                  <select
                    aria-label="Team default model"
                    value={policyDefault}
                    onChange={(event) => setPolicyDefault(event.target.value)}
                    disabled={!catalogModels.length}
                    data-testid="assistant-policy-default"
                  >
                    {policyDefault && !catalogModels.some((option) => option.id === policyDefault) && (
                      <option value={policyDefault} disabled>{policyDefault} · unavailable</option>
                    )}
                    {catalogModels.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.name || option.id}{option.inputModalities?.includes("image") ? " · vision" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="assistant-model-policy-toggle">
                  <Checkbox checked={policyLocked} onCheckedChange={(checked) => setPolicyLocked(checked === true)} />
                  <span>Lock model choice to this default</span>
                </label>
                <label className="assistant-model-policy-field">
                  Model restrictions
                  <select
                    aria-label="Model restriction mode"
                    value={policyMode}
                    onChange={(event) => setPolicyMode(event.target.value as "none" | "allow" | "block")}
                    data-testid="assistant-policy-list-mode"
                  >
                    <option value="none">No list restriction</option>
                    <option value="allow">Allow only listed models</option>
                    <option value="block">Block listed models</option>
                  </select>
                </label>
                {policyMode !== "none" && <label className="assistant-model-policy-field">
                  Exact model IDs, one per line
                  <textarea
                    aria-label="Restricted model IDs"
                    value={policyIdsText}
                    onChange={(event) => setPolicyIdsText(event.target.value)}
                    rows={3}
                    maxLength={25_599}
                    placeholder="provider/model-id"
                    data-testid="assistant-policy-model-ids"
                  />
                </label>}
                <p className="assistant-model-policy-note">
                  Effective choices: {draftEffectiveModels.length}
                  {draftEffectiveModels.length > 0 && ` · ${draftEffectiveModels.slice(0, 4).map((option) => option.name || option.id).join(", ")}${draftEffectiveModels.length > 4 ? ", …" : ""}`}
                </p>
                {unavailablePolicyModels.length > 0 && (
                  <p role="alert" className="assistant-model-policy-warning" data-testid="assistant-policy-unavailable-models">
                    The saved policy references unavailable model IDs: {unavailablePolicyModels.join(", ")}.
                    Select an available default if needed and remove or replace unavailable restriction IDs, then save the policy.
                    No model has been substituted automatically.
                  </p>
                )}
                {modelPolicyError && <p role="alert" className="assistant-model-policy-error">{modelPolicyError}</p>}
                <button
                  type="button"
                  className="assistant-onshape-setting-action"
                  onClick={() => onSaveModelPolicy?.({
                    defaultModel: policyDefault,
                    locked: policyLocked,
                    listMode: policyMode === "none" ? null : policyMode,
                    modelIds: policyMode === "none" ? [] : policyIds,
                  })}
                  disabled={modelPolicySaving || !policyDefault || (policyMode !== "none" && policyIds.length === 0)}
                  data-testid="assistant-policy-save"
                >
                  {modelPolicySaving ? "Saving…" : "Save team policy"}
                </button>
              </>}
            </section>}
            {canManageAssistantPolicy && <section className="assistant-model-policy-history" aria-label="Team model policy history" data-testid="assistant-model-policy-history">
              <div className="assistant-model-policy-heading">
                <p className="assistant-onshape-setting-title">Policy change history</p>
                <span className="assistant-model-policy-note">Read-only · latest 50</span>
              </div>
              {modelPolicyHistoryLoading
                ? <p className="assistant-model-policy-note" role="status">Loading policy history…</p>
                : modelPolicyHistoryError
                  ? <p className="assistant-model-policy-error" role="alert">{modelPolicyHistoryError}</p>
                  : modelPolicyHistory.length === 0
                    ? <p className="assistant-model-policy-note">No policy changes recorded yet.</p>
                    : <ol className="assistant-model-policy-history-list">
                      {modelPolicyHistory.map((entry) => (
                        <li key={entry.id} data-testid={`assistant-policy-history-item-${entry.id}`}>
                          <div className="assistant-model-policy-history-meta">
                            <strong>{entry.coordinatorName}</strong>
                            <span title={`Coordinator ID: ${entry.coordinatorId}`}>{entry.coordinatorId}</span>
                            <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                          </div>
                          <p><strong>Before:</strong> {describePolicy(entry.previousPolicy)}</p>
                          <p><strong>After:</strong> {describePolicy(entry.newPolicy)}</p>
                        </li>
                      ))}
                    </ol>}
            </section>}
            {canManageIntegrationPolicy && <section className="assistant-integration-policy" aria-label="Blocked integrations policy" data-testid="assistant-integration-policy">
              <div className="assistant-model-policy-heading">
                <div>
                  <p className="assistant-onshape-setting-title">Blocked integrations and skills</p>
                  <p className="assistant-onshape-setting-status">Team-wide safety blocks. These remain active regardless of assistant tool settings.</p>
                </div>
              </div>
              <p className="assistant-model-policy-note">
                Block Onshape with <code>onshape</code>, or paste the exact HTTPS URL of a custom MCP endpoint. Blocking a public GitHub repository disables every linked team skill, including its guidance and approved actions. Saved connections and skills are kept; removing a block restores use.
              </p>
              {integrationPolicyLoading
                ? <p className="assistant-model-policy-note" role="status">Loading integration policy…</p>
                : <>
                  <div className="assistant-integration-policy-entry">
                    <label className="assistant-model-policy-field">
                      MCP server identifier
                      <input
                        value={mcpBlockDraft}
                        onChange={(event) => setMcpBlockDraft(event.target.value)}
                        placeholder="onshape or https://example.com/mcp"
                        aria-label="MCP server to block"
                        data-testid="assistant-block-mcp-input"
                      />
                    </label>
                    <button
                      type="button"
                      className="assistant-onshape-setting-action"
                      onClick={() => {
                        const value = mcpBlockDraft.trim();
                        if (value && !blockedMcpServers.includes(value)) setBlockedMcpServers([...blockedMcpServers, value]);
                        setMcpBlockDraft("");
                      }}
                      disabled={!mcpBlockDraft.trim()}
                      data-testid="assistant-block-mcp-add"
                    >Add MCP block</button>
                  </div>
                  <div className="assistant-integration-policy-entry">
                    <label className="assistant-model-policy-field">
                      Public GitHub repository
                      <input
                        type="url"
                        value={githubBlockDraft}
                        onChange={(event) => setGithubBlockDraft(event.target.value)}
                        placeholder="https://github.com/owner/repository"
                        aria-label="GitHub repository to block"
                        data-testid="assistant-block-github-input"
                      />
                    </label>
                    <button
                      type="button"
                      className="assistant-onshape-setting-action"
                      onClick={() => {
                        const value = githubBlockDraft.trim();
                        if (value && !blockedGithubRepositories.includes(value)) setBlockedGithubRepositories([...blockedGithubRepositories, value]);
                        setGithubBlockDraft("");
                      }}
                      disabled={!githubBlockDraft.trim()}
                      data-testid="assistant-block-github-add"
                    >Add repository block</button>
                  </div>
                  <div className="assistant-integration-policy-lists">
                    <div>
                      <strong>MCP blocks</strong>
                      {blockedMcpServers.length === 0
                        ? <p className="assistant-model-policy-note">No MCP servers are blocked.</p>
                        : <ul>{blockedMcpServers.map((identifier) => {
                          const impact = integrationPolicy?.affectedMcpServers.find((item) => item.identifier === identifier);
                          return <li key={identifier}>
                            <span><code>{identifier}</code>{impact ? ` · ${impact.connectedAccounts} connected account${impact.connectedAccounts === 1 ? "" : "s"} affected` : ""}</span>
                            <button type="button" aria-label={`Remove MCP block ${identifier}`} onClick={() => setBlockedMcpServers(blockedMcpServers.filter((item) => item !== identifier))}>Remove</button>
                          </li>;
                        })}</ul>}
                    </div>
                    <div>
                      <strong>GitHub repository blocks</strong>
                      {blockedGithubRepositories.length === 0
                        ? <p className="assistant-model-policy-note">No linked skill repositories are blocked.</p>
                        : <ul>{blockedGithubRepositories.map((repositoryUrl) => {
                          const impact = integrationPolicy?.affectedSkills.find((item) => item.repositoryUrl === repositoryUrl);
                          return <li key={repositoryUrl}>
                            <span><code>{repositoryUrl}</code>{impact?.skillNames.length
                              ? ` · disables ${impact.skillNames.join(", ")}`
                              : " · no linked skills currently affected"}</span>
                            <button type="button" aria-label={`Remove repository block ${repositoryUrl}`} onClick={() => setBlockedGithubRepositories(blockedGithubRepositories.filter((item) => item !== repositoryUrl))}>Remove</button>
                          </li>;
                        })}</ul>}
                    </div>
                  </div>
                  {integrationPolicyError && <p role="alert" className="assistant-model-policy-error">{integrationPolicyError}</p>}
                  <button
                    type="button"
                    className="assistant-onshape-setting-action"
                    onClick={() => onSaveIntegrationPolicy?.({ blockedMcpServers, blockedGithubRepositories })}
                    disabled={integrationPolicySaving}
                    data-testid="assistant-integration-policy-save"
                  >{integrationPolicySaving ? "Saving…" : "Save integration blocks"}</button>
                </>}
            </section>}
            {(onConnectOnshape || onDisconnectOnshape) && (
              <section className="assistant-onshape-setting" aria-label="Onshape connection" data-testid="assistant-onshape-setting">
                <div className="assistant-onshape-setting-copy">
                  <p className="assistant-onshape-setting-title">Onshape connection</p>
                  <p className="assistant-onshape-setting-status" role="status">
                    {onshapeBusy
                      ? onshapeConnected ? "Disconnecting…" : "Connecting…"
                      : onshapeConnected ? "Connected" : "Not connected"}
                  </p>
                </div>
                <button
                  type="button"
                  className="assistant-onshape-setting-action"
                  onClick={onshapeConnected ? onDisconnectOnshape : onConnectOnshape}
                  disabled={onshapeBusy}
                  aria-label={onshapeConnected ? "Disconnect Onshape" : "Connect Onshape"}
                  title="Subscribe to Onshape's FeatureScript MCP Server in the App Store first"
                  data-testid="assistant-onshape-toggle"
                >
                  {onshapeBusy
                    ? onshapeConnected ? "Disconnecting…" : "Connecting…"
                    : onshapeConnected ? "Disconnect" : "Connect"}
                </button>
                {onshapeError && <p className="assistant-onshape-setting-error" role="alert">{onshapeError}</p>}
              </section>
            )}
            <section className="assistant-custom-mcp-connections" aria-label="Custom MCP servers" data-testid="assistant-custom-mcp-setting">
              <div className="assistant-tools-head">
                <div>
                  <p className="assistant-onshape-setting-title">Custom MCP servers</p>
                  <p className="assistant-onshape-setting-status" role="status">
                    {customMcpConnectionsLoading
                      ? "Loading connections…"
                      : customMcpConnections.length
                        ? `${customMcpConnections.length} connected`
                        : "No custom servers connected"}
                  </p>
                </div>
              </div>
              {customMcpConnections.map((connection) => (
                <div className="assistant-onshape-setting" key={connection.id} data-testid={`assistant-custom-mcp-connection-${connection.id}`}>
                  <div className="assistant-onshape-setting-copy">
                    <p className="assistant-onshape-setting-title">Custom MCP server</p>
                    <p className="assistant-onshape-setting-status" role="status">Connected</p>
                    <p className="assistant-onshape-setting-status assistant-mcp-endpoint-label">{connection.endpointUrl}</p>
                  </div>
                  <button
                    type="button"
                    className="assistant-onshape-setting-action"
                    onClick={() => onDisconnectCustomMcp?.(connection.id)}
                    disabled={customMcpBusy}
                    aria-label={`Disconnect ${connection.endpointUrl}`}
                    data-testid={`assistant-custom-mcp-disconnect-${connection.id}`}
                  >
                    {customMcpBusy ? "Disconnecting…" : "Disconnect"}
                  </button>
                </div>
              ))}
              <div className="assistant-custom-mcp-add">
                <p className="assistant-onshape-setting-title">Add a custom MCP server</p>
                <p className="assistant-onshape-setting-status" role="status">
                  {customMcpBusy ? "Connecting…" : customMcpApiKeyRequired ? "API key required" : "Enter an HTTPS endpoint"}
                </p>
                <input
                  type="url"
                  value={customMcpEndpoint}
                  onChange={(event) => onCustomMcpEndpointChange?.(event.target.value)}
                  placeholder="https://example.com/mcp"
                  aria-label="MCP endpoint URL"
                  data-testid="assistant-custom-mcp-endpoint"
                  className="assistant-mcp-endpoint"
                />
                {customMcpApiKeyRequired && (
                <div className="assistant-mcp-api-key-fields">
                  <label>
                    API key
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={customMcpApiKey}
                      onChange={(event) => onCustomMcpApiKeyChange?.(event.target.value)}
                      aria-label="MCP API key"
                      data-testid="assistant-custom-mcp-api-key"
                      className="assistant-mcp-endpoint"
                    />
                  </label>
                  <label>
                    Header name
                    <input
                      type="text"
                      value={customMcpApiKeyHeader}
                      onChange={(event) => onCustomMcpApiKeyHeaderChange?.(event.target.value)}
                      aria-label="MCP API key header name"
                      data-testid="assistant-custom-mcp-api-key-header"
                      className="assistant-mcp-endpoint"
                    />
                  </label>
                  <label>
                    Header prefix
                    <input
                      type="text"
                      value={customMcpApiKeyPrefix}
                      onChange={(event) => onCustomMcpApiKeyPrefixChange?.(event.target.value)}
                      placeholder="Optional, e.g. Bearer"
                      aria-label="MCP API key header prefix"
                      data-testid="assistant-custom-mcp-api-key-prefix"
                      className="assistant-mcp-endpoint"
                    />
                  </label>
                </div>
              )}
                <button
                  type="button"
                  className="assistant-onshape-setting-action"
                  onClick={onConnectCustomMcp}
                  disabled={customMcpBusy || !customMcpEndpoint.trim() || (customMcpApiKeyRequired && !customMcpApiKey.trim())}
                  data-testid="assistant-custom-mcp-toggle"
                >
                  {customMcpBusy ? "Connecting…" : "Connect"}
                </button>
              </div>
              {customMcpError && <p className="assistant-onshape-setting-error" role="alert">{customMcpError}</p>}
            </section>
            <AssistantSkillManager
              expanded={skillsExpanded}
              onExpandedChange={setSkillsExpanded}
              dynamicTools={dynamicTools}
            />
            {canManageAssistantTools && <AssistantMemoryManager teamId={teamId} />}
            </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      {modelLocked && <span className="assistant-model-picker-error" role="status">Model choice is locked by your team admin.</span>}
      {error && (
        <span className="assistant-model-picker-error" role="status">
          Model list unavailable
        </span>
      )}
    </div>
  );
}