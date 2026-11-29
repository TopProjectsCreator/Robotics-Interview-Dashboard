import { createServer } from "node:http";
import app from "./app";
import { logger } from "./lib/logger";
import { ensureRealtimePublication, initRealtime } from "./lib/realtime";
import { setupWhiteboardCollaboration } from "./lib/whiteboardCollaboration";
import { setupDocumentCollaboration } from "./lib/documentCollaboration";
import { setupCodeCollaboration } from "./lib/codeCollaboration";
import { pool, db, secondaryPool, hasSecondary, interviewQueueTable, runWithInstance } from "@workspace/db";
import { activeTeamDatabaseInstance } from "./lib/activeTeamDatabase";
import { startInstanceHealthProbes, markInstanceFailure } from "./lib/instanceHealth";
import { syncInterviewerAccounts } from "./lib/interviewerAccounts";
import {
  claimPartsCatalogMaintenanceLease,
  releasePartsCatalogMaintenanceLease,
  startSitemapCatalogCrawler,
  syncPublicPartsCatalogs,
} from "./routes/parts";
import { startAssistantPromptDispatcher, startAssistantScheduledTaskDispatcher, startScheduledChatDispatcher } from "./routes/robotics";
import { startChatProductivityDispatcher } from "./lib/chatProductivity";
import { sweepOrphanChunkUploads } from "./lib/chunkedUploads";
import { startMailboxPoller } from "./lib/maildrop";
import { resumeStalePreviewJobs } from "./routes/storage";
import { isDatabaseConnectionError } from "./lib/databaseErrors";
import { warmFtcMentionSearchCache } from "./lib/ftcEvents";
import { chatRevisionMigration } from "./lib/chatRevisionMigration";
import {
  partsCatalogLoadAllowsWork,
  samplePartsCatalogResourceUsage,
} from "./lib/partsCatalogLoad";

initRealtime();

// One-time removal of test accounts created during development. Best
// effort and non-fatal; safe to keep running (no-op once they are gone).
async function removeTestAccounts(): Promise<void> {
  // Development/verification accounts, matched by explicit name AND by
  // pattern so a probe created and forgotten during testing can never
  // survive a deploy. The same predicate is applied to accounts, their chat
  // history and the interviewer labels — stripping the labels matters,
  // otherwise a deleted account is re-created (passwordless) from the
  // stale label on the next boot.
  const TEST_NAMES = [
    'TempVerify', 'RoleTest', 'DMCheck', 'MsgCheck', 'UpCheck', 'PartsCheck',
    'VerifyParts', 'RobotCheck', 'FinalPeek', 'TreasCheck', 'TreasMatrix',
    'MatrixTwo', 'DmAlice', 'DmBob', 'ModCheck', 'ChatTrim', 'AiDel',
    'PollA', 'PollB', 'PollC', 'PollD', 'NotifyCheck', 'NotifyProbe',
    'BigFile', 'CadCheck', 'StepCheck', 'Probe', 'TestBot', 'MonitorCheck',
    'BotProbe', 'LimitCheck', 'RenameProbe', 'RenameTry', 'Renamed Person',
    'Label Prop Test', 'CtxCheck', 'SlowUser', 'LoopRunner', 'FeatureFan', 'IdeaPerson',
    'EgressRunner', 'DiagRunner', 'QuotaCheck', 'MemCheck', 'FinalCheck', 'GateMember',
    'GateAdmin', 'NewHostProbe', 'BotCheck', 'BotCase', 'BotTrial', 'TestTeam',
    'test', 'test2', 'test3',
  ];
  // Test-style names are matched as WHOLE WORDS only. Substring matching here is
  // destructive: "%bot%" also matches real accounts like "Shriyash Incredibots"
  // (incredi-BOT-s), "%temp%" matches "Tempest", "%test%" matches "Contestant".
  // A loose pattern silently deletes a real teammate's account on every boot.
  const TEST_NAME_REGEX = '^(.*[\\s._-])?(check|probe|verify|temp|test|bot)([\\s._-].*)?$';
  // Probe accounts I create carry this prefix so they always clean up without
  // relying on substring guesses.
  const PROBE_NAME_PREFIX = 'zxprobe';
  try {
    // [exact names, word-boundary regex, probe prefix]
    const params = [
      TEST_NAMES.map((name) => name.toLowerCase()),
      TEST_NAME_REGEX,
      `${PROBE_NAME_PREFIX}%`,
    ];
    await pool.query(
      `delete from interview_chat_messages
        where lower(author) = any($1::text[])
           or lower(author) ~ $2::text
           or lower(author) like $3::text`,
      params,
    );
    await pool.query(
      `delete from interviewer_accounts
        where lower(normalized_name) = any($1::text[])
           or lower(normalized_name) ~ $2::text
           or lower(normalized_name) like $3::text`,
      params,
    );
    await pool.query(
      `delete from feature_requests
        where lower(author_name) = any($1::text[])
           or lower(author_name) ~ $2::text
           or lower(author_name) like $3::text`,
      params,
    );
    await pool.query(
      `delete from parts_robots where lower(name) in ('previewverify', 'verifybot', 'verifybotrenamed', 'previewcheck', 'previewcheck2')`,
    );
    await pool.query(
      `update interview_queue set interviewer_labels = (
         select coalesce(jsonb_agg(elem), '[]'::jsonb)::text
           from jsonb_array_elements_text(interviewer_labels::jsonb) as elem
          where not (
            lower(elem) = any($1::text[])
            or lower(elem) ~ $2::text
            or lower(elem) like $3::text
          )
       ) where id = 1`,
      params,
    );
    logger.info("Test accounts cleanup done");
  } catch (err) {
    logger.error({ err }, "Test accounts cleanup failed (non-fatal)");
  }
}


// Self-healing schema: additive columns the code depends on are created at
// boot when missing, so a deploy never needs a separate migration step.

// A backend under sustained load (the secondary has been at 100% disk I/O)
// accepts TCP quickly and then answers very slowly, so a tight bound turns a
// slow database into an unreachable one. Statements are given far longer than
// a healthy database ever needs; widen with SCHEMA_STATEMENT_TIMEOUT_MS when
// the storage layer is saturated for days at a time.
const SCHEMA_STATEMENT_TIMEOUT_MS = positiveIntFromEnv("SCHEMA_STATEMENT_TIMEOUT_MS", 600_000);

// Supavisor refuses a connection outright when its own backend gate trips (a
// 15s auth cap the client cannot widen), so a run of those means the instance
// is unavailable right now and the retry timer should take over. A few isolated
// ones on a saturated disk do not — 25 in a row costs minutes, not hours, and
// keeps partial progress alive.
const CONSECUTIVE_CONNECTION_FAILURE_LIMIT = 25;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Bounded await for one schema statement.
 *
 * A stall rejects with code SCHEMA_STATEMENT_STALLED — deliberately not a
 * connection-classified error, so the caller treats it as "slow" and retries
 * the statement on the next pass instead of abandoning the whole instance.
 */
function withSchemaTimeout<T>(query: Promise<T>, where: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(
        `schema statement stalled after ${SCHEMA_STATEMENT_TIMEOUT_MS}ms in ${where}`,
      ) as Error & { code?: string };
      error.code = "SCHEMA_STATEMENT_STALLED";
      reject(error);
    }, SCHEMA_STATEMENT_TIMEOUT_MS);
    query.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` still takes ACCESS EXCLUSIVE even
// when the column is already there. On a busy table such as
// interview_chat_messages a redundant startup ALTER queues behind writes and
// every reader then queues behind the ALTER, starving the app's small pg pool.
// Turn applied migrations into real no-ops by checking the catalog first.
function skipAppliedAddColumn(sql: string): string {
  const match = /^alter table "([a-z0-9_]+)" add column if not exists "([a-z0-9_]+)" ([\s\S]+)$/i.exec(sql.trim());
  if (!match) return sql;
  const table = match[1];
  const column = match[2];
  const definition = match[3].replace(/'/g, "''");
  const tag = `$add_col_${table}_${column}$`;
  return `do ${tag}
begin
  if to_regclass('public.${table}') is not null
     and not exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = '${table}' and column_name = '${column}'
     ) then
    execute 'alter table "${table}" add column "${column}" ${definition}';
  end if;
end
${tag}`;
}

// CREATE OR REPLACE TRIGGER also takes a lock on the target table. Re-running
// it on a busy table queues the app's own writes behind a startup migration.
function skipAppliedCreateTrigger(sql: string): string {
  const match = /^create or replace trigger (\w+)\s+after\b[\s\S]*?\bon (\w+)\b/i.exec(sql.trim());
  if (!match) return sql;
  const trigger = match[1];
  const table = match[2];
  const tag = `$add_trigger_${table}_${trigger}$`;
  const escaped = sql.trim().replace(/'/g, "''");
  return `do ${tag}
begin
  if not exists (
    select 1 from pg_trigger
     where tgname = '${trigger}' and tgrelid = 'public.${table}'::regclass
  ) then
    execute '${escaped}';
  end if;
end
${tag}`;
}

// CREATE INDEX IF NOT EXISTS still takes a lock on the target table even when
// the index exists. Skip it when already present.
function skipAppliedCreateIndex(sql: string): string {
  const match = /^create (unique )?index if not exists "([^"]+)" on "([^"]+)"/i.exec(sql.trim());
  if (!match) return sql;
  const index = match[2];
  const table = match[3];
  const tag = `$add_index_${table}_${index}$`;
  const escaped = sql.trim().replace(/'/g, "''");
  return `do ${tag}
begin
  if not exists (
    select 1 from pg_indexes
     where schemaname = 'public' and indexname = '${index}' and tablename = '${table}'
  ) then
    execute '${escaped}';
  end if;
