import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !specifier.endsWith(".ts") && !specifier.endsWith(".js")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const {
  SETTINGS_LOCAL_UPDATE_TOOL,
  SETTINGS_SCOPE_ALLOWED_TOOLS,
  createSettingsConfirmation,
  filterSettingsScopeTools,
  needsSettingsConfirmation,
  readSettingsConfirmation,
  settingsScopeLocalContext,
  settingsScopeLocalValues,
  validateSettingsScopeLocalSetting,
} = await import("./assistantSettingsScope.ts");

const originalSecret = process.env.SESSION_SECRET;
process.env.SESSION_SECRET = "settings-scope-tests-only";
after(() => {
  if (originalSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSecret;
});

const identity = { accountId: "account-a", teamId: "team-a" };
const call = (name, args = {}, id = `call-${name}`) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

describe("settings scope tool allowlist", () => {
  it("covers every settings area in the Settings modal", () => {
    for (const name of [
      "get_team_branding", "update_team_branding", "get_team_theme", "update_team_theme",
      "get_team_name_rules", "update_team_name_rules", "list_interviewers", "update_interviewer_role",
      "get_team_mailbox_settings", "update_team_mailbox_settings", "get_chat_settings", "update_chat_settings",
      "get_parts_order_settings", "update_parts_order_settings", "get_cad_icon_policy", "update_cad_icon_policy",
      "list_tiny_urls", "create_tiny_url", "get_workspace_visibility", "update_workspace_visibility",
      "get_assistant_model_policy", "update_assistant_tool_policy", "list_assistant_skills", "get_display_settings",
      "list_feature_requests", "get_site_stats", "list_blocked_ips", "get_random_team_code",
      SETTINGS_LOCAL_UPDATE_TOOL,
    ]) {
      assert.ok(SETTINGS_SCOPE_ALLOWED_TOOLS.has(name), `${name} should be visible to the settings agent`);
    }
  });

  it("excludes general assistant tools and dangerous non-settings operations", () => {
    for (const name of [
      "send_interview_chat", "create_board", "search_applicants", "generate_cad_model",
      "execute_workspace_tools", "spawn_workspace_subagent", "list_parts_catalog",
      "create_custom_workspace", "web_search", "generate_assistant_image",
      "create_team", "login_with_passkey", "delete_team", "stream_settings_assistant",
    ]) {
      assert.equal(SETTINGS_SCOPE_ALLOWED_TOOLS.has(name), false, `${name} must not be exposed in settings scope`);
    }
  });

  it("filters declarations so a client cannot widen the scope", () => {
    const tools = [
      { function: { name: "update_chat_settings" } },
      { function: { name: "send_interview_chat" } },
      { function: { name: "update_interviewer_password" } },
    ];
    assert.deepEqual(filterSettingsScopeTools(tools).map((tool) => tool.function.name), [
      "update_chat_settings",
      "update_interviewer_password",
    ]);
  });
});

describe("settings confirmation", () => {
  it("requires approval for team-wide and identity writes but not personal preferences", () => {
    for (const name of [
      "update_chat_settings", "update_team_mailbox_settings", "update_team_branding",
      "update_team_theme", "update_interviewer_role", "update_interviewer_password",
      "reset_all_interviewer_passwords", "update_team_access_code", "update_workspace_visibility",
      "delete_team_role", "restore_snapshot", "post_broadcast",
    ]) {
      assert.equal(needsSettingsConfirmation(name), true, `${name} needs approval`);
    }
    for (const name of ["update_personal_notepad", "update_chat_productivity_settings", SETTINGS_LOCAL_UPDATE_TOOL]) {
      assert.equal(needsSettingsConfirmation(name), false, `${name} is a low-risk write`);
    }
  });

  it("round-trips a signed approval and rejects tampering or a wrong identity", () => {
    const approval = createSettingsConfirmation([call("update_interviewer_role", { interviewerId: "i-1", role: "admin" })], identity);
    const claims = readSettingsConfirmation(approval.token, identity);
    assert.equal(claims.calls.length, 1);
    assert.equal(claims.calls[0].function.name, "update_interviewer_role");
    assert.match(approval.summary, /update_interviewer_role/);
    assert.throws(() => readSettingsConfirmation(approval.token, { ...identity, accountId: "other" }), /invalid or expired/);
    assert.throws(() => readSettingsConfirmation(`${approval.token}x`, identity), /invalid or expired/);
  });

  it("rejects approvals for expired or non-risky calls", () => {
    const expired = createSettingsConfirmation([call("update_chat_settings", { slowmodeSeconds: 5 })], identity);
    const decoded = JSON.parse(Buffer.from(expired.token.split(".")[0], "base64url").toString("utf8"));
    decoded.expiresAt = Date.now() - 1;
    const encoded = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    const signature = createHmac("sha256", process.env.SESSION_SECRET).update(encoded).digest("base64url");
    assert.throws(() => readSettingsConfirmation(`${encoded}.${signature}`, identity), /invalid or expired/);

    const safe = createSettingsConfirmation([call("update_personal_notepad", { content: "hi" })], identity);
    assert.throws(() => readSettingsConfirmation(safe.token, identity), /invalid or expired/);
  });
});

describe("browser-local settings", () => {
  const snapshot = {
    "profile.displayName": "Wolverine",
    "profile.initials": "WD",
    "appearance.theme": "dark",
    "appearance.density": "comfortable",
    "appearance.showPhotos": true,
    "appearance.reduceMotion": false,
    "applicants.defaultSort": "score",
    "live.autoRefresh": true,
    "live.realtime": true,
    "live.refreshMs": 10000,
  };

  it("requires the exact current snapshot and validates values", () => {
    assert.deepEqual(settingsScopeLocalValues(snapshot), snapshot);
    assert.throws(() => settingsScopeLocalValues({ ...snapshot, extra: 1 }), /Reload Settings/);
    assert.throws(() => settingsScopeLocalValues({ ...snapshot, "appearance.theme": "neon" }), /Theme must/);
    assert.equal(validateSettingsScopeLocalSetting("profile.initials", "ab"), "AB");
  });

  it("puts exact current values in the prompt context so basic questions can be answered", () => {
    const context = settingsScopeLocalContext(settingsScopeLocalValues(snapshot));
    assert.match(context, /appearance\.theme: "dark"/);
    assert.match(context, /CURRENT BROWSER PREFERENCES/);
  });
});