end
${tag}`;
}

// Backstop for any schema DDL the no-op helpers above do not cover: a
// migration that cannot get its lock quickly must fail and retry on a later
// pass instead of blocking the app's own reads and writes behind it.
function withSchemaLockTimeout(sql: string): string {
  return `begin; set local lock_timeout = '3s'; ${sql}; commit;`;
}

async function ensureSchema(): Promise<{ primaryReady: boolean; secondaryReady: boolean }> {
  const privateTableRlsStatements = [
    "applicants",
    "application_imports",
    "assistant_conversations",
    "assistant_messages",
    "assistant_prompt_runs",
    "assistant_usage_prompts",
    "assistant_usage_requests",
    "assistant_usage_tools",
    "assistant_tool_policies",
    "assistant_integration_policies",
    "assistant_builder_runs",
    "assistant_builder_subagents",
    "assistant_skills",
    "assistant_team_memories",
    "assistant_team_memory_audit",
    "assistant_model_policies",
    "assistant_model_policy_history",
    "team_assistant_providers",
    "audit_logs",
    // Holds migrated attachment URLs; created by the secondary's schema but
    // never listed here, so it would otherwise be readable with the
    // publishable key once its rows move to the primary.
    "external_objects",
    "broadcast_acks",
    "broadcasts",
    "chat_custom_emojis",
    "chat_message_reactions",
    "chat_message_reads",
    "chat_revisions",
    "chat_productivity_settings",
    "chat_productivity_snapshots",
    "chat_productivity_usage_events",
    "chat_polls",
    "chat_poll_votes",
    "scheduled_chat_messages",
    "cad_bots",
    "cad_folders",
    "cad_icon_settings",
    "cad_models",
    "code_projects",
    "code_files",
    "code_revisions",
    "code_presence",
    "custom_workspaces",
    "custom_workspace_versions",
    "custom_workspace_files",
    "custom_workspace_data",
    "workspace_settings",
    "workspace_usage_activity",
    "workspace_usage_visits",
    "dashboard_charts",
    "data_snapshots",
    "display_settings",
    "interview_chat_messages",
    "interview_queue",
    "interview_whiteboards",
    "interviewer_accounts",
    "team_blocked_ips",
    "team_roles",
    "team_assessments",
    "team_assessment_assignments",
    "team_assessment_submissions",
    "maildrop_inboxes",
    "personal_notepad",
    "onshape_mcp_connections",
    "onshape_mcp_oauth_states",
    "custom_mcp_connections",
    "custom_mcp_oauth_states",
    "page_visits",
    "parts_catalog_items",
    "parts_team_settings",
    "parts_catalog_sync_state",
    "parts_catalog_crawl_skips",
    "parts_catalog_crawl_state",
    "parts_catalog_sitemap_refresh_state",
    "parts_vendor_blocks",
    "parts_inventory",
    "parts_robots",
    "parts_robot_allocations",
    "parts_supplier_price_snapshots",
    "presence_heartbeats",
    "revoked_sessions",
    "seating_settings",
    "whiteboards",
  ].map((tableName) => `
    DO $rls$
    BEGIN
      IF to_regclass('public.${tableName}') IS NOT NULL THEN
        -- ENABLE ROW LEVEL SECURITY takes ACCESS EXCLUSIVE even when already
        -- enabled; skip it so a busy table is not locked on every startup.
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.${tableName}')) THEN
          EXECUTE 'ALTER TABLE public.${tableName} ENABLE ROW LEVEL SECURITY';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM pg_policies
          WHERE schemaname = 'public'
            AND tablename = '${tableName}'
            AND policyname = 'deny_supabase_client_access'
        ) THEN
          BEGIN
            EXECUTE 'CREATE POLICY deny_supabase_client_access ON public.${tableName} AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)';
          EXCEPTION
            WHEN duplicate_object THEN NULL;
          END;
        END IF;
      END IF;
    END
    $rls$`)
    // Catch-all: RLS is enabled on EVERY table in the public schema, including
    // any table a later migration adds. A hardcoded list silently leaves new
    // tables exposed to PostgREST, which is how teams/webauthn_credentials/
    // chunked_uploads were found unguarded on the second instance.
    .concat(`
    DO $rls_all$
    DECLARE
      target text;
    BEGIN
      FOR target IN
        SELECT tablename FROM pg_tables
         WHERE schemaname = 'public'
           AND NOT rowsecurity
      LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target);
      END LOOP;

      FOR target IN
        SELECT c.relname
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
      LOOP
        IF NOT EXISTS (
          SELECT 1 FROM pg_policies
           WHERE schemaname = 'public'
             AND tablename = target
             AND policyname = 'deny_supabase_client_access'
        ) THEN
          BEGIN
            EXECUTE format('CREATE POLICY deny_supabase_client_access ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)', target);
          EXCEPTION
            WHEN duplicate_object THEN NULL;
          END;
        END IF;
      END LOOP;
    END
    $rls_all$`
    );

  const statements = [
    `create table if not exists "assistant_builder_runs" (
       "id" text primary key,
       "team_id" text not null,
       "coordinator_id" text not null,
       "conversation_id" text not null,
       "prompt" text not null,
       "status" text not null,
       "question_id" text,
       "questions" jsonb,
       "answers" jsonb not null default '{}'::jsonb,
       "activities" text not null default '[]',
       "result" text,
       "error" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_builder_runs_owner_created_idx"
       on "assistant_builder_runs" ("team_id", "coordinator_id", "created_at")`,
    `create index if not exists "assistant_builder_runs_question_idx"
       on "assistant_builder_runs" ("team_id", "coordinator_id", "question_id")`,
    `create table if not exists "assistant_builder_subagents" (
       "id" text primary key,
       "team_id" text not null,
       "coordinator_id" text not null,
       "builder_run_id" text not null,
       "workspace_id" text not null,
       "specialty" text not null,
       "objective" text not null,
       "execution_mode" text not null check ("execution_mode" in ('foreground', 'background')),
       "file_scope" jsonb not null default '[]'::jsonb,
       "status" text not null check ("status" in ('queued', 'running', 'completed', 'failed')),
       "attempts" integer not null default 0,
       "lease_token" text,
       "report" text,
       "error" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `alter table "assistant_builder_subagents"
       add column if not exists "attempts" integer not null default 0,
       add column if not exists "lease_token" text`,
    `create index if not exists "assistant_builder_subagents_run_idx"
       on "assistant_builder_subagents" ("team_id", "builder_run_id", "created_at")`,
    `create index if not exists "assistant_builder_subagents_queue_idx"
       on "assistant_builder_subagents" ("status", "created_at")`,
    `create table if not exists "custom_workspaces" (
       "id" text primary key,
       "team_id" text,
       "title" text not null check (length("title") between 1 and 120),
       "description" text not null default '',
       "prompt" text not null,
       "html" text not null check (octet_length("html") <= 120000),
       "capabilities" jsonb not null default '[]'::jsonb,
       "status" text not null default 'draft' check ("status" in ('draft', 'published')),
       "access_mode" text not null default 'team' check ("access_mode" in ('team', 'owner', 'selected')),
       "allowed_interviewer_ids" jsonb not null default '[]'::jsonb,
       "created_by" text not null,
        "critique_rounds" integer not null default 0 check ("critique_rounds" between 0 and 5),
        "verified_critique_rounds" integer not null default 0 check ("verified_critique_rounds" between 0 and 5),
        "critique_findings" jsonb not null default '{}'::jsonb,
       "assistant_tools" jsonb not null default '[]'::jsonb,
       "upgrade_target_id" text,
       "upgrade_source_hash" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `alter table "custom_workspaces" add column if not exists "access_mode" text not null default 'team'`,
    `alter table "custom_workspaces" add column if not exists "allowed_interviewer_ids" jsonb not null default '[]'::jsonb`,
    `alter table "custom_workspaces" add column if not exists "critique_rounds" integer not null default 0`,
    `alter table "custom_workspaces" add column if not exists "verified_critique_rounds" integer not null default 0`,
    `alter table "custom_workspaces" add column if not exists "critique_findings" jsonb not null default '{}'::jsonb`,
    `alter table "custom_workspaces" add column if not exists "assistant_tools" jsonb not null default '[]'::jsonb`,
    `alter table "custom_workspaces" add column if not exists "upgrade_target_id" text`,
    `alter table "custom_workspaces" add column if not exists "upgrade_source_hash" text`,
    `do $custom_workspace_upgrade_fk$
       begin
         if not exists (
           select 1 from pg_constraint
            where conrelid = '"custom_workspaces"'::regclass
              and conname = 'custom_workspaces_upgrade_target_fk'
         ) then
           alter table "custom_workspaces"
             add constraint "custom_workspaces_upgrade_target_fk"
             foreign key ("upgrade_target_id") references "custom_workspaces"("id") on delete cascade;
         end if;
       end;
     $custom_workspace_upgrade_fk$`,
    `create unique index if not exists "custom_workspaces_upgrade_target_draft_idx"
       on "custom_workspaces" ("upgrade_target_id")
       where "upgrade_target_id" is not null and "status" = 'draft'`,
    `do $custom_access$
       begin
         if not exists (
           select 1 from pg_constraint
            where conrelid = '"custom_workspaces"'::regclass
              and conname = 'custom_workspaces_access_mode_check'
              and pg_get_constraintdef(oid) like '%selected%'
         ) then
           alter table "custom_workspaces" drop constraint if exists "custom_workspaces_access_mode_check";
           alter table "custom_workspaces" add constraint "custom_workspaces_access_mode_check"
             check ("access_mode" in ('team', 'owner', 'selected'));
         end if;
       end;
     $custom_access$`,
    `create index if not exists "custom_workspaces_team_updated_idx" on "custom_workspaces" ("team_id", "updated_at" desc)`,
    `create table if not exists "custom_workspace_versions" (
       "id" text primary key,
       "team_id" text,
       "workspace_id" text not null references "custom_workspaces"("id") on delete cascade,
       "html" text not null check (octet_length("html") <= 120000),
       "capabilities" jsonb not null default '[]'::jsonb,
       "source_files" jsonb not null default '[]'::jsonb,
       "assistant_tools" jsonb not null default '[]'::jsonb,
       "created_by" text not null,
       "message" text not null default '',
       "created_at" timestamptz not null default now()
     )`,
    `alter table "custom_workspace_versions" add column if not exists "source_files" jsonb not null default '[]'::jsonb`,
    `alter table "custom_workspace_versions" add column if not exists "assistant_tools" jsonb not null default '[]'::jsonb`,
    `create index if not exists "custom_workspace_versions_workspace_idx" on "custom_workspace_versions" ("workspace_id", "created_at" desc)`,
    `create table if not exists "custom_workspace_files" (
       "id" text primary key,
       "team_id" text,
       "workspace_id" text not null references "custom_workspaces"("id") on delete cascade,
       "path" text not null,
       "content" text not null check (octet_length("content") <= 120000),
       "updated_by" text not null,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now(),
       unique ("workspace_id", "path")
     )`,
    `create index if not exists "custom_workspace_files_scope_idx" on "custom_workspace_files" ("team_id", "workspace_id", "path")`,
    `insert into "custom_workspace_files" ("id", "team_id", "workspace_id", "path", "content", "updated_by")
     select gen_random_uuid()::text, w."team_id", w."id", 'index.html', w."html", w."created_by"
       from "custom_workspaces" w
      where not exists (
        select 1 from "custom_workspace_files" f
         where f."workspace_id" = w."id" and f."path" = 'index.html'
      )`,
    `update "custom_workspace_versions"
        set "source_files" = jsonb_build_array(jsonb_build_object('path', 'index.html', 'content', "html"))
      where "source_files" = '[]'::jsonb`,
    `create table if not exists "custom_workspace_data" (
       "id" text primary key,
       "team_id" text,
       "workspace_id" text not null references "custom_workspaces"("id") on delete cascade,
       "value" jsonb not null,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "custom_workspace_data_scope_idx" on "custom_workspace_data" ("team_id", "workspace_id", "updated_at" desc)`,
    `alter table "applicants" add column if not exists "flagged" boolean not null default false`,
    `alter table "dashboard_charts" add column if not exists "x_axis" text`,
    `alter table "dashboard_charts" add column if not exists "y_axis" text`,
    `alter table "interview_chat_messages" add column if not exists "parent_message_id" text references "interview_chat_messages"("id") on delete cascade`,
    `alter table "interview_chat_messages" add column if not exists "pinned_at" timestamptz`,
    `alter table "interview_chat_messages" add column if not exists "conversation_scope" text not null default 'shared'`,
    `alter table "interview_chat_messages" add column if not exists "conversation_peer" text`,
    `alter table "interview_chat_messages" add column if not exists "edited_at" timestamptz`,
    `alter table "interview_chat_messages" add column if not exists "deleted_at" timestamptz`,
    `alter table "interview_chat_messages" add column if not exists "ghosted_at" timestamptz`,
    `alter table "interview_chat_messages" add column if not exists "ghosted_by" text`,
    `create index if not exists "interview_chat_messages_conversation_created_idx" on "interview_chat_messages" ("conversation_scope", "conversation_peer", "created_at")`,
    `create table if not exists "chat_message_reactions" ("id" text primary key, "message_id" text not null references "interview_chat_messages"("id") on delete cascade, "emoji" text not null, "author" text not null, "created_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_message_reactions_unique" on "chat_message_reactions" ("message_id", "emoji", "author")`,
    `create table if not exists "chat_message_reads" ("id" text primary key, "team_id" text, "message_id" text not null references "interview_chat_messages"("id") on delete cascade, "reader_id" text not null, "reader_name" text not null, "read_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_message_reads_message_reader_unique" on "chat_message_reads" ("message_id", "reader_id")`,
    `alter table "chat_message_reads" add column if not exists "team_id" text`,
    `create table if not exists "chat_settings" ("id" text primary key default '1', "team_id" text, "slowmode_seconds" integer not null default 0, "updated_at" timestamptz not null default now())`,
    `alter table "chat_settings" add column if not exists "multimessage_limit" integer not null default 0`,
    `create table if not exists "chat_productivity_settings" (
       "team_id" text primary key,
       "enabled" boolean not null default false,
        "custom_message" text not null default '',
       "enabled_by" text,
       "enabled_at" timestamptz,
       "last_run_at" timestamptz,
       "last_error" text,
       "updated_at" timestamptz not null default now()
     )`,
    `alter table "chat_productivity_settings"
       add column if not exists "custom_message" text not null default ''`,
    `create table if not exists "chat_productivity_snapshots" (
       "id" text primary key,
       "team_id" text not null,
       "conversation_scope" text not null check ("conversation_scope" in ('shared', 'channel')),
       "conversation_key" text not null,
       "conversation_name" text not null,
       "score" integer not null check ("score" between 0 and 10),
       "summary" text not null,
       "activities" jsonb not null default '[]'::jsonb check (jsonb_typeof("activities") = 'array'),
       "breakdown" jsonb not null check (jsonb_typeof("breakdown") = 'object'),
       "period_start" timestamptz,
       "period_end" timestamptz,
       "model_id" text not null,
       "created_at" timestamptz not null default now()
     )`,
    // Snapshots now accumulate as retained history (charted in the productivity
    // dialog), so the old "latest per conversation" unique index is dropped.
    `drop index if exists "chat_productivity_snapshots_conversation_unique"`,
    `create index if not exists "chat_productivity_snapshots_conversation_created_idx"
       on "chat_productivity_snapshots" ("team_id", "conversation_scope", "conversation_key", "created_at")`,
    `create index if not exists "chat_productivity_snapshots_team_created_idx"
       on "chat_productivity_snapshots" ("team_id", "created_at")`,
    `create table if not exists "chat_productivity_usage_events" (
       "id" text primary key,
       "team_id" text not null,
       "source" text not null check ("source" in ('scheduled', 'on_demand')),
       "model_id" text not null,
       "input_tokens" integer check ("input_tokens" is null or "input_tokens" >= 0),
       "output_tokens" integer check ("output_tokens" is null or "output_tokens" >= 0),
       "total_tokens" integer check ("total_tokens" is null or "total_tokens" >= 0),
       "created_at" timestamptz not null default now()
     )`,
    `create index if not exists "chat_productivity_usage_events_team_created_idx"
       on "chat_productivity_usage_events" ("team_id", "created_at")`,
    `create table if not exists "team_name_rules" ("team_id" text primary key, "rules" jsonb not null default '[]'::jsonb check (jsonb_typeof("rules") = 'array'), "updated_at" timestamptz not null default now())`,
    `create table if not exists "team_assessments" (
       "id" text primary key,
       "team_id" text not null,
       "title" text not null check (length("title") between 1 and 120),
       "description" text not null default '',
       "kind" text not null check ("kind" in ('quiz', 'survey')),
       "status" text not null default 'draft' check ("status" in ('draft', 'published', 'paused')),
       "required" boolean not null default true,
       "style_preset" text not null default 'robotics' check ("style_preset" in ('robotics', 'ocean', 'sunrise', 'forest')),
       "questions" jsonb not null default '[]'::jsonb check (jsonb_typeof("questions") = 'array'),
       "created_by" text not null,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "team_assessments_team_status_idx" on "team_assessments" ("team_id", "status", "updated_at")`,
    `create table if not exists "team_assessment_assignments" (
       "id" text primary key,
       "team_id" text not null,
       "assessment_id" text not null references "team_assessments"("id") on delete cascade,
       "interviewer_id" text not null,
       "assigned_at" timestamptz not null default now(),
       unique ("assessment_id", "interviewer_id")
     )`,
    `create index if not exists "team_assessment_assignments_team_member_idx" on "team_assessment_assignments" ("team_id", "interviewer_id")`,
    `create table if not exists "team_assessment_submissions" (
       "id" text primary key,
       "team_id" text not null,
       "assessment_id" text not null references "team_assessments"("id") on delete cascade,
       "interviewer_id" text not null,
       "answers" jsonb not null check (jsonb_typeof("answers") = 'object'),
       "score" integer,
       "max_score" integer,
       "submitted_at" timestamptz not null default now(),
       unique ("assessment_id", "interviewer_id")
     )`,
    `create index if not exists "team_assessment_submissions_team_assessment_idx" on "team_assessment_submissions" ("team_id", "assessment_id", "submitted_at")`,
    `create table if not exists "assistant_model_policies" (
       "team_id" text primary key,
       "default_model" text not null,
       "locked" boolean not null default false,
       "list_mode" text check ("list_mode" is null or "list_mode" in ('allow', 'block')),
       "model_ids" jsonb not null default '[]'::jsonb check (jsonb_typeof("model_ids") = 'array' and jsonb_array_length("model_ids") <= 100),
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "assistant_model_policy_history" (
       "id" text primary key,
       "team_id" text not null,
       "coordinator_id" text not null,
       "coordinator_name" text not null,
       "previous_policy" jsonb not null,
       "new_policy" jsonb not null,
       "created_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_model_policy_history_team_created_idx" on "assistant_model_policy_history" ("team_id", "created_at" desc)`,
    `create table if not exists "team_assistant_providers" (
       "team_id" text primary key,
       "provider_id" text not null,
       "provider_name" text not null,
       "model_id" text not null,
       "protocol" text not null check ("protocol" in ('anthropic-messages', 'gemini-generate-content', 'openai-chat-completions', 'openai-responses', 'openai-compatible')),
       "endpoint_url" text,
       "model_metadata" jsonb not null default '{}'::jsonb,
       "encrypted_credential" text not null,
       "updated_at" timestamptz not null default now()
     )`,
    // Invite-only chat channels. Admins (coordinators) create, rename, and
    // manage them; membership gates every read and write. Messages reuse
    // interview_chat_messages with conversation_scope='channel'.
    `create table if not exists "chat_channels" ("id" text primary key, "team_id" text not null, "name" text not null, "normalized_name" text not null, "created_by" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_channels_team_name_unique" on "chat_channels" ("team_id", "normalized_name")`,
    `create index if not exists "chat_channels_team_updated_idx" on "chat_channels" ("team_id", "updated_at" desc)`,
    // Drizzle's chatChannelsTable declares emoji, and the secondary already
    // has it; without this alter a fresh primary fails every
    // select().from(chatChannelsTable) with "column emoji does not exist".
    `alter table "chat_channels" add column if not exists "emoji" text`,
    `create table if not exists "chat_channel_members" ("id" text primary key, "team_id" text not null, "channel_id" text not null references "chat_channels"("id") on delete cascade, "member_id" text not null, "member_name" text not null, "added_by" text not null, "created_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_channel_members_channel_member_unique" on "chat_channel_members" ("channel_id", "member_id")`,
    `create index if not exists "chat_channel_members_member_idx" on "chat_channel_members" ("member_id")`,
    `create table if not exists "chunked_uploads" ("upload_id" text primary key, "file_name" text not null, "content_type" text not null, "size_bytes" integer not null default 0, "total_parts" integer not null, "part_size_bytes" integer not null, "created_by" text not null, "created_at" timestamptz not null default now())`,
    `create table if not exists "chat_polls" ("message_id" text primary key references "interview_chat_messages"("id") on delete cascade, "question" text not null, "options" text not null, "created_by" text not null, "created_at" timestamptz not null default now())`,
    `create table if not exists "chat_poll_votes" ("id" text primary key, "message_id" text not null references "interview_chat_messages"("id") on delete cascade, "option_index" integer not null, "voter" text not null, "created_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_poll_votes_one_per_voter" on "chat_poll_votes" ("message_id", "voter")`,
    `create table if not exists "chat_custom_emojis" ("id" text primary key, "name" text not null unique, "image_path" text not null unique, "content_type" text not null, "created_by" text not null, "created_at" timestamptz not null default now())`,
    `create unique index if not exists "chat_custom_emojis_name_unique" on "chat_custom_emojis" ("name")`,
    `create unique index if not exists "chat_custom_emojis_image_path_unique" on "chat_custom_emojis" ("image_path")`,
    `create table if not exists "scheduled_chat_messages" ("id" text primary key, "team_id" text, "author" text not null, "created_by" text not null, "conversation_scope" text not null default 'shared', "conversation_peer" text, "recipient" text, "message" text not null, "parent_message_id" text, "poll_question" text, "poll_options" text, "scheduled_at" timestamptz not null, "status" text not null default 'pending', "attempts" integer not null default 0, "last_error" text, "sent_message_id" text, "created_at" timestamptz not null default now())`,
    `create index if not exists "scheduled_chat_messages_due_idx" on "scheduled_chat_messages" ("status", "scheduled_at")`,
    `create table if not exists "interview_whiteboards" ("id" text primary key, "title" text not null, "data" text not null, "created_by" text not null, "conversation_scope" text not null default 'shared', "conversation_peer" text, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create index if not exists "interview_whiteboards_conversation_updated_idx" on "interview_whiteboards" ("conversation_scope", "conversation_peer", "updated_at")`,
    `create table if not exists "interviewer_accounts" ("id" text primary key, "display_name" text not null, "normalized_name" text not null unique, "password_hash" text, "role" text not null default 'coordinator', "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `alter table "interviewer_accounts" add column if not exists "role" text not null default 'coordinator'`,
    `create table if not exists "webauthn_credentials" (
       "id" text primary key,
       "interviewer_id" text not null references "interviewer_accounts"("id") on delete cascade,
       "credential_id" text not null unique,
       "public_key" text not null,
       "counter" integer not null default 0,
       "transports" text not null default '[]',
       "label" text,
       "created_at" timestamptz not null default now(),
       "last_used_at" timestamptz
     )`,
    // webauthnCredentialsTable.origin is selected during passkey sign-in
    // (authenticationOriginFor); it was declared in Drizzle but never created
    // by any schema pass, so that query failed on a column that does not exist.
    `alter table "webauthn_credentials" add column if not exists "origin" text`,
    `alter table "dashboard_charts" add column if not exists "owner_id" text`,
    `create table if not exists "parts_catalog_items" ("id" text primary key, "vendor_key" text not null, "external_key" text not null, "name" text not null, "sku" text, "category" text, "description" text, "product_url" text, "image_url" text, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `alter table "parts_catalog_items" add column if not exists "supplier_price" numeric(10,2)`,
    `alter table "parts_catalog_items" add column if not exists "ftc_team_price" numeric(10,2)`,
    `alter table "parts_catalog_items" add column if not exists "supplier_price_currency" text`,
    `do $parts_supplier_prices$ begin
       if not exists (select 1 from pg_constraint where conname = 'parts_catalog_supplier_prices_valid' and conrelid = 'parts_catalog_items'::regclass) then
         alter table "parts_catalog_items" add constraint "parts_catalog_supplier_prices_valid"
           check (("supplier_price" is null and "ftc_team_price" is null and "supplier_price_currency" is null)
             or (("supplier_price" is null or ("supplier_price" >= 0 and "supplier_price" <= 99999999.99))
               and ("ftc_team_price" is null or ("ftc_team_price" >= 0 and "ftc_team_price" <= 99999999.99))
               and "supplier_price_currency" ~ '^[A-Z]{3}$'));
       end if;
     end $parts_supplier_prices$`,
    `create table if not exists "parts_team_settings" (
       "team_id" text primary key,
       "use_ftc_pricing" boolean not null default false,
       "max_order_items" integer,
       "updated_at" timestamptz not null default now()
     )`,
    `alter table "parts_team_settings" add column if not exists "max_order_items" integer`,
    `do $parts_order_limit$ begin
       if not exists (
         select 1 from pg_constraint
          where conname = 'parts_team_settings_max_order_items_valid'
            and conrelid = 'parts_team_settings'::regclass
       ) then
         alter table "parts_team_settings"
           add constraint "parts_team_settings_max_order_items_valid"
           check ("max_order_items" is null or "max_order_items" between 1 and 1000000);
       end if;
     end $parts_order_limit$`,
    `alter table "parts_catalog_items" add column if not exists "is_manual" boolean not null default false`,
    `alter table "parts_catalog_items" add column if not exists "unit_cost" numeric(10,2)`,
    `alter table "parts_catalog_items" add column if not exists "cost_currency" text`,
    `do $parts_cost$ begin
       if not exists (select 1 from pg_constraint where conname = 'parts_catalog_saved_cost_valid') then
         alter table "parts_catalog_items" add constraint "parts_catalog_saved_cost_valid"
           check (("unit_cost" is null and "cost_currency" is null)
             or ("unit_cost" >= 0 and "unit_cost" <= 99999999.99
               and "cost_currency" is not null and "cost_currency" ~ '^[A-Z]{3}$'));
       end if;
     end $parts_cost$`,
    // Variant-level stock availability, written by supplier feeds that publish
    // it (e.g. the WestCoast Products UCP catalog API). NULL = supplier did
    // not say so; teams should treat NULL as unknown, never as in stock.
    `alter table "parts_catalog_items" add column if not exists "stock_status" text`,
    `do $parts_stock_status$ begin
       if not exists (select 1 from pg_constraint where conname = 'parts_catalog_stock_status_valid' and conrelid = 'parts_catalog_items'::regclass) then
         alter table "parts_catalog_items" add constraint "parts_catalog_stock_status_valid"
           check ("stock_status" is null
             or "stock_status" in ('in_stock', 'backorder', 'preorder', 'out_of_stock', 'discontinued'));
       end if;
     end $parts_stock_status$`,
    `create unique index if not exists "parts_catalog_vendor_external_key_unique" on "parts_catalog_items" ("vendor_key", "external_key")`,
    `create index if not exists "parts_catalog_vendor_name_idx" on "parts_catalog_items" ("vendor_key", lower("name"))`,
    `create table if not exists "parts_catalog_sync_state" ("id" text primary key check ("id" = 'global'), "last_attempted_at" timestamptz, "last_completed_at" timestamptz, "public_origin" text)`,
    `alter table "parts_catalog_sync_state" add column if not exists "public_origin" text`,
    `insert into "parts_catalog_sync_state" ("id") values ('global') on conflict ("id") do nothing`,
    `create table if not exists "parts_vendor_blocks" (
        "team_id" text not null default 'default',
        "vendor_key" text not null,
        "blocked_at" timestamptz not null default now(),
        primary key ("team_id", "vendor_key")
      )`,
    // Per-team sign-in blocklist: the team's admins blocked these addresses
    // from using the team access code, passwords, passkeys, and account
    // creation. Exact addresses only; see lib/blockedIps.ts.
    `create table if not exists "team_blocked_ips" (
        "team_id" text not null default 'default',
        "ip" text not null check ("ip" ~ '^(\\d{1,3}(\\.\\d{1,3}){3}|[0-9a-f:]{2,45})$'),
        "reason" text not null default '' check (length("reason") <= 120),
        "created_by" text,
        "created_at" timestamptz not null default now(),
        primary key ("team_id", "ip")
      )`,
    `alter table "chat_productivity_settings"
       add column if not exists "custom_message" text not null default ''`,
    `create unique index if not exists "webauthn_credentials_credential_id_unique" on "webauthn_credentials" ("credential_id")`,
    // Shared lease row serializes scheduled feed syncs and sitemap crawl slices
    // across autoscaled API instances.
    `create table if not exists "parts_catalog_crawl_state" ("id" text primary key check ("id" = 'global'), "claimed_at" timestamptz, "claim_token" text)`,
    `alter table "parts_catalog_crawl_state" add column if not exists "claim_token" text`,
    `insert into "parts_catalog_crawl_state" ("id") values ('global') on conflict ("id") do nothing`,
    `create table if not exists "parts_catalog_sitemap_refresh_state" (
       "vendor_key" text primary key,
       "refresh_started_at" timestamptz,
       "last_completed_at" timestamptz
     )`,
    // Sitemap URLs the crawl has stopped retrying. The pending set is "sitemap
    // URLs minus indexed URLs", so a URL that never yields a product row would
    // otherwise be re-fetched on every slice forever: the supplier could never
    // converge, and the crawler would keep asking a host for a page it has already
    // declined to serve as a product. Recording the refusal is what makes the
    // first pass provably finite.
    `create table if not exists "parts_catalog_crawl_skips" ("vendor_key" text not null, "product_url" text not null, "reason" text not null, "attempts" integer not null default 1, "updated_at" timestamptz not null default now(), primary key ("vendor_key", "product_url"))`,
    `create table if not exists "parts_inventory" (
       "part_id" text not null references "parts_catalog_items"("id") on delete cascade,
       "team_id" text not null default 'default',
       "quantity_owned" integer not null default 0 check ("quantity_owned" >= 0),
       "storage_location" text,
       "inventory_notes" text,
       "unit_cost" numeric(10,2),
       "cost_currency" text,
       "updated_at" timestamptz not null default now(),
       primary key ("part_id", "team_id")
     )`,
    `alter table "parts_inventory" add column if not exists "storage_location" text`,
    `alter table "parts_inventory" add column if not exists "inventory_notes" text`,
    `do $parts_inventory_details$ begin
       if not exists (select 1 from pg_constraint where conname = 'parts_inventory_storage_location_valid') then
         alter table "parts_inventory" add constraint "parts_inventory_storage_location_valid"
           check ("storage_location" is null or length("storage_location") <= 120);
       end if;
       if not exists (select 1 from pg_constraint where conname = 'parts_inventory_notes_valid') then
         alter table "parts_inventory" add constraint "parts_inventory_notes_valid"
           check ("inventory_notes" is null or length("inventory_notes") <= 2000);
       end if;
     end $parts_inventory_details$`,
    `create table if not exists "parts_robots" ("id" text primary key, "name" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `alter table "parts_robots" add column if not exists "preview_object_path" text`,
    `alter table "parts_robots" add column if not exists "preview_file_name" text`,
    `do $robots_name$ begin
       if not exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'parts_robots_name_unique') then
         if not exists (select 1 from "parts_robots" group by lower(name) having count(*) > 1) then
           create unique index parts_robots_name_unique on "parts_robots" (lower(name));
         end if;
       end if;
     end $robots_name$`,
    `alter table "parts_robots" add column if not exists "preview_content_type" text`,
    `do $robot_preview$ begin
       if not exists (select 1 from pg_constraint where conname = 'parts_robots_preview_metadata_valid') then
         alter table "parts_robots" add constraint "parts_robots_preview_metadata_valid"
           check (("preview_object_path" is null and "preview_file_name" is null and "preview_content_type" is null)
             or ("preview_object_path" ~ '^/objects/[A-Za-z0-9-]{8,128}$'
               and "preview_file_name" is not null and "preview_content_type" is not null
               and length("preview_file_name") between 1 and 255
               and length("preview_content_type") between 1 and 100));
       end if;
     end $robot_preview$`,
    `create unique index if not exists "parts_robots_normalized_name_unique" on "parts_robots" (lower("name"))`,
    `create table if not exists "parts_robot_allocations" ("id" text primary key, "robot_id" text not null references "parts_robots"("id") on delete cascade, "part_id" text not null references "parts_catalog_items"("id") on delete cascade, "quantity" integer not null check ("quantity" > 0), "updated_at" timestamptz not null default now())`,
    `create unique index if not exists "parts_robot_allocations_robot_part_unique" on "parts_robot_allocations" ("robot_id", "part_id")`,
    `create table if not exists "parts_supplier_price_snapshots" (
       "id" text primary key,
       "part_id" text not null references "parts_catalog_items"("id") on delete cascade,
        "team_id" text not null default 'default',
       "unit_price" numeric(10,2) not null check ("unit_price" >= 0 and "unit_price" <= 99999999.99),
       "currency" text not null check ("currency" ~ '^[A-Z]{3}$'),
       "source_url" text not null check (length("source_url") between 1 and 2000),
       "captured_at" timestamptz not null default now(),
       "is_starting_at" boolean not null default false
     )`,
    `create index if not exists "parts_price_snapshots_part_captured_idx" on "parts_supplier_price_snapshots" ("part_id", "captured_at" desc)`,
    `create table if not exists "workspace_settings" (
       "id" integer primary key default 1 check ("id" = 1),
       "visibility" jsonb not null default '{"interview":["coordinator"],"chat":["coordinator","treasurer","interviewer"],"parts":["coordinator","treasurer","interviewer"],"cad":["coordinator"]}'::jsonb,
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "cad_bots" (
       "id" text primary key,
       "name" text not null check (length("name") between 1 and 120),
       "notes" text,
       "icon" text not null default 'boxes',
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create unique index if not exists "cad_bots_normalized_name_unique" on "cad_bots" (lower("name"))`,
    `create table if not exists "cad_icon_settings" (
       "team_id" text primary key,
       "enabled_icons" jsonb not null default '["boxes","box","bot","cog","wrench","cpu","rocket","lightbulb","component","drill","circle-dot","folder-tree"]'::jsonb,
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "cad_folders" (
       "id" text primary key,
       "bot_id" text not null references "cad_bots"("id") on delete cascade,
       "parent_id" text references "cad_folders"("id") on delete cascade,
       "name" text not null check (length("name") between 1 and 120),
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    // COALESCE lets a NULL parent (top level) take part in the unique index, so
    // two sibling folders can never end up with the same name.
    `create unique index if not exists "cad_folders_sibling_name_unique" on "cad_folders" ("bot_id", coalesce("parent_id", ''), lower("name"))`,
    `create index if not exists "cad_folders_parent_idx" on "cad_folders" ("bot_id", "parent_id")`,
    `create table if not exists "cad_models" (
       "id" text primary key,
       "name" text not null check (length("name") between 1 and 255),
       "file_name" text not null check (length("file_name") between 1 and 255),
       "content_type" text not null,
       "object_path" text not null check ("object_path" ~ '^/objects/[A-Za-z0-9/-]{8,160}$'),
       "size_bytes" integer not null default 0 check ("size_bytes" >= 0),
       "bot_id" text references "cad_bots"("id") on delete set null,
       "folder_id" text references "cad_folders"("id") on delete set null,
       "notes" text,
       "uploaded_by" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "cad_models_folder_idx" on "cad_models" ("bot_id", "folder_id")`,
    `create table if not exists "code_projects" (
       "id" text primary key,
       "name" text not null check (length("name") between 1 and 120),
       "sdk_version" text not null default 'v12.0',
       "git_config" jsonb not null default '{}'::jsonb,
       "created_by" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create unique index if not exists "code_projects_normalized_name_unique" on "code_projects" (lower("name"))`,
    `create table if not exists "code_files" (
       "id" text primary key,
       "project_id" text not null references "code_projects"("id") on delete cascade,
       "path" text not null check (length("path") between 1 and 255),
       "content" text not null default '' check (octet_length("content") <= 500000),
       "updated_by" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create unique index if not exists "code_files_project_path_unique" on "code_files" ("project_id", "path")`,
    `create index if not exists "code_files_project_idx" on "code_files" ("project_id")`,
    `create table if not exists "code_revisions" (
       "id" text primary key,
       "project_id" text not null references "code_projects"("id") on delete cascade,
       "message" text not null,
       "author" text,
       "snapshot" jsonb not null,
       "created_at" timestamptz not null default now()
     )`,
    `create index if not exists "code_revisions_project_idx" on "code_revisions" ("project_id", "created_at")`,
    `create table if not exists "code_presence" (
       "id" text primary key,
       "project_id" text not null references "code_projects"("id") on delete cascade,
       "file_id" text,
       "display_name" text not null,
       "color" text not null default '#f8c84a',
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "code_presence_project_idx" on "code_presence" ("project_id", "updated_at")`,
    // Multi-team migration: every tenant table carries a nullable team_id
    // (NULL = legacy row of the default team); the teams table holds each
    // team's access-code hash. All statements are idempotent.
    `create table if not exists "teams" ("id" text primary key, "name" text not null, "normalized_name" text not null unique, "code_hash" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create unique index if not exists "teams_normalized_name_unique" on "teams" ("normalized_name")`,
    `create table if not exists "team_roles" (
       "id" text primary key,
       "team_id" text not null,
       "name" text not null check (length("name") between 1 and 60),
       "permissions" jsonb not null default '[]'::jsonb,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create unique index if not exists "team_roles_name_unique" on "team_roles" ("team_id", lower("name"))`,
    `create index if not exists "team_roles_team_idx" on "team_roles" ("team_id")`,
    `alter table "teams" add column if not exists "logo_path" text`,
    `alter table "teams" add column if not exists "primary_color" text`,
    `alter table "teams" add column if not exists "background_path" text`,
    `alter table "teams" add column if not exists "background_mode" text`,
    `alter table "teams" add column if not exists "background_overlay" integer not null default 35`,
    `alter table "teams" add column if not exists "background_audience" text not null default 'everyone'`,
    `alter table "teams" add column if not exists "background_member_ids" jsonb not null default '[]'::jsonb`,
    `alter table "teams" add column if not exists "background_paths" jsonb not null default '[]'::jsonb`,
    `alter table "teams" add column if not exists "background_rotation_seconds" integer not null default 0`,
    // Fold the legacy single background into the multi-background array.
    // Runs on every boot but only touches rows never folded (empty array).
    `update "teams" set "background_paths" = to_jsonb(array["background_path"]) where "background_path" is not null and "background_paths" = '[]'::jsonb`,
    `do $teams_background_paths$ begin
       if not exists (select 1 from pg_constraint where conname = 'teams_background_paths_valid') then
         alter table "teams" add constraint "teams_background_paths_valid"
           check (jsonb_typeof("background_paths") = 'array' and jsonb_array_length("background_paths") <= 10);
       end if;
       if not exists (select 1 from pg_constraint where conname = 'teams_background_rotation_valid') then
         alter table "teams" add constraint "teams_background_rotation_valid"
           check ("background_rotation_seconds" between 0 and 86400);
       end if;
     end $teams_background_paths$`,
    `alter table "teams" add column if not exists "default_theme" text`,
    `alter table "teams" add column if not exists "theme_policy" text not null default 'recommended'`,
    `alter table "applicants" add column if not exists "team_id" text`,
    `alter table "application_imports" add column if not exists "team_id" text`,
    `alter table "assistant_conversations" add column if not exists "team_id" text`,
    `alter table "assistant_messages" add column if not exists "team_id" text`,
    `alter table "broadcasts" add column if not exists "team_id" text`,
    `alter table "broadcasts" add column if not exists "target_user_id" text not null default ''`,
    `alter table "cad_bots" add column if not exists "team_id" text`,
    `alter table "cad_bots" add column if not exists "icon" text not null default 'boxes'`,
    `alter table "cad_folders" add column if not exists "team_id" text`,
    `alter table "cad_models" add column if not exists "team_id" text`,
    `alter table "chat_custom_emojis" add column if not exists "team_id" text`,
    `alter table "chat_message_reactions" add column if not exists "team_id" text`,
    `alter table "chat_poll_votes" add column if not exists "team_id" text`,
    `alter table "chat_polls" add column if not exists "team_id" text`,
    `alter table "chat_settings" add column if not exists "team_id" text`,
    `alter table "chunked_uploads" add column if not exists "team_id" text`,
    `alter table "code_files" add column if not exists "team_id" text`,
    `alter table "code_presence" add column if not exists "team_id" text`,
    `alter table "code_projects" add column if not exists "team_id" text`,
    `alter table "code_revisions" add column if not exists "team_id" text`,
    `alter table "dashboard_charts" add column if not exists "team_id" text`,
    `alter table "data_snapshots" add column if not exists "team_id" text`,
    `alter table "display_settings" add column if not exists "team_id" text`,
    `alter table "interview_chat_messages" add column if not exists "team_id" text`,
    `alter table "interview_queue" add column if not exists "team_id" text`,
    `alter table "interview_whiteboards" add column if not exists "team_id" text`,
    `alter table "interviewer_accounts" add column if not exists "team_id" text`,
    `alter table "interviewer_accounts" add column if not exists "custom_role_id" text`,
    `alter table "page_visits" add column if not exists "team_id" text`,
    `alter table "page_visits" add column if not exists "account_id" text not null default ''`,
    `alter table "parts_catalog_items" add column if not exists "team_id" text`,
    `alter table "parts_inventory" add column if not exists "team_id" text`,
    `alter table "parts_robots" add column if not exists "team_id" text`,
    `alter table "parts_supplier_sync_states" add column if not exists "team_id" text`,
    `alter table "parts_supplier_price_snapshots" add column if not exists "team_id" text`,
    `alter table "presence_heartbeats" add column if not exists "team_id" text`,
    `alter table "presence_heartbeats" add column if not exists "account_id" text not null default ''`,
    `alter table "seating_settings" add column if not exists "team_id" text`,
    `alter table "workspace_settings" add column if not exists "team_id" text`,
    `alter table "parts_inventory" add column if not exists "unit_cost" numeric(10,2)`,
    `alter table "parts_inventory" add column if not exists "cost_currency" text`,
    `update "parts_catalog_items" set "team_id" = 'default'
      where "is_manual" = true and "team_id" is null`,
    `update "parts_inventory" i
       set "team_id" = coalesce(c."team_id", 'default')
      from "parts_catalog_items" c
      where c."id" = i."part_id" and i."team_id" is null`,
    `update "parts_inventory" set "team_id" = 'default' where "team_id" is null`,
    `alter table "parts_inventory" alter column "team_id" set default 'default'`,
    `alter table "parts_inventory" alter column "team_id" set not null`,
    `do $parts_inventory_primary_key$
     declare primary_key_name text;
     begin
       select conname into primary_key_name
         from pg_constraint
        where conrelid = 'parts_inventory'::regclass and contype = 'p';
       if primary_key_name is not null
          and pg_get_constraintdef((select oid from pg_constraint where conname = primary_key_name and conrelid = 'parts_inventory'::regclass)) <> 'PRIMARY KEY (part_id, team_id)' then
         execute format('alter table parts_inventory drop constraint %I', primary_key_name);
         primary_key_name := null;
       end if;
       if primary_key_name is null then
         alter table parts_inventory add constraint parts_inventory_pkey primary key ("part_id", "team_id");
       end if;
     end $parts_inventory_primary_key$`,
    `update "parts_inventory" i
       set "unit_cost" = c."unit_cost", "cost_currency" = c."cost_currency"
      from "parts_catalog_items" c
      where c."id" = i."part_id"
        and i."team_id" = coalesce(c."team_id", 'default')
        and i."unit_cost" is null and c."unit_cost" is not null`,
    `insert into "parts_inventory"
       ("part_id", "team_id", "quantity_owned", "unit_cost", "cost_currency")
     select c."id", coalesce(c."team_id", 'default'), 0, c."unit_cost", c."cost_currency"
       from "parts_catalog_items" c
      where c."unit_cost" is not null
     on conflict ("part_id", "team_id") do update set
       "unit_cost" = coalesce("parts_inventory"."unit_cost", excluded."unit_cost"),
       "cost_currency" = coalesce("parts_inventory"."cost_currency", excluded."cost_currency")`,
    `update "parts_catalog_items" set "unit_cost" = null, "cost_currency" = null
      where "unit_cost" is not null or "cost_currency" is not null`,
    `update "parts_supplier_price_snapshots" s
       set "team_id" = coalesce(c."team_id", 'default')
      from "parts_catalog_items" c
      where c."id" = s."part_id" and s."team_id" is null`,
    `update "parts_supplier_price_snapshots" set "team_id" = 'default' where "team_id" is null`,
    `alter table "parts_supplier_price_snapshots" alter column "team_id" set default 'default'`,
    `alter table "parts_supplier_price_snapshots" alter column "team_id" set not null`,
    `do $parts_catalog_unique_indexes$
     begin
       if exists (
         select 1 from pg_indexes
          where schemaname = 'public'
            and indexname = 'parts_catalog_vendor_external_key_unique'
            and indexdef not like '% WHERE %'
       ) then
         drop index public.parts_catalog_vendor_external_key_unique;
       end if;
     end $parts_catalog_unique_indexes$`,
    `create unique index if not exists "parts_catalog_vendor_external_key_unique"
       on "parts_catalog_items" ("vendor_key", "external_key")
       where "team_id" is null and "is_manual" = false`,
    `create unique index if not exists "parts_catalog_team_vendor_external_key_unique"
       on "parts_catalog_items" ("team_id", "vendor_key", "external_key")
       where "team_id" is not null`,
    `do $parts_inventory_saved_cost$
     begin
       if not exists (
         select 1 from pg_constraint
          where conname = 'parts_inventory_saved_cost_valid'
            and conrelid = 'parts_inventory'::regclass
       ) then
         alter table "parts_inventory" add constraint "parts_inventory_saved_cost_valid"
           check (("unit_cost" is null and "cost_currency" is null)
             or ("unit_cost" >= 0 and "unit_cost" <= 99999999.99
               and "cost_currency" is not null and "cost_currency" ~ '^[A-Z]{3}$'));
       end if;
     end $parts_inventory_saved_cost$`,
    // Feature requests inbox for the site owner (Ishaan Bansal): every
    // team's requests land here. is_site_owner is set once by the migration
    // below; all statements idempotent.
    `create table if not exists "cad_preview_jobs" ("id" text primary key, "team_id" text, "object_path" text not null, "format" text not null, "status" text not null default 'preparing', "preview_id" text, "error" text, "manifest" jsonb, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create table if not exists "ingested_emails" ("id" text primary key, "team_id" text, "mailbox" text not null, "message_id" text not null, "sender" text not null default '', "subject" text not null default '', "posted_message_id" text, "received_at" timestamptz, "ingested_at" timestamptz not null default now())`,
    `create unique index if not exists "ingested_emails_mailbox_message_unique" on "ingested_emails" ("mailbox", "message_id")`,
    `create table if not exists "maildrop_inboxes" ("team_id" text primary key, "mailbox" text not null unique, "enabled" boolean not null default false, "allowed_senders" jsonb not null default '[]'::jsonb check (jsonb_typeof("allowed_senders") = 'array'), "updated_at" timestamptz not null default now())`,
    `alter table "maildrop_inboxes" add column if not exists "encrypted_api_key" text`,
    `create unique index if not exists "maildrop_inboxes_mailbox_unique" on "maildrop_inboxes" ("mailbox")`,
    `create table if not exists "feature_requests" ("id" text primary key, "team_id" text, "author_id" text, "author_name" text not null, "message" text not null, "status" text not null default 'open', "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    // Short links for Settings → Operations (/t/<alias>). Aliases are unique
    // across the whole deployment because the public redirect has no team
    // context; team_id scopes management to the creating team.
    `create table if not exists "tiny_urls" ("id" text primary key, "team_id" text, "alias" text not null, "target_url" text not null, "created_by" text, "click_count" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create unique index if not exists "tiny_urls_alias_unique" on "tiny_urls" ("alias")`,
    `create index if not exists "tiny_urls_team_created_idx" on "tiny_urls" ("team_id", "created_at")`,
    `alter table "interviewer_accounts" add column if not exists "is_site_owner" boolean not null default false`,
    `update "interviewer_accounts" set "is_site_owner" = true, "updated_at" = now() where "is_site_owner" = false and "normalized_name" in ('ishaan bansal', 'ishaan') and ("team_id" is null or "team_id" = 'default')`,
    `alter table "applicants" add column if not exists "photo_thumb_url" text`,
    `alter table "chunked_uploads" add column if not exists "storage_instance" text`,
    // Core tables below predate the boot-DDL array on the primary (created
    // via drizzle-kit push), but a FRESH secondary boots from this array
    // alone — so every table needs a CREATE here. All idempotent.
    `create table if not exists "applicants" ("id" text primary key, "team_id" text, "name" text not null, "grade" text not null default 'Unknown', "age" integer, "gender" text, "email" text, "photo_url" text, "photo_thumb_url" text, "transcript" text, "attachments" text, "ai_score" integer not null default -1, "ai_recommendation" text not null default 'Review', "ai_summary" text not null default '', "ai_strengths" text not null default '', "ai_concerns" text not null default '', "robotics_experience" text not null default '', "commit_10_hours" text not null default 'Unclear', "parent_volunteer" text not null default 'Unclear', "interview_status" text not null default 'queued', "interviewer" text not null default '', "interview_decision" text not null default 'Undecided', "callback_requested" boolean not null default false, "flagged" boolean not null default false, "attendance" text not null default 'unmarked', "late_arrival_time" text, "makeup_date" text, "attendance_excused" boolean, "seat_row" integer, "seat_col" integer, "category" text not null default 'Unsorted', "rank" integer not null default 0, "notes" text not null default '', "queue_position" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create table if not exists "interview_queue" ("id" integer primary key default 1, "team_id" text, "interviewer_labels" text not null default '["Interviewer 1","Interviewer 2"]', "updated_at" timestamptz not null default now())`,
    // The id used to default to the constant 1, so every new team's queue row
    // collided with the default team's id=1 and onConflictDoNothing silently
    // dropped it — leaving new teams without settings and their login roster
    // empty (collaboration editors then reconnect forever). Give id a real
    // sequence so each team gets its own row. Idempotent and data-preserving.
    `do $q$
     begin
       if not exists (select 1 from pg_class where relname = 'interview_queue_id_seq' and relkind = 'S') then
         execute 'create sequence interview_queue_id_seq';
         perform setval('interview_queue_id_seq', coalesce((select max(id) from "interview_queue"), 1));
       end if;
       execute 'alter table "interview_queue" alter column "id" set default nextval(''interview_queue_id_seq'')';
     end $q$`,
    `create table if not exists "interview_chat_messages" ("id" text primary key, "team_id" text, "author" text not null, "message" text not null, "conversation_scope" text not null default 'shared', "conversation_peer" text, "activities" text not null default '[]', "parent_message_id" text, "pinned_at" timestamptz, "edited_at" timestamptz, "deleted_at" timestamptz, "ghosted_at" timestamptz, "ghosted_by" text, "created_at" timestamptz not null default now())`,
    `create table if not exists "personal_notepad" ("account_id" text primary key references "interviewer_accounts"("id") on delete cascade, "team_id" text not null, "content" text not null default '<p></p>', "updated_at" timestamptz not null default now())`,
    `create table if not exists "application_imports" ("id" text primary key, "team_id" text, "object_path" text not null, "file_name" text not null, "row_count" integer not null, "imported_count" integer not null default 0, "skipped_count" integer not null default 0, "delimiter" text not null default ',', "warnings" text not null default '[]', "diff_summary" text not null default '{}', "created_at" timestamptz not null default now())`,
    `create table if not exists "assistant_conversations" ("id" text primary key, "team_id" text, "title" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `alter table "assistant_conversations" add column if not exists "owner_id" text`,
    `create table if not exists "assistant_conversation_shares" (
       "conversation_id" text primary key references "assistant_conversations"("id") on delete cascade,
       "token" text not null unique,
       "created_by_account_id" text not null,
       "created_at" timestamptz not null default now()
     )`,
    `create table if not exists "assistant_messages" ("id" text primary key, "team_id" text, "conversation_id" text, "question" text not null, "answer" text not null, "applicant_ids" text not null default '[]', "activities" text not null default '[]', "created_at" timestamptz not null default now())`,
    `create index if not exists assistant_messages_team_conversation_idx on assistant_messages (team_id, conversation_id)`,
    `create table if not exists "assistant_prompt_runs" (
       "id" text primary key,
       "team_id" text not null,
       "conversation_id" text not null,
       "owner_id" text,
       "account_id" text not null,
       "prompt" text not null,
       "payload" jsonb not null,
       "status" text not null check ("status" in ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
       "answer" text,
       "error" text,
       "activities" text not null default '[]',
       "cancel_requested" boolean not null default false,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "assistant_usage_prompts" (
       "id" text primary key,
       "team_id" text not null,
       "account_id" text not null,
       "source" text not null default 'interactive',
       "status" text not null default 'running' check ("status" in ('running', 'completed', 'failed', 'cancelled')),
       "created_at" timestamptz not null default now(),
       "finished_at" timestamptz
     )`,
    `create index if not exists "assistant_usage_prompts_team_created_idx" on "assistant_usage_prompts" ("team_id", "created_at")`,
    `create index if not exists "assistant_usage_prompts_team_account_created_idx" on "assistant_usage_prompts" ("team_id", "account_id", "created_at")`,
    `create table if not exists "assistant_usage_requests" (
       "id" text primary key,
       "prompt_id" text not null references "assistant_usage_prompts"("id") on delete cascade,
       "team_id" text not null,
       "account_id" text not null,
       "model" text not null,
       "status" text not null default 'running' check ("status" in ('running', 'succeeded', 'failed', 'cancelled')),
       "input_tokens" integer,
       "output_tokens" integer,
       "total_tokens" integer,
       "usage_reported" boolean not null default false,
       "started_at" timestamptz not null default now(),
       "finished_at" timestamptz
     )`,
    `create index if not exists "assistant_usage_requests_team_started_idx" on "assistant_usage_requests" ("team_id", "started_at")`,
    `create index if not exists "assistant_usage_requests_team_prompt_idx" on "assistant_usage_requests" ("team_id", "prompt_id")`,
    `create table if not exists "assistant_usage_tools" (
       "id" text primary key,
       "prompt_id" text not null references "assistant_usage_prompts"("id") on delete cascade,
       "team_id" text not null,
       "account_id" text not null,
       "tool_name" text not null,
       "invoked_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_usage_tools_team_invoked_idx" on "assistant_usage_tools" ("team_id", "invoked_at")`,
    `create index if not exists "assistant_usage_tools_team_account_invoked_idx" on "assistant_usage_tools" ("team_id", "account_id", "invoked_at")`,
    `create table if not exists "assistant_tool_policies" (
       "team_id" text primary key,
       "team_disabled_tools" jsonb not null default '[]'::jsonb check (jsonb_typeof("team_disabled_tools") = 'array'),
       "role_disabled_tools" jsonb not null default '{}'::jsonb check (jsonb_typeof("role_disabled_tools") = 'object'),
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "assistant_integration_policies" (
       "team_id" text primary key,
       "blocked_mcp_servers" jsonb not null default '[]'::jsonb check (jsonb_typeof("blocked_mcp_servers") = 'array'),
       "blocked_github_repositories" jsonb not null default '[]'::jsonb check (jsonb_typeof("blocked_github_repositories") = 'array'),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_prompt_runs_conversation_created_idx" on "assistant_prompt_runs" ("team_id", "conversation_id", "created_at")`,
    `create unique index if not exists "assistant_prompt_runs_one_running_per_conversation" on "assistant_prompt_runs" ("team_id", "conversation_id") where "status" = 'running'`,
    `create table if not exists "assistant_skills" (
       "id" text primary key,
       "team_id" text not null,
       "name" text not null check (length("name") between 1 and 80),
       "description" text not null check (length("description") between 1 and 500),
       "instructions" text not null check (length("instructions") between 1 and 8000),
       "actions" jsonb not null default '[]'::jsonb check (jsonb_typeof("actions") = 'array'),
       "enabled" boolean not null default true,
       "github_repository_url" text,
       "created_by_account_id" text,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create table if not exists "assistant_scheduled_tasks" (
       "id" text primary key,
       "team_id" text not null,
       "owner_id" text not null,
       "prompt" text not null check (length("prompt") between 1 and 8000),
       "status" text not null default 'draft' check ("status" in ('draft', 'active', 'paused', 'cancelled')),
       "recurrence" jsonb not null,
       "time_zone" text not null,
       "destination_channel" text,
       "activation_code" text,
       "allowed_tools" jsonb not null default '[]'::jsonb,
       "disabled_tools" jsonb not null default '[]'::jsonb,
       "next_run_at" timestamptz,
       "last_run_at" timestamptz,
       "last_error" text,
       "claimed_until" timestamptz,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_scheduled_tasks_due_idx" on "assistant_scheduled_tasks" ("status", "next_run_at")`,
    `create index if not exists "assistant_scheduled_tasks_owner_idx" on "assistant_scheduled_tasks" ("team_id", "owner_id", "created_at")`,
    `create table if not exists "assistant_scheduled_task_runs" (
       "id" text primary key,
       "task_id" text not null references "assistant_scheduled_tasks"("id") on delete cascade,
       "team_id" text not null,
       "owner_id" text not null,
       "idempotency_key" text not null,
       "scheduled_for" timestamptz not null,
       "status" text not null check ("status" in ('running', 'succeeded', 'failed', 'interrupted', 'cancelled')),
       "attempt" integer not null default 1,
       "started_at" timestamptz,
       "finished_at" timestamptz,
       "result" text,
       "error" text,
       "created_at" timestamptz not null default now()
     )`,
    `create unique index if not exists "assistant_scheduled_task_runs_idempotency_unique" on "assistant_scheduled_task_runs" ("idempotency_key")`,
    `create index if not exists "assistant_scheduled_task_runs_task_created_idx" on "assistant_scheduled_task_runs" ("team_id", "task_id", "created_at")`,
    // Schedulers reclaim stale runs by (status, started_at) every 15s and the
    // job dispatcher scans queued runs by (status, updated_at) every 1.5s.
    // Without these indexes every poll is a full table scan — with one user
    // online that alone drove millions of scans and 100% disk I/O.
    `create index if not exists "assistant_scheduled_task_runs_status_started_idx" on "assistant_scheduled_task_runs" ("status", "started_at")`,
    `create index if not exists "assistant_prompt_runs_status_updated_idx" on "assistant_prompt_runs" ("status", "updated_at")`,
    `create index if not exists "assistant_builder_runs_status_updated_idx" on "assistant_builder_runs" ("status", "updated_at")`,
    `alter table "assistant_skills" add column if not exists "github_repository_url" text`,
    `alter table "assistant_skills" add column if not exists "created_by_account_id" text`,
    `create unique index if not exists "assistant_skills_team_name_unique" on "assistant_skills" ("team_id", lower("name"))`,
    `create index if not exists "assistant_skills_team_enabled_idx" on "assistant_skills" ("team_id", "enabled")`,
    `create table if not exists "assistant_team_memories" (
       "id" text primary key,
       "team_id" text not null,
       "title" text not null check (length("title") between 1 and 80),
       "content" text not null check (length("content") between 1 and 1200),
       "created_by" text not null,
       "updated_by" text not null,
       "created_at" timestamptz not null default now(),
       "updated_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_team_memories_team_updated_idx"
       on "assistant_team_memories" ("team_id", "updated_at" desc)`,
    `create table if not exists "assistant_team_memory_audit" (
       "id" text primary key,
       "team_id" text not null,
       "memory_id" text not null,
       "action" text not null check ("action" in ('created', 'updated', 'deleted')),
       "actor_id" text not null,
       "actor_name" text not null,
       "created_at" timestamptz not null default now()
     )`,
    `create index if not exists "assistant_team_memory_audit_team_created_idx"
       on "assistant_team_memory_audit" ("team_id", "created_at" desc)`,
    `create index if not exists "assistant_team_memory_audit_memory_idx"
       on "assistant_team_memory_audit" ("team_id", "memory_id", "created_at" desc)`,
    `create or replace function "assistant_team_memory_audit_immutable"()
       returns trigger language plpgsql as $audit$
       begin
         raise exception 'assistant team memory audit is append-only';
       end;
       $audit$`,
    `do $audit_trigger$
       begin
         if not exists (
           select 1 from pg_trigger
            where tgname = 'assistant_team_memory_audit_no_mutation'
              and tgrelid = '"assistant_team_memory_audit"'::regclass
              and not tgisinternal
         ) then
           execute 'create trigger assistant_team_memory_audit_no_mutation
                    before update or delete on assistant_team_memory_audit
                    for each row execute function assistant_team_memory_audit_immutable()';
         end if;
       end;
     $audit_trigger$`,
    `create table if not exists "onshape_mcp_connections" ("account_id" text primary key references "interviewer_accounts"("id") on delete cascade, "team_id" text not null, "client_id" text not null, "access_token" jsonb not null, "refresh_token" jsonb, "expires_at" timestamptz not null, "scopes" text not null default '', "updated_at" timestamptz not null default now())`,
    `create table if not exists "onshape_mcp_oauth_states" ("id" text primary key, "state_hash" text not null unique, "account_id" text not null references "interviewer_accounts"("id") on delete cascade, "team_id" text not null, "client_id" text not null, "redirect_uri" text not null, "code_verifier" jsonb not null, "return_origin" text not null, "created_at" timestamptz not null default now())`,
    `create index if not exists "onshape_mcp_oauth_states_created_idx" on "onshape_mcp_oauth_states" ("created_at")`,
    `create table if not exists "custom_mcp_connections" ("id" text primary key, "account_id" text not null references "interviewer_accounts"("id") on delete cascade, "team_id" text not null, "endpoint_url" text not null, "access_token" jsonb, "refresh_token" jsonb, "client_id" text, "token_endpoint" text, "expires_at" timestamptz, "updated_at" timestamptz not null default now())`,
    `alter table "custom_mcp_connections" add column if not exists "id" text`,
    `update "custom_mcp_connections" set "id" = gen_random_uuid()::text where "id" is null`,
    `alter table "custom_mcp_connections" alter column "id" set not null`,
    `do $custom_mcp_connection_key$
       begin
         if not exists (
           select 1 from pg_constraint
            where conrelid = '"custom_mcp_connections"'::regclass
              and contype = 'p'
              and pg_get_constraintdef(oid) = 'PRIMARY KEY (id)'
         ) then
           alter table "custom_mcp_connections" drop constraint if exists "custom_mcp_connections_pkey";
           alter table "custom_mcp_connections" add constraint "custom_mcp_connections_pkey" primary key ("id");
         end if;
       end
     $custom_mcp_connection_key$`,
    `alter table "custom_mcp_connections" add column if not exists "refresh_token" jsonb`,
    `alter table "custom_mcp_connections" add column if not exists "client_id" text`,
    `alter table "custom_mcp_connections" add column if not exists "token_endpoint" text`,
    `alter table "custom_mcp_connections" add column if not exists "expires_at" timestamptz`,
    `alter table "custom_mcp_connections" add column if not exists "api_key" jsonb`,
    `alter table "custom_mcp_connections" add column if not exists "api_key_header" text`,
    `alter table "custom_mcp_connections" add column if not exists "api_key_prefix" text`,
    `create unique index if not exists "custom_mcp_connections_account_team_endpoint_unique" on "custom_mcp_connections" ("account_id", "team_id", "endpoint_url")`,
    `create table if not exists "custom_mcp_oauth_states" ("id" text primary key, "connection_id" text, "state_hash" text not null unique, "account_id" text not null references "interviewer_accounts"("id") on delete cascade, "team_id" text not null, "endpoint_url" text not null, "resource_uri" text not null, "client_id" text not null, "token_endpoint" text not null, "authorization_endpoint" text not null, "redirect_uri" text not null, "code_verifier" jsonb not null, "created_at" timestamptz not null default now())`,
    `alter table "custom_mcp_oauth_states" add column if not exists "resource_uri" text not null default ''`,
    `alter table "custom_mcp_oauth_states" add column if not exists "connection_id" text`,
    `create table if not exists "broadcasts" ("id" text primary key, "team_id" text, "message" text not null, "kind" text not null default 'message', "target_ip" text not null default '', "target_user_id" text not null default '', "created_by" text not null default '', "created_at" timestamptz not null default now(), "expires_at" timestamptz not null default now())`,
    `create table if not exists "broadcast_acks" ("broadcast_id" text not null, "session_hash" text not null, "acked_at" timestamptz not null default now())`,
    // One ack per (broadcast, session). Acks were written without a unique
    // constraint, so every poll inserted another row; the "my broadcasts"
    // join then returned the same broadcast once per accumulated row. Drop
    // the duplicates before the index can be created.
    `delete from "broadcast_acks" a using "broadcast_acks" b where a.ctid > b.ctid and a."broadcast_id" = b."broadcast_id" and a."session_hash" = b."session_hash"`,
    `create unique index if not exists "broadcast_acks_broadcast_session_unique" on "broadcast_acks" ("broadcast_id", "session_hash")`,
    `create table if not exists "dashboard_charts" ("id" text primary key, "team_id" text, "owner_id" text, "source" text not null, "chart" text not null, "x_axis" text, "y_axis" text, "position" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create table if not exists "data_snapshots" ("id" text primary key, "team_id" text, "label" text not null, "created_by" text not null default 'coordinator', "applicant_count" integer not null default 0, "payload" text not null, "created_at" timestamptz not null default now())`,
    `create table if not exists "display_settings" ("id" integer primary key default 1, "team_id" text, "custom_headline" text, "custom_subheadline" text, "show_names" boolean not null default true, "announce" boolean not null default true, "updated_at" timestamptz not null default now())`,
    `create table if not exists "page_visits" ("id" text primary key, "team_id" text, "session_hash" text not null, "ip" text not null default '', "account_id" text not null default '', "page" text not null default '', "entered_at" timestamptz not null default now(), "exited_at" timestamptz)`,
    `create table if not exists "workspace_usage_visits" (
       "id" text primary key,
       "team_id" text not null,
       "session_hash" text not null,
       "workspace_key" text not null,
       "custom_workspace_id" text,
       "entered_at" timestamptz not null default now(),
       "exited_at" timestamptz,
       "last_heartbeat_at" timestamptz not null default now(),
       "is_foreground" boolean not null default false,
       "active_seconds" integer not null default 0 check ("active_seconds" >= 0)
     )`,
    `create index if not exists "workspace_usage_visits_team_entered_idx" on "workspace_usage_visits" ("team_id", "entered_at")`,
    `create index if not exists "workspace_usage_visits_session_open_idx" on "workspace_usage_visits" ("session_hash", "exited_at")`,
    `create unique index if not exists "workspace_usage_visits_one_open_session_idx" on "workspace_usage_visits" ("session_hash") where "exited_at" is null`,
    `create table if not exists "workspace_usage_activity" (
       "id" text primary key,
       "team_id" text not null,
       "session_hash" text not null,
       "workspace_key" text not null,
       "custom_workspace_id" text,
       "activity_date" date not null,
       "active_seconds" integer not null check ("active_seconds" > 0)
     )`,
    `create index if not exists "workspace_usage_activity_team_date_idx" on "workspace_usage_activity" ("team_id", "activity_date")`,
    `create table if not exists "presence_heartbeats" ("session_hash" text primary key, "team_id" text, "ip" text not null default 'unknown', "account_id" text not null default '', "user_agent" text not null default '', "city" text not null default '', "region" text not null default '', "country" text not null default '', "page" text not null default '', "notify_permission" text not null default '', "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now())`,
    `create table if not exists "revoked_sessions" ("token_hash" text primary key, "expires_at" timestamptz not null)`,
    `create table if not exists "seating_settings" ("id" integer primary key default 1, "team_id" text, "rows" integer not null default 4, "cols" integer not null default 6, "updated_at" timestamptz not null default now())`,
    `create table if not exists "parts_supplier_sync_states" ("vendor_key" text primary key, "status" text not null, "checked_at" timestamptz not null, "item_count" integer not null, "source" text not null, "message" text not null, constraint "parts_supplier_sync_states_valid_result" check ("status" in ('synced', 'search_only', 'unavailable', 'incomplete') and "item_count" >= 0))`,
    `alter table "parts_supplier_sync_states" add column if not exists "remaining_pages" integer`,
    `alter table "parts_supplier_sync_states" add column if not exists "estimated_seconds_remaining" integer`,
    ...chatRevisionMigration,
    ...privateTableRlsStatements,
  ].map(skipAppliedAddColumn).map(skipAppliedCreateTrigger).map(skipAppliedCreateIndex).map(withSchemaLockTimeout);
  let primaryReady = false;
  let primaryError: unknown;
  try {
    // Multi-pass, exactly like the secondary below: a fresh database hits
    // forward references (chat_message_reactions at line 409 references
    // interview_chat_messages, created much later), and a single pass aborts
    // the whole primary schema on the first one — leaving a brand-new primary
    // stuck at half a dozen tables with no error surfaced until both instances
    // fail. Retry until a pass makes no progress.
    let pendingPrimary = [...statements];
    let primaryConnectionError: unknown;
    let firstFailure: unknown;
    let consecutiveConnectionFailures = 0;
    let primaryApplied = 0;
    for (let pass = 0; pass < 6 && pendingPrimary.length > 0 && !primaryConnectionError; pass += 1) {
      const failed: string[] = [];
      for (const sql of pendingPrimary) {
        try {
          await withSchemaTimeout(pool.query(sql), "primary schema");
          // Do NOT call markInstanceSuccess here: a single successful DDL
          // statement resets the probe's failure count and can keep a saturated
          // instance marked healthy forever. Probes own health state.
          consecutiveConnectionFailures = 0;
          primaryApplied += 1;
          if (primaryApplied % 100 === 0) {
            logger.info({ instance: "primary", applied: primaryApplied, left: pendingPrimary.length }, "Schema statements applied");
          }
        } catch (err) {
          firstFailure ??= err;
          if (isDatabaseConnectionError(err)) {
            markInstanceFailure("primary", err);
            consecutiveConnectionFailures += 1;
            if (consecutiveConnectionFailures >= CONSECUTIVE_CONNECTION_FAILURE_LIMIT) {
              primaryConnectionError = err;
              break;
            }
          } else if (pass === 5) {
            logger.warn({ err, sql: sql.slice(0, 160) }, "Primary schema statement still failing");
          }
          failed.push(sql);
        }
      }
      if (primaryConnectionError) break;
      if (failed.length === pendingPrimary.length) break;
      pendingPrimary = failed;
    }
    if (primaryConnectionError) {
      primaryError = primaryConnectionError;
    } else if (pendingPrimary.length > 0) {
      // No progress at all means the database never answered a single
      // statement; keep that error so isDatabaseConnectionError() can classify it.
      primaryError = pendingPrimary.length === statements.length
        ? firstFailure
        : new Error(`${pendingPrimary.length} primary schema statements are still failing`);
      if (!(primaryError instanceof Error) || !primaryError.message) {
        primaryError = new Error(`${pendingPrimary.length} primary schema statements are still failing`);
      }
    } else {
      primaryReady = true;
      // Tables deferred to a later pass (forward FK references) never see the
      // RLS statements that sit above them in the list, because every pass runs
      // only what previously failed. Re-run the whole RLS phase once every table
      // exists, or chat_message_reactions/chat_polls/reads/votes stay readable
      // with the publishable key. All of it is idempotent DO blocks.
      try {
        for (const sql of privateTableRlsStatements) {
          await withSchemaTimeout(pool.query(withSchemaLockTimeout(sql)), "primary rls");
        }
      } catch (err) {
        primaryReady = false;
        primaryError = err;
        logger.error({ err }, "Primary RLS enforcement failed; treating primary as not ready");
      }
    }
  } catch (err) {
    primaryError = err;
  }

  // Second instance (new teams): same schema, so fresh teams boot with every
  // table. Multi-pass because FK references (e.g. chat_polls -> the newly
  // added interview_chat_messages) only resolve once their target exists.
  // Run it even when primary is unavailable so secondary teams can still boot.
  let secondaryReady = false;
  let secondaryError: unknown;
  if (hasSecondary()) {
    const secondary = secondaryPool();
    if (secondary) {
      let pending = [...statements];
      let secondaryConnectionError: unknown;
      let consecutiveSecondaryFailures = 0;
      let secondaryApplied = 0;
      for (let pass = 0; pass < 4 && pending.length > 0 && !secondaryConnectionError; pass += 1) {
        const failed: string[] = [];
        for (const sql of pending) {
          try {
            await withSchemaTimeout(secondary.query(sql), "secondary schema");
            // Health is owned by the probes; see the primary loop above.
            consecutiveSecondaryFailures = 0;
            secondaryApplied += 1;
            if (secondaryApplied % 100 === 0) {
              logger.info({ instance: "secondary", applied: secondaryApplied, left: pending.length }, "Schema statements applied");
            }
          } catch (err) {
            // A saturated or unreachable secondary answers every statement the
            // same way, so keep pushing through isolated refusals (the disk is
            // slow, not gone) and only hand back to the retry timer once
            // nothing at all gets through.
            if (isDatabaseConnectionError(err)) {
              markInstanceFailure("secondary", err);
              consecutiveSecondaryFailures += 1;
              if (consecutiveSecondaryFailures >= CONSECUTIVE_CONNECTION_FAILURE_LIMIT) {
                secondaryConnectionError = err;
                break;
              }
            }
            failed.push(sql);
          }
        }
        if (secondaryConnectionError) break;
        if (failed.length === pending.length) break;
        pending = failed;
      }
      if (secondaryConnectionError) {
        secondaryError = secondaryConnectionError;
        logger.warn({ err: secondaryConnectionError }, "Secondary database unreachable; schema pass aborted for retry");
      } else if (pending.length > 0) {
        secondaryError = new Error(`${pending.length} secondary schema statements are still failing`);
        logger.warn({ count: pending.length }, "Secondary schema statements still failing (non-fatal)");
      } else {
        // Same deferred-table gap as primary: re-run RLS after every table exists.
        try {
          for (const sql of privateTableRlsStatements) {
            await withSchemaTimeout(secondary.query(withSchemaLockTimeout(sql)), "secondary rls");
          }
          secondaryReady = true;
          logger.info("Secondary schema check passed");
        } catch (err) {
          secondaryError = err;
          logger.warn({ err }, "Secondary RLS enforcement failed; treating secondary as not ready");
        }
      }
    }
  }

  if (!primaryReady) {
    if (secondaryReady && isDatabaseConnectionError(primaryError)) {
      logger.warn({ err: primaryError }, "Primary database unavailable; continuing with secondary");
    } else {
      logger.error({ err: primaryError }, "Primary schema migration failed");
    }
  }

  if (!primaryReady && !secondaryReady) {
    throw new AggregateError(
      [primaryError, secondaryError].filter((error): error is Error => error instanceof Error),
      "Schema migration failed for both primary and secondary databases",
    );
  }

  if (primaryReady) {
    try {
      const owners = await pool.query(`select "display_name" from "interviewer_accounts" where "is_site_owner" = true`);
      logger.info({ owners: owners.rows.map((row) => row.display_name) }, "Site owner flag ensured");
    } catch (err) {
      logger.warn({ err }, "Site owner check failed (non-fatal)");
    }
  } else {
    logger.warn("Primary database is unavailable; starting with secondary-only database access");
  }

  // Tables must be in the supabase_realtime publication or the Supabase
  // relay subscribes to them forever without receiving a single event.
  // Idempotent and a no-op on plain Postgres; never block boot on it.
  if (primaryReady) {
    try {
      await ensureRealtimePublication();
    } catch (err) {
      logger.warn({ err }, "Could not add primary tables to supabase_realtime publication");
    }
  }
  if (secondaryReady) {
    const secondary = secondaryPool();
    if (secondary) {
      try {
        await ensureRealtimePublication(secondary);
      } catch (err) {
        logger.warn({ err }, "Could not add secondary tables to supabase_realtime publication");
      }
    }
  }

  if (primaryReady) {
    await removeTestAccounts();
  }

  const initializationInstance = activeTeamDatabaseInstance();
  const activeDatabaseReady = initializationInstance === "secondary" ? secondaryReady : primaryReady;
  if (activeDatabaseReady) {
    await runWithInstance(initializationInstance, async () => {
      const [queue] = await db.select().from(interviewQueueTable).limit(1);
      try {
        const labels = JSON.parse(queue?.interviewerLabels ?? '["Interviewer 1","Interviewer 2"]');
        if (Array.isArray(labels)) await syncInterviewerAccounts(labels.filter((label): label is string => typeof label === "string"));
      } catch {
        await syncInterviewerAccounts(["Interviewer 1", "Interviewer 2"]);
      }
    });
  } else {
    logger.warn({ instance: initializationInstance }, "Active team database is unavailable; interviewer synchronization is deferred");
  }

  if (!primaryReady && secondaryReady) {
    logger.info("Team background jobs will run against the active secondary database");
  }
  logger.info("Schema check passed");
  return { primaryReady, secondaryReady };
}

async function syncPartsCatalogsIfDue(): Promise<void> {
  const resourceUsage = await samplePartsCatalogResourceUsage();
  if (!partsCatalogLoadAllowsWork(resourceUsage)) {
    logger.debug(
      {
        cpuPercent: resourceUsage.cpuPercent,
        memoryPercent: resourceUsage.memoryPercent,
      },
      "Scheduled supplier catalog sync deferred until resource use is low",
    );
    return;
  }

  const leaseToken = await claimPartsCatalogMaintenanceLease();
  if (!leaseToken) return;
  try {
    const claim = await pool.query(
      `insert into "parts_catalog_sync_state" ("id", "last_attempted_at")
       values ('global', now())
       on conflict ("id") do update set "last_attempted_at" = now()
       where "parts_catalog_sync_state"."last_attempted_at" is null
          or "parts_catalog_sync_state"."last_attempted_at" < now() - interval '24 hours'
       returning "id"`,
    );
    if (claim.rowCount === 0) return;

    logger.info("Starting scheduled public supplier catalog sync");
    try {
      const summary = await syncPublicPartsCatalogs();
      await pool.query(
        `update "parts_catalog_sync_state" set "last_completed_at" = now()
         where "id" = 'global'`,
      );
      logger.info(
        {
          vendors: summary.vendors.length,
          totalItems: summary.totalItems,
          created: summary.created,
          updated: summary.updated,
          availableVendors: summary.vendors.filter((vendor) => vendor.status === "synced").length,
        },
        "Scheduled public supplier catalog sync completed",
      );
    } catch (error) {
      await pool.query(
        `update "parts_catalog_sync_state"
         set "last_attempted_at" = now() - interval '23 hours'
         where "id" = 'global'`,
      );
      logger.error({ err: error }, "Scheduled public supplier catalog sync failed");
    }
  } finally {
    await releasePartsCatalogMaintenanceLease(leaseToken);
  }
}

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = createServer(app);
setupDocumentCollaboration(server);
setupWhiteboardCollaboration(server);
setupCodeCollaboration(server);

function startBackgroundWork(): void {
  void syncPartsCatalogsIfDue().catch((err) => {
    logger.error({ err }, "Unable to start scheduled public supplier catalog sync");
  });
  const catalogRefreshCheck = setInterval(() => {
    void syncPartsCatalogsIfDue().catch((err) => {
      logger.error({ err }, "Unable to check scheduled public supplier catalog sync");
    });
  }, 5 * 60 * 1000);
  catalogRefreshCheck.unref();
  // Chunked uploads that nothing points at any more (a tab closed
  // mid-upload, an attachment that was removed) keep their parts in
  // storage forever otherwise, and a single abandoned CAD model can be
  // hundreds of megabytes.
  void sweepOrphanChunkUploads().catch((err) => {
    logger.error({ err }, "Unable to sweep orphaned chunked uploads");
  });
  const chunkSweepCheck = setInterval(() => {
    void sweepOrphanChunkUploads().catch((err) => {
      logger.error({ err }, "Unable to sweep orphaned chunked uploads");
    });
  }, 60 * 60 * 1000);
  chunkSweepCheck.unref();
  // Server-side scheduled chat delivery: posts due messages even when no
  // browser is open.
  startScheduledChatDispatcher();
  startChatProductivityDispatcher();
  startAssistantScheduledTaskDispatcher();
  // Persisted assistant prompts continue independently of the browser tab.
  startAssistantPromptDispatcher();
  // Team inbox settings are team-scoped and polled from both database
  // instances. Migrate the default team's legacy environment settings first.
  void startMailboxPoller();
  // Pick up CAD preview conversions that a restart interrupted.
  void resumeStalePreviewJobs();
  // Sitemap-backed suppliers (goBILDA) crawl themselves incrementally here.
  // The scheduled sync above only runs once a day, which is far too slow to
  // seed a 2,387-product catalog, so this loop owns the long first pass and
  // then settles into a cheap "anything new?" check.
  startSitemapCatalogCrawler();
}

server.listen(port, () => {
  logger.info({ port }, "Server listening");
  const ftcSeason = new Date().getUTCFullYear();
  void warmFtcMentionSearchCache(ftcSeason).catch((err) => {
    logger.warn({ err, season: ftcSeason }, "Unable to warm FTC mention search cache");
  });
  let backgroundWorkStarted = false;
  let schemaRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleSchemaRetry = (error?: unknown) => {
    if (error) logger.warn({ err: error }, "Schema migration failed; retrying in background, HTTP server stays up");
    if (schemaRetryTimer) return;
    schemaRetryTimer = setTimeout(() => {
      schemaRetryTimer = undefined;
      attemptSchema();
    }, 60_000);
    schemaRetryTimer.unref();
  };
  const attemptSchema = (): void => {
    ensureSchema()
      .then(({ primaryReady, secondaryReady }) => {
      const backgroundInstance = activeTeamDatabaseInstance();
      const backgroundDatabaseReady = backgroundInstance === "secondary" ? secondaryReady : primaryReady;
      if (!backgroundDatabaseReady) {
          logger.warn({ instance: backgroundInstance }, "Active team database is unavailable; background jobs remain paused");
          scheduleSchemaRetry();
        return;
      }
        if (schemaRetryTimer) {
          clearTimeout(schemaRetryTimer);
          schemaRetryTimer = undefined;
        }
        if (backgroundWorkStarted) return;
        backgroundWorkStarted = true;
        void runWithInstance(backgroundInstance, startBackgroundWork);
      })
      .catch((err) => scheduleSchemaRetry(err));
  };
  // Start health probes immediately, independent of schema migration. If a
  // schema pass stalls (e.g. an ALTER blocked behind writes), the app must
  // still notice an unhealthy instance and route team traffic to the other one.
  startInstanceHealthProbes();
  attemptSchema();
});
