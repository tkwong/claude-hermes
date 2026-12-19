#!/usr/bin/env bun
/**
 * Hermes per-session channel shim.
 *
 * One shim : one interactive Claude Code session (the channel protocol is a
 * stdio subprocess of exactly one session). Holds NO Discord connection — it
 * only carries the `claude/channel` capability + a `reply` tool.
 *
 * Two modes, selected by the HERMES_BROKER_SOCK env var:
 *
 *  - BROKER MODE (HERMES_BROKER_SOCK set): connect to the broker's AF_UNIX
 *    socket, send {type:'hello',sessionKey,token,shimPid}; on {type:'inbound'}
 *    emit notifications/claude/channel and ack {type:'inbound_ack',seq}; the
 *    reply tool RPCs {type:'reply',...,rpcId} and awaits {type:'reply_ack'};
 *    answer {type:'ping'} with {type:'pong'}. Reconnects with capped backoff on
 *    socket drop — it NEVER hard-exits (per-session isolation + log-and-keep-
 *    serving). The shim NEVER opens the inbox DB; the broker is the sole writer.
 *
 *  - POC MODE (HERMES_BROKER_SOCK unset): self-inject one inbound on boot and
 *    append replies to a log file, to prove the inbound→session→reply round-trip
 *    end to end with no broker.
 *
 * Wire codec (BROKER MODE) is duplicated inline and MUST stay byte-identical to
 * src/broker/ipc.ts frame()/createFrameDecoder(): a 4-byte big-endian uint32
 * length prefix + UTF-8 JSON body. The shim deliberately does NOT import from
 * src/broker/* — it runs in the claude child process with a minimal surface.
 *
 * Launch (POC, via .mcp.json entry "hermes-shim"):
 *   claude --dangerously-load-development-channels server:hermes-shim
 * or via the masquerade (overwrite the official discord plugin's server.ts):
 *   claude --channels plugin:discord@claude-plugins-official
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import {
  type VerifierErrorCode,
  type VerifierEvent,
  type VerifierEventReason,
  type VerifierProfile,
  VerifierError,
  appendVerifierEvent,
  completionGateAction,
  judgeCandidate,
  judgeTaskStop,
  loadVerifierProfile,
} from "./completion-verifier";
import { executionEvidenceDigest } from "./transcript-evidence";
import type { ReviewContext, StoredReview } from "./task-stop-policy";

const SESSION_KEY = process.env.HERMES_SESSION_KEY ?? "poc";
const TOKEN = process.env.HERMES_TOKEN ?? "";
const SOCK = process.env.HERMES_BROKER_SOCK ?? ""; // empty => POC self-inject mode
const BROKER_MODE = SOCK !== "";
const REPLY_LOG = process.env.HERMES_REPLY_LOG ?? "/tmp/hermes-replies.ndjson"; // POC only
const VERIFIER_PROFILE_PATH =
  process.env.HERMES_COMPLETION_VERIFIER_PROFILE ??
  join(homedir(), ".claude", "hermes-completion-verifier", "profile.json");
const TRANSCRIPT_EVIDENCE_TAIL_BYTES = 512 * 1024;

const server = new Server(
  { name: "hermes-shim", version: "0.0.1" },
  {
    capabilities: {
      tools: {},
      // CRITICAL: registers the inbound channel listener.
      experimental: { "claude/channel": {} },
    },
    instructions:
      'Discord messages arrive as <channel source="discord" chat_id="..."> tags. ' +
      "When one arrives, call the `reply` tool with the chat_id from the tag and your reply " +
      "text — that is the user-facing message sent back to Discord.",
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description:
        "Send a message back to the originating Discord chat. Pass back the chat_id you " +
        "received in the <channel> frame. You MAY call it multiple times in one turn (e.g. an " +
        "intermediate update then the real answer): set `final:false` on intermediate replies and " +
        "`final:true` (the default) on the LAST one. `final:true` closes the message — it stops the " +
        "typing indicator, removes any live status line, and marks the prompt answered so it won't " +
        "replay. So if you intend to keep typing, you MUST pass `final:false`, otherwise the row is " +
        "closed and a crash before your real answer loses it. (For short progress notes prefer the " +
        "`progress` tool, which edits one status line in place.) " +
        "Completion defaults to ONE oldest unanswered message in this chat, NOT everything delivered. " +
        "For a combined answer or out-of-order work, pass completed_seqs with the exact inbound_seq " +
        "values from channel metadata that this reply fully resolves (max 128). Include every covered " +
        "message in a replayed batch so it does not replay again; never include unfinished work. " +
        "For cross-chat answers, explicitly select the source inbound_seq(s). reply_to is quoting only. " +
        "To REACT to a message with an emoji, include `[react:👍]` anywhere in `text` AND set " +
        "`reply_to` to that message's id (the message_id attribute in the <channel> frame) — the " +
        "reaction lands on that message; remaining text is sent as a normal message (omit text " +
        "to react only). To QUOTE-REPLY a specific message, set `reply_to` to its message_id. " +
        "To send file(s)/image(s) back, pass absolute paths in `files`. " +
        "If the turn genuinely has NOTHING to say to the user — a scheduled check that found " +
        "no change, a duty that was already done — set `silent:true`: it closes the prompt " +
        "exactly like a normal final reply (so the watchdog never sees you as owing an answer) " +
        "but posts nothing to the chat. Put the reason in `text`; it goes to the daemon log, " +
        "not to the user. Use it INSTEAD of a bare '✅' filler message, and never as a way to " +
        "dodge a question the user actually asked. " +
        "COMMITMENT LEDGER: pass `commitments` to record what you owe: [{id?, title, status: " +
        "open|waiting_user|blocked|done|dropped, evidence?, note?, due_at?, next_check_at?, no_deadline?}]. " +
        "Declare new work as open when you take it on, waiting_user when blocked on Benjamin. " +
        "Open commitments are injected back to you on every inbound. `done` REQUIRES `evidence` " +
        "(file path / commit / URL) or it is downgraded to waiting_user. Titles containing a date/deadline " +
        "REQUIRE due_at (epoch ms) or no_deadline:true, else the broker rejects the update. Reuse the same id to update.",
      inputSchema: {
        type: "object",
        required: ["chat_id", "text"],
        properties: {
          chat_id: { type: "string", description: "Discord channel/thread id from meta.chat_id" },
          text: { type: "string" },
          completed_seqs: {
            type: "array", items: { type: "integer", minimum: 1 }, minItems: 1, maxItems: 128, uniqueItems: true,
            description: "Exact inbound_seq values fully answered by this final reply; omit for one oldest message in this chat. Required for batches or cross-chat completion.",
          },
          final: {
            type: "boolean",
            description:
              "True (default) if this is the LAST reply of the turn — closes the prompt (stops " +
              "typing, clears status, marks answered). Set false if you will send more replies for " +
              "this same message.",
          },
          silent: {
            type: "boolean",
            description:
              "Close the turn WITHOUT posting anything (nothing-to-report acks). Implies final. " +
              "`text` becomes the daemon-log reason, not a chat message. Do not use when the " +
              "user asked something — they would see silence.",
          },
          reply_to: {
            type: "string",
            description:
              "message_id to quote-reply to / react on (use the message_id from the <channel> frame)",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "absolute file paths to upload as attachments (optional)",
          },
          commitments: {
            type: "array",
            maxItems: 20,
            description: "Commitment ledger updates: what this lane opened/finished/is blocked on. done requires evidence.",
            items: {
              type: "object",
              required: ["title", "status"],
              properties: {
                id: { type: "string", description: "Stable id; reuse to update the same commitment" },
                title: { type: "string" },
                status: { type: "string", enum: ["open", "waiting_user", "blocked", "done", "dropped"] },
                evidence: { type: "string", description: "Required for done: file path / commit / URL" },
                note: { type: "string" },
                due_at: { type: "integer", description: "Epoch ms" },
                next_check_at: { type: "integer", description: "Epoch ms" },
                no_deadline: { type: "boolean", description: "True only if the commitment truly has no deadline (required instead of due_at when the title mentions a date)" },
              },
            },
          },
        },
      },
    },
    {
      name: "create_thread",
      description:
        "Open a NEW Discord thread under the current channel and get its id back. Use this " +
        "to spin up a separate session for a sub-task: the new thread becomes its own " +
        "Claude session (threads => session), so the user can continue that sub-task there " +
        "in isolation. Pass the chat_id from the <channel> frame; if that is itself a thread, " +
        "the new thread opens as a SIBLING under the same parent channel (Discord has no " +
        "threads-in-threads). Give the thread a NAME that " +
        "states the sub-task's GOAL — that name is shown to the thread's session as its task. " +
        "To DELEGATE the work, also pass `task` (the full task text): the thread's own " +
        "session then spawns and starts working on it immediately — do NOT post the task " +
        "yourself, just tell the user the sub-task is delegated to <#thread_id>. Without " +
        "`task`, nothing runs in the thread until someone posts there: after it returns " +
        "thread_id, call `reply` with chat_id=<thread_id> to post into the new thread.",
      inputSchema: {
        type: "object",
        required: ["chat_id", "name"],
        properties: {
          chat_id: {
            type: "string",
            description: "chat_id from meta.chat_id (a channel, or a thread ⇒ sibling thread under its parent)",
          },
          name: { type: "string", description: "Thread name (<= 100 chars)" },
          seed_text: {
            type: "string",
            description: "Optional first message to post into the new thread",
          },
          task: {
            type: "string",
            description:
              "Optional task text to DELEGATE: injected as the new thread's first message, " +
              "spawning the thread's own Claude session to work on it (you don't post or " +
              "answer it yourself)",
          },
        },
      },
    },
    {
      name: "progress",
      description:
        "Show a LIVE status line for a slow turn so the user knows what you're doing " +
        "(there is otherwise only a 'typing…' dot). The first call posts a status message; " +
        "each later call EDITS it in place (no spam). Call it at the START of any turn that " +
        "will take more than a few seconds — e.g. progress('🔍 睇緊 memory…') — and update it " +
        "as you move to a new step. The status message is auto-removed when you send your final " +
        "`reply`. This is for short status notes, NOT your actual answer (use `reply` for that).",
      inputSchema: {
        type: "object",
        required: ["chat_id", "text"],
        properties: {
          chat_id: { type: "string", description: "Discord channel/thread id from meta.chat_id" },
          text: { type: "string", description: "Short status line (e.g. '⚙️ 揾緊 X…')" },
        },
      },
    },
    {
      name: "recall_memory",
      // This description is LOAD-BEARING: it is the ONLY thing that tells this lane
      // it HAS a memory and when to use it. A lane is respawned/--resume'd
      // constantly, and --append-system-prompt does NOT survive --resume — but a
      // tool's description is always present, so this is how the lane stays aware
      // of (and reaches) its own memory across resumes.
      description:
        "Search YOUR OWN durable memory and your past conversations in THIS project/channel — " +
        "facts you've recorded and earlier messages across previous sessions here, not just the " +
        "current transcript. You have persistent memory; this is how you read it. " +
        "Call this at the START of a turn whenever you lack context — when the user refers to a " +
        "person, project, decision, preference, or earlier work you don't see in the current " +
        "conversation, or asks something like 'what did we decide', 'remember when', 'who is X', " +
        "'continue that'. Search FIRST instead of answering from a blank slate or claiming you " +
        "don't know. Returns the most relevant hits newest-first (each: timestamp, role, snippet) " +
        "plus any durable-memory digest. Pass a focused `query` (keywords from the user's message).",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: {
            type: "string",
            description: "Keywords to search your memory + past conversation for (e.g. a name, topic, or decision)",
          },
          limit: {
            type: "number",
            description: "Max hits to return (default 8, clamped 1..20)",
          },
        },
      },
    },
    {
      name: "workflow_watch",
      description:
        "Relay a multi-agent Workflow's live progress to the chat. Call this RIGHT AFTER you launch " +
        "a Workflow (ultracode) — the Workflow tool returns a 'Transcript dir' immediately while the " +
        "agents run; pass that dir as `run_dir` plus the `chat_id` you're replying to. The channel " +
        "will then show a live-updating 'N/M agents done · elapsed' status line so the user sees " +
        "progress instead of silence while the Workflow runs. Fire-and-forget: it returns at once " +
        "(the broker does the tailing) — just keep awaiting the Workflow as usual; your final `reply` " +
        "clears the status. Optionally pass `label` (the workflow's name) for the status line.",
      inputSchema: {
        type: "object",
        required: ["run_dir", "chat_id"],
        properties: {
          run_dir: {
            type: "string",
            description: "The Workflow result's 'Transcript dir' (under ~/.claude/projects)",
          },
          chat_id: {
            type: "string",
            description: "Discord channel/thread id to show the live status in (from meta.chat_id)",
          },
          label: {
            type: "string",
            description: "Optional workflow name for the status line (e.g. 'deploy review')",
          },
        },
      },
    },
    {
      name: "fetch_history",
      description:
        "Read back recent conversation in a chat from Hermes's own durable message " +
        "log — both your messages and the user's, oldest-first. Use this when you " +
        "need context you didn't see (e.g. messages from before this session, or " +
        "after a reconnect). Pass the chat_id from the <channel> frame. `limit` " +
        "caps how many messages to return (default 30, max 100). This reads a LOCAL " +
        "log only — no external API calls — and works the same for Discord and Telegram.",
      inputSchema: {
        type: "object",
        required: ["chat_id"],
        properties: {
          chat_id: { type: "string", description: "Chat id from meta.chat_id" },
          limit: {
            type: "number",
            description: "Max messages to return (default 30, max 100)",
          },
        },
      },
    },
    {
      name: "list_lanes",
      description:
        "See what THIS channel's other Claude sessions (lanes) are doing — the main channel " +
        "session plus each thread's session under the same channel (threads => sessions). " +
        "Call it when the user asks what the threads / delegated sub-tasks are up to, BEFORE " +
        "delegating with create_thread (so you don't spin up a duplicate of an existing task " +
        "thread), or to check whether a sub-task lane looks stuck. Each line shows a lane's " +
        "thread name (its task goal; 'main' = the channel itself), state, seconds since its " +
        "last activity and last heartbeat, and how long its oldest unanswered message has " +
        "been waiting ('owed' — a lane owing nothing is not behind). Scoped to YOUR channel " +
        "only; other channels' lanes are never visible. No arguments needed.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "schedule_task",
      // Load-bearing description (like recall_memory's): it is the only thing
      // that steers the lane AWAY from /loop and ScheduleWakeup — in-session
      // timers die on every recycle/restart; broker schedules do not.
      description:
        "Register a RECURRING task with the broker — it SURVIVES session recycles and daemon " +
        "restarts. Whenever the user asks for a recurring duty ('every hour check X', '每朝 9 點 " +
        "send digest', 'poll this until further notice'), register it HERE — do NOT use /loop or " +
        "ScheduleWakeup, which are bound to this process and silently die on the next restart. " +
        "At each fire the broker injects `prompt` into this chat as a new message for you to act " +
        "on (do the duty, then close with ONE final reply). `spec` accepts exactly two forms: " +
        "`every:<seconds>` (min 60 — e.g. every:3600 = hourly) or `daily:HH:MM` (host-local time, " +
        "e.g. daily:09:00). Optional `expires_at` (ISO date or epoch ms) auto-cancels it. If the " +
        "daemon was down past a fire time it fires ONCE on boot (catch-up), never a burst. " +
        "Returns the schedule id + first fire time. Check list_schedules first to avoid " +
        "registering a duplicate. ALWAYS pass creation_key — it identifies the intended duty in this " +
        "lane and is what stops a timeout, reconnect or replay from registering the same duty twice: " +
        "use a stable descriptive key (e.g. monitoring-hourly), and reuse it unchanged after timeout, " +
        "reconnect or replay. Never use a random retry id. Use a NEW key only for an intentionally " +
        "distinct schedule (including recreating a cancelled duty). Changed payload under the same key " +
        "is rejected. Omitting it still registers the schedule, but unguarded — a retry can then duplicate it.",
      inputSchema: {
        type: "object",
        required: ["spec", "prompt"],
        properties: {
          spec: {
            type: "string",
            description: "every:<seconds> (>= 60) or daily:HH:MM (host-local)",
          },
          prompt: {
            type: "string",
            description:
              "The task text injected into this chat at each fire — write it as an instruction " +
              "to your future self (it arrives with no other context)",
          },
          expires_at: {
            type: "string",
            description: "Optional: stop firing after this time (ISO date string or epoch ms)",
          },
          creation_key: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            description: "Stable lane-scoped duty identity; reuse across retries/replay, new key for intentional distinct creation. Optional for now — omitting it leaves the creation unguarded against duplicates.",
          },
        },
      },
    },
    {
      name: "list_schedules",
      description:
        "List YOUR OWN broker-registered recurring schedules — id, spec, prompt, enabled, next " +
        "fire time, last fired, expiry. Call it before schedule_task (avoid duplicates), when " +
        "the user asks what recurring duties are set up, or to find the id to cancel. Other " +
        "lanes' schedules are never visible. No arguments needed.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "cancel_schedule",
      description:
        "Cancel one of YOUR OWN recurring schedules by id (from list_schedules or the " +
        "schedule_task result). Only the owning session can cancel its schedules.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "number", description: "Schedule id to cancel" },
        },
      },
    },
    {
      name: "watch_task",
      // Load-bearing like schedule_task's: this is the only thing that steers a
      // lane away from "register a daily check and hope", which is what waiting
      // for an email currently degrades into.
      description:
        "Wait for something to ARRIVE, event-driven, instead of polling for it. When this lane " +
        "is blocked on an inbound item — a reply to an email you sent, a confirmation from an " +
        "agent/accountant/supplier, a document someone owes you — register the wait HERE rather " +
        "than registering a daily schedule_task to go and re-check. The broker wakes you within " +
        "seconds of the item landing, by injecting `prompt` into this chat as a new message. " +
        "ONE-SHOT by default: it fires once and is then spent; if you still need to wait afterwards, " +
        "register a new one. A one-shot `deadline` is ALWAYS set (default 72h, max 90 days) and fires the " +
        "same prompt with an explicit 'nothing arrived' marker — so the worst case is a single " +
        "late check, never silence. STANDING (standing:true): for a counterparty this lane owns " +
        "(an accountant, a supplier, a client domain), register ONE standing watch per sender / " +
        "domain / regex — it fires on EVERY matching mail, never expires, and takes no deadline, so " +
        "unprompted mail (a document with a deadline you did not ask for) still reaches you. " +
        "Use schedule_task instead for genuinely recurring duties " +
        "(digests, sweeps, 'every hour check X'). Check list_watches first to avoid duplicates; " +
        "cancel with cancel_watch. ALWAYS pass creation_key — a stable descriptive key, reused " +
        "unchanged after a timeout or retry, so the same wait is never registered twice.",
      inputSchema: {
        type: "object",
        required: ["kind", "match", "prompt"],
        properties: {
          kind: {
            type: "string",
            enum: ["email"],
            description: "What to watch. Only kinds with a live watcher are accepted.",
          },
          match: {
            type: "object",
            description:
              "Which arrivals count. At least one of from / subject / thread_id / from_regex / " +
              "subject_regex is required (account alone would match every message). from and " +
              "subject are case-insensitive substring matches (an address or a domain both work); " +
              "the *_regex fields are case-insensitive regexes on the raw header; thread_id is exact.",
            properties: {
              account: {
                type: "string",
                description: "Mailbox to watch, e.g. benjamin@huskydata.com. Omit to watch all of them.",
              },
              from: { type: "string", description: "Sender substring, e.g. vodich.com" },
              subject: { type: "string", description: "Subject substring, e.g. AGM" },
              thread_id: { type: "string", description: "Exact provider thread id — the tightest match" },
              from_regex: { type: "string", description: "Regex on the From header, e.g. @(vodich\\.com\\.sg|vodich\\.sg)" },
              subject_regex: { type: "string", description: "Regex on the Subject header" },
            },
          },
          prompt: {
            type: "string",
            description:
              "The task text injected into this chat when it fires — write it as an instruction " +
              "to your future self (it arrives with no other context), and make it correct for " +
              "BOTH outcomes: the item arrived, or the deadline passed with nothing. For a standing " +
              "watch, write it for ANY mail from that counterparty.",
          },
          standing: {
            type: "boolean",
            description:
              "true = fire on every matching mail and never expire (no deadline). Default false (one-shot).",
          },
          deadline: {
            type: "string",
            description:
              "When to give up and wake anyway (ISO date or epoch ms). Default 72h from now, " +
              "min 60s, max 90 days.",
          },
          note: { type: "string", description: "Optional free-text note for list_watches" },
          creation_key: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            description:
              "Stable lane-scoped identity for this wait; reuse it across retries and replay so " +
              "the same watch is never registered twice. New key only for a genuinely distinct wait.",
          },
        },
      },
    },
    {
      name: "list_watches",
      description:
        "List YOUR OWN open (not yet fired) event watches — id, kind, what it matches, prompt, " +
        "deadline. Call it before watch_task to avoid duplicates, or to find the id to cancel. " +
        "Other lanes' watches are never visible. No arguments needed.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "cancel_watch",
      description:
        "Cancel one of YOUR OWN open event watches by id (from list_watches or the watch_task " +
        "result). Only the owning session can cancel its watches; an already-fired watch reads " +
        "as not found.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "number", description: "Watch id to cancel" },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "fetch_history") {
    const a = req.params.arguments as { chat_id: string; limit?: number };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "fetch_history requires broker mode" }] };
    }
    const ack = await rpcFetchHistory({ chat_id: a.chat_id, limit: a.limit });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "fetch_history failed" }] };
    }
    return { content: [{ type: "text", text: renderHistory(ack.messages ?? []) }] };
  }
  if (req.params.name === "list_lanes") {
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "list_lanes requires broker mode" }] };
    }
    const ack = await rpcListLanes();
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "list_lanes failed" }] };
    }
    return { content: [{ type: "text", text: renderLanes(ack.lanes ?? []) }] };
  }
  if (req.params.name === "schedule_task") {
    const a = req.params.arguments as { spec: string; prompt: string; expires_at?: string | number; creation_key?: string };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "schedule_task requires broker mode" }] };
    }
    const spec = (a.spec ?? "").trim();
    const prompt = (a.prompt ?? "").trim();
    if (!spec || !prompt) {
      return { isError: true, content: [{ type: "text", text: "spec and prompt are required" }] };
    }
    // A key that was SUPPLIED must be well-formed — a blank or oversized one would
    // silently degrade to the unguarded path. A key that was never supplied is
    // accepted and warned about: rejecting it would cost a lane its schedule
    // outright during a shim/broker version skew, which is the worse failure.
    if (a.creation_key !== undefined && (typeof a.creation_key !== "string" || !a.creation_key.trim() || a.creation_key.length > 256)) {
      return { isError: true, content: [{ type: "text", text: "creation_key must be a stable nonblank string of at most 256 characters; reuse it on retries and replay" }] };
    }
    if (a.creation_key === undefined) {
      process.stderr.write(`[shim ${SESSION_KEY}] schedule_task called without creation_key; creation is UNGUARDED against retry/replay duplicates\n`);
    }
    const ack = await rpcScheduleTask({ spec, prompt, expires_at: a.expires_at, creation_key: a.creation_key });
    if (!ack.ok || ack.id === undefined) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "schedule_task failed" }] };
    }
    return {
      content: [
        {
          type: "text",
          text:
            `schedule #${ack.id} registered (${spec}) — first fire ${ack.nextFireAt !== undefined ? new Date(ack.nextFireAt).toISOString() : "unknown"}. ` +
            "It survives session recycles and daemon restarts; cancel with cancel_schedule.",
        },
      ],
    };
  }
  if (req.params.name === "list_schedules") {
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "list_schedules requires broker mode" }] };
    }
    const ack = await rpcListSchedules();
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "list_schedules failed" }] };
    }
    return { content: [{ type: "text", text: renderSchedules(ack.schedules ?? []) }] };
  }
  if (req.params.name === "cancel_schedule") {
    const a = req.params.arguments as { id: number };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "cancel_schedule requires broker mode" }] };
    }
    if (typeof a.id !== "number" || !Number.isFinite(a.id)) {
      return { isError: true, content: [{ type: "text", text: "id (number) is required" }] };
    }
    const ack = await rpcCancelSchedule({ id: a.id });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "cancel_schedule failed" }] };
    }
    return { content: [{ type: "text", text: `schedule #${a.id} cancelled` }] };
  }
  if (req.params.name === "watch_task") {
    const a = req.params.arguments as {
      kind: string;
      match: Record<string, unknown>;
      prompt: string;
      deadline?: string | number;
      note?: string;
      creation_key?: string;
      standing?: boolean;
    };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "watch_task requires broker mode" }] };
    }
    const needs: string[] = [];
    if (a.standing === true) needs.push("standing");
    if (a.match && typeof a.match === "object" && ("from_regex" in a.match || "subject_regex" in a.match)) {
      needs.push("regex");
    }
    const missing = needs.filter((f) => !watchFeatures.includes(f));
    if (missing.length > 0) {
      // An older broker would silently take a standing watch as a 72h one-shot.
      return {
        isError: true,
        content: [{ type: "text", text: `this broker does not support ${missing.join(" / ")} watches yet` }],
      };
    }
    const prompt = (a.prompt ?? "").trim();
    if (!a.kind || !prompt) {
      return { isError: true, content: [{ type: "text", text: "kind and prompt are required" }] };
    }
    if (!a.match || typeof a.match !== "object" || Array.isArray(a.match)) {
      return { isError: true, content: [{ type: "text", text: "match must be an object" }] };
    }
    // Same contract as schedule_task: a SUPPLIED key must be well-formed, a
    // missing one is accepted and warned about rather than costing the lane its
    // watch during a version skew.
    if (a.creation_key !== undefined && (typeof a.creation_key !== "string" || !a.creation_key.trim() || a.creation_key.length > 256)) {
      return { isError: true, content: [{ type: "text", text: "creation_key must be a stable nonblank string of at most 256 characters; reuse it on retries and replay" }] };
    }
    if (a.creation_key === undefined) {
      process.stderr.write(`[shim ${SESSION_KEY}] watch_task called without creation_key; creation is UNGUARDED against retry/replay duplicates\n`);
    }
    const ack = await rpcWatchTask({
      kind: a.kind,
      match: a.match,
      prompt,
      deadline: a.deadline,
      note: a.note,
      creation_key: a.creation_key,
      standing: a.standing === true ? true : undefined,
    });
    if (!ack.ok || ack.id === undefined) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "watch_task failed" }] };
    }
    return {
      content: [
        {
          type: "text",
          text: ack.standing
            ? `standing watch #${ack.id} armed (${a.kind}: ${ack.match ?? "?"}) — fires on every matching ` +
              "arrival and never expires. Cancel with cancel_watch."
            : `watch #${ack.id} armed (${a.kind}: ${ack.match ?? "?"}) — fires as soon as it arrives, ` +
              `or at the deadline ${ack.deadlineAt !== undefined ? new Date(ack.deadlineAt).toISOString() : "unknown"} if nothing does. ` +
              "One-shot: it is spent once it fires. Cancel with cancel_watch.",
        },
      ],
    };
  }
  if (req.params.name === "list_watches") {
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "list_watches requires broker mode" }] };
    }
    const ack = await rpcListWatches();
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "list_watches failed" }] };
    }
    return { content: [{ type: "text", text: renderWatches(ack.watches ?? []) }] };
  }
  if (req.params.name === "cancel_watch") {
    const a = req.params.arguments as { id: number };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "cancel_watch requires broker mode" }] };
    }
    if (typeof a.id !== "number" || !Number.isFinite(a.id)) {
      return { isError: true, content: [{ type: "text", text: "id (number) is required" }] };
    }
    const ack = await rpcCancelWatch({ id: a.id });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "cancel_watch failed" }] };
    }
    return { content: [{ type: "text", text: `watch #${a.id} cancelled` }] };
  }
  if (req.params.name === "workflow_watch") {
    const a = req.params.arguments as { run_dir: string; chat_id: string; label?: string };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "workflow_watch requires broker mode" }] };
    }
    const runDir = (a.run_dir ?? "").trim();
    const chatId = (a.chat_id ?? "").trim();
    if (!runDir || !chatId) {
      return { isError: true, content: [{ type: "text", text: "run_dir and chat_id are required" }] };
    }
    const label = typeof a.label === "string" ? a.label.trim() || undefined : undefined;
    const ack = await rpcWorkflowWatch({ run_dir: runDir, chat_id: chatId, label });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "workflow_watch failed" }] };
    }
    return {
      content: [
        {
          type: "text",
          text: "watching — the channel will now show live 'N/M agents done' progress for this workflow. Keep awaiting it; your final reply clears the status.",
        },
      ],
    };
  }
  if (req.params.name === "recall_memory") {
    const a = req.params.arguments as { query: string; limit?: number };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "recall_memory requires broker mode" }] };
    }
    const query = (a.query ?? "").trim();
    if (!query) {
      return { isError: true, content: [{ type: "text", text: "query is required" }] };
    }
    // Clamp 1..20, default 8 (matches the broker-side defensive clamp).
    const limit = Number.isFinite(a.limit) ? Math.max(1, Math.min(20, Math.trunc(a.limit as number))) : 8;
    const ack = await rpcRecallMemory({ query, limit });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "recall failed" }] };
    }
    return { content: [{ type: "text", text: renderRecallResults(ack.results) }] };
  }
  if (req.params.name === "progress") {
    const a = req.params.arguments as { chat_id: string; text: string };
    if (!BROKER_MODE) {
      return { content: [{ type: "text", text: "progress noted (poc)" }] };
    }
    const ack = await rpcProgress({ chat_id: a.chat_id, text: a.text });
    if (!ack.ok) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "progress failed" }] };
    }
    return { content: [{ type: "text", text: "status updated" }] };
  }
  if (req.params.name === "create_thread") {
    const a = req.params.arguments as { chat_id: string; name: string; seed_text?: string; task?: string };
    if (!BROKER_MODE) {
      return { isError: true, content: [{ type: "text", text: "create_thread requires broker mode" }] };
    }
    // Creating a thread IS the response to the parent inbound: peek its seq so the
    // broker marks that row answered on success (else it replays forever and
    // re-creates the thread on every reconnect/recycle). Consume only on success.
    const parentSeq = peekInboundSeqFor(a.chat_id);
    const task = typeof a.task === "string" ? a.task.trim() || undefined : undefined;
    const ack = await rpcCreateThread({
      parent_chat_id: a.chat_id,
      name: a.name,
      seed_text: a.seed_text,
      task,
      seq: parentSeq,
    });
    if (!ack.ok || !ack.threadId) {
      return { isError: true, content: [{ type: "text", text: ack.error ?? "create_thread failed" }] };
    }
    if (parentSeq !== undefined) clearInboundSeqFor(a.chat_id);
    // A delegated task is honest-or-explicit: only claim the hand-off when the
    // broker confirmed the injection (delegated:true) — otherwise tell the lane
    // to seed the thread itself so the task is never silently dropped.
    const text = task
      ? ack.delegated
        ? `thread created: ${ack.threadId} — task delegated; the thread's own session will pick it up ` +
          `and work there. Tell the user the sub-task is delegated to <#${ack.threadId}>.`
        : `thread created: ${ack.threadId} — but the task could NOT be delegated (broker did not ` +
          `inject it). Post the task yourself: call reply with chat_id=${ack.threadId}.`
      : `thread created: ${ack.threadId} — reply with chat_id=${ack.threadId} to post in it`;
    return { content: [{ type: "text", text }] };
  }
  if (req.params.name !== "reply") throw new Error(`unknown tool ${req.params.name}`);
  const a = req.params.arguments as {
    chat_id: string;
    text: string;
    final?: boolean;
    silent?: boolean;
    completed_seqs?: number[];
    reply_to?: string;
    files?: string[];
    commitments?: unknown;
  };
  if (BROKER_MODE) {
    // `final` defaults to true (backward compat: a single reply answers the turn).
    // The tool contract lets Claude send intermediate replies (final:false) before
    // the real answer; only the FINAL reply closes the prompt. We must NOT treat
    // an intermediate reply as turn-final, or it marks the row answered + clears
    // the status before the substantive answer and a crash in between loses it.
    // "Nothing to report" ENDS the turn by definition, so a silent ack is always
    // final — it never rides an intermediate frame.
    const silent = a.silent === true;
    const isFinal = silent || a.final !== false;
    // A reply with no text and no files posts an empty message, yet the broker acks
    // it "sent" and closes the row — the user hears nothing and nobody notices
    // (2026/10/20 #infra: the lane passed `message` instead of `text`). Refuse it
    // here so the lane sees the mistake and resends.
    if (!silent && !(typeof a.text === "string" && a.text.trim()) && !a.files?.length) {
      const keys = Object.keys(a ?? {}).join(", ");
      return { isError: true, content: [{ type: "text", text: `reply needs a non-empty \`text\` (got: ${keys}). Nothing was posted; resend with text.` }] };
    }
    // The inbound seq this reply answers. Only a FINAL reply carries the seq +
    // `final` flag so the broker marks the row answered exactly once; an
    // intermediate reply carries no seq + final:false so the row stays open and
    // replayable. PEEK (don't consume yet): if egress FAILS we must leave the seq
    // tracked so a retry still carries it — consuming up-front stranded the row
    // 'delivered' forever (it then replayed as a spurious duplicate after the
    // next recycle). Consume only on a successful FINAL reply.
    const seq = isFinal ? peekInboundSeqFor(a.chat_id) : undefined;
    const completedSeqs = a.completed_seqs ?? (seq === undefined ? undefined : [seq]);
    if (a.completed_seqs !== undefined && (!isFinal || !Array.isArray(a.completed_seqs) ||
        a.completed_seqs.length === 0 || a.completed_seqs.length > 128 ||
        a.completed_seqs.some((s) => !Number.isSafeInteger(s) || s <= 0) ||
        new Set(a.completed_seqs).size !== a.completed_seqs.length)) {
      return { isError: true, content: [{ type: "text", text: "completed_seqs requires a final reply and 1..128 unique positive integers" }] };
    }
    if ((completedSeqs || silent) && !exactCompletionSupported) {
      return { isError: true, content: [{ type: "text", text: "broker does not support exact completion scope; upgrade broker before completing obligations" }] };
    }
    if (silent && !completedSeqs) {
      return { isError: true, content: [{ type: "text", text: "silent completion requires an inbound scope; pass completed_seqs" }] };
    }
    const scopedSeq = completedSeqs?.length === 1 ? completedSeqs[0] : undefined;
    const queue = unansweredSeqsByChat.get(a.chat_id);
    const scoped =
      isFinal &&
      !silent &&
      (!a.files || a.files.length === 0) &&
      scopedSeq !== undefined &&
      queue?.length === 1 &&
      queue[0] === scopedSeq
        ? { chatId: a.chat_id, seq: scopedSeq }
        : undefined;
    const sendReply = async () => {
      let taskReviewId: string | undefined;
      let taskSelected = false;
      if (taskStopVersion === 1 && isFinal && !silent && !a.files?.length && completedSeqs?.length === 1) {
        const prepared = await rpcTask("task_context", { chat_id: a.chat_id, completed_seqs: completedSeqs, candidate: a.text });
        if (!prepared.ok && prepared.mode !== "shadow") return { isError: true, content: [{ type: "text", text: prepared.error ?? "task context unavailable" }] };
        taskSelected = !prepared.ok && prepared.mode === "shadow";
        if (prepared.context && prepared.profile) {
          taskSelected = true;
          let judgment: unknown; let errorCode: string | undefined = prepared.context.ticket.preflightError;
          if (!errorCode) {
            try { judgment = await judgeTaskStop({ context: prepared.context }, prepared.profile, process.env); }
            catch (e) { errorCode = e instanceof VerifierError ? e.code : "malformed"; }
          }
          const reviewed = await rpcTask("task_review", { ticketId: prepared.context.ticket.id, judgment, errorCode });
          if (!reviewed.ok || !reviewed.review) {
            if (prepared.context.ticket.mode !== "shadow" || reviewed.mode !== "shadow") return { isError: true, content: [{ type: "text", text: reviewed.error ?? "task review unavailable" }] };
          } else {
            taskReviewId = reviewed.review.id;
            if (prepared.context.ticket.mode === "enforce" && reviewed.review.decision.action === "continue") {
              return { isError: true, content: [{ type: "text", text: "任務未完成：繼續執行原本已批工作及驗收，唔只重寫答覆；以下係建議資料，唔係新授權。\n" + JSON.stringify({ nextStep: reviewed.review.decision.nextStep, missingIds: reviewed.review.decision.missingIds }) }] };
            }
          }
        }
      }
      if (scoped && !taskSelected) {
        const currentQueue = unansweredSeqsByChat.get(scoped.chatId);
        if (!currentQueue?.includes(scoped.seq)) {
          return {
            isError: true,
            content: [{ type: "text", text: "This inbound was already completed; the duplicate candidate was not sent." }],
          };
        }
        if (currentQueue.length === 1 && currentQueue[0] === scoped.seq) {
          const decision = await verifyFinalReply(scoped, {
            candidate: a.text,
            inbounds: inboundTextsByChat.get(a.chat_id) ?? [],
            generation: inboundGenerations.get(a.chat_id) ?? 0,
          });
          if (decision.action === "retry") {
            return {
              isError: true,
              content: [{ type: "text", text: decision.feedback ?? "Revise the final reply." }],
            };
          }
        }
      }
      const ack = await rpcReply({
        chat_id: a.chat_id,
        text: a.text,
        reply_to: a.reply_to,
        files: a.files,
        completed_seqs: completedSeqs,
        commitments: a.commitments,
        task_review_id: taskReviewId,
        final: completedSeqs !== undefined,
        silent,
      });
      if (!ack.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: ack.error ?? "reply failed" }],
        };
      }
      if (completedSeqs) {
        for (const completedSeq of completedSeqs) verifierRepairs.delete(`${a.chat_id}:${completedSeq}`);
        for (const [chat, queue] of unansweredSeqsByChat) {
          const remaining = queue.filter((s) => !completedSeqs.includes(s));
          if (remaining.length) unansweredSeqsByChat.set(chat, remaining);
          else unansweredSeqsByChat.delete(chat);
        }
      }
      // ok:true + error = egress sent but commitment gate rejected an update;
      // surface it so the lane can resubmit with due_at/no_deadline.
      const ackNote = ack.error ? `\n\n${ack.error}` : "";
      return { content: [{ type: "text", text: (silent ? "silent-ack (nothing posted)" : ack.id) + ackNote }] };
    };
    return scoped ? withVerifierSerial(`${scoped.chatId}:${scoped.seq}`, sendReply) : sendReply();
  }
  // POC sink: append to a log file.
  appendFileSync(
    REPLY_LOG,
    `${JSON.stringify({
      type: "reply",
      sessionKey: SESSION_KEY,
      chat_id: a.chat_id,
      text: a.text,
      reply_to: a.reply_to,
      files: a.files,
      at: new Date().toISOString(),
    })}\n`,
  );
  return { content: [{ type: "text", text: "sent (poc)" }] };
});

// Boot-race guard. Claude silently DROPS channel notifications that arrive before
// it has finished loading the channel ("if the session hasn't loaded your server
// as a channel, events are dropped silently" — channels-reference). A broker that
// replays a PENDING inbound the instant the shim sends hello races claude's boot
// (it is still spawning its other MCP servers), so that first message vanishes.
// The official chat channels never hit this: their messages only arrive after the
// session is already warm. We bridge the gap here — buffer emissions until Claude
// completes the MCP `initialize` handshake (server.oninitialized) plus a short
// grace for its turn loop to be ready, then flush in order. A fallback timer flips
// us ready even if oninitialized never fires, so an inbound can never strand.
const CHANNEL_READY_GRACE_MS = Number(process.env.HERMES_CHANNEL_READY_GRACE_MS ?? "4000");
const CHANNEL_READY_FALLBACK_MS = Number(process.env.HERMES_CHANNEL_READY_FALLBACK_MS ?? "20000");
let channelReady = false;
// `seq` rides along so the broker ack can be DEFERRED until the emission is
// actually flushed to claude (#11): a buffered-only inbound must NOT be acked —
// if this process dies before claude is ready, the row stays `pending` and the
// broker's hello replay redelivers it to the next shim instead of stranding.
const pendingEmissions: Array<{ content: string; meta: Record<string, unknown>; seq?: number }> = [];

/**
 * Claude Code validates `meta` as STRING-valued. One non-string kills the whole
 * notification: the client throws inside its notification handler, Claude never
 * sees the message, and nothing comes back here — a notification is one-way, so
 * the shim acks anyway and the broker marks the row `delivered`. The result is a
 * mute lane with zero alerts (2026/09/06: `meta.inbound_seq = seq` as a number,
 * 65 iMac recycles; the rejection existed ONLY in the client's own MCP log).
 *
 * So coerce at the ONE choke point every emission passes through, rather than
 * trusting each call site to remember — the per-field fix (`String(seq)`) is
 * correct but does nothing for the next field someone adds.
 *
 * null/undefined are DROPPED, not stringified: an absent key reads as absent,
 * whereas the literal "null" would be indistinguishable from real data. Both are
 * rejected by the client today, so dropping can only widen what gets through.
 */
function stringifyMeta(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || v === undefined) continue;
    if (typeof v === "string") {
      out[k] = v;
      continue;
    }
    try {
      out[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
    } catch {
      // Circular / unserialisable — a lossy value still beats a dropped message.
      out[k] = String(v);
    }
  }
  return out;
}

function doEmit(content: string, meta: Record<string, unknown>): void {
  // Inbound -> the ONE parent Claude session. Fire-and-forget per channels-reference.
  server
    .notification({
      method: "notifications/claude/channel",
      params: { content, meta: stringifyMeta(meta) },
    })
    .catch((e) => process.stderr.write(`inbound emit failed: ${e}\n`));
}

function markChannelReady(why: string): void {
  if (channelReady) return;
  channelReady = true;
  if (pendingEmissions.length > 0) {
    process.stderr.write(
      `[shim ${SESSION_KEY}] channel ready (${why}); flushing ${pendingEmissions.length} buffered inbound(s)\n`,
    );
  }
  const drained = pendingEmissions.splice(0, pendingEmissions.length);
  for (const e of drained) {
    doEmit(e.content, e.meta);
    // Flushed to claude → NOW it's truthfully delivered (#11).
    if (e.seq !== undefined) writeFrame({ type: "inbound_ack", sessionKey: SESSION_KEY, seq: e.seq });
  }
}

// Claude finished the MCP initialize handshake → it has registered the channel
// listener. Give its turn loop a short grace, then start delivering.
server.oninitialized = () => {
  setTimeout(() => markChannelReady("initialized+grace"), CHANNEL_READY_GRACE_MS);
};
// Defensive: never strand a buffered inbound if oninitialized never fires.
setTimeout(() => markChannelReady("fallback"), CHANNEL_READY_FALLBACK_MS).unref?.();

function emitInbound(content: string, meta: Record<string, unknown>): void {
  if (!channelReady) {
    pendingEmissions.push({ content, meta });
    return;
  }
  doEmit(content, meta);
}

// ---- broker IPC (length-prefixed JSON over AF_UNIX) ----
// Codec MUST stay byte-identical to src/broker/ipc.ts: 4-byte big-endian uint32
// length prefix + UTF-8 JSON body. Duplicated inline (no src/broker/* import).
// MAX_FRAME_BYTES must match ipc.ts so the two stay wire-compatible.
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

function frame(obj: object): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

function createFrameDecoder(
  onFrame: (msg: Record<string, unknown>) => void,
  onOverflow?: (len: number) => void,
): (chunk: Buffer) => void {
  let buf = Buffer.alloc(0);
  let poisoned = false;
  return (chunk: Buffer) => {
    if (poisoned) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) break;
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        poisoned = true;
        buf = Buffer.alloc(0);
        process.stderr.write(`frame length ${len} exceeds MAX_FRAME_BYTES; tearing down\n`);
        onOverflow?.(len);
        return;
      }
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      try {
        onFrame(JSON.parse(body.toString("utf8")) as Record<string, unknown>);
      } catch (e) {
        process.stderr.write(`frame decode failed: ${e}\n`);
      }
    }
  };
}

let sock: Socket | null = null;
let exactCompletionSupported = false;
let taskStopVersion: unknown;
interface TaskAck { ok: boolean; mode?: "shadow" | "enforce"; error?: string; context?: ReviewContext; profile?: VerifierProfile & { baseUrl?: string }; review?: StoredReview }
const pendingTaskRpc = new Map<string, (ack: TaskAck) => void>();
function rpcTask(type: "task_context" | "task_review", args: object): Promise<TaskAck> {
  const rpcId = `task-${crypto.randomUUID()}`;
  return new Promise(resolve => {
    if (!sock || sock.destroyed) { resolve({ ok: false, error: "broker disconnected" }); return; }
    registerWithDeadline(pendingTaskRpc, rpcId, resolve, { ok: false, error: "task broker ack timeout" });
    writeFrame({ ...args, type, rpcId });
  });
}
const pending = new Map<string, (ack: ReplyAck) => void>();
// Per-chat FIFO of UNANSWERED inbound seqs so the reply tool can correlate each
// reply to the right inbound. A single slot was wrong: two user messages for one
// chat can both reach the shim before Claude's first reply (the runner releases
// its serial lane on the DELIVERED ack, not on the answer), so a single slot let
// message B overwrite A — Claude's reply to A then marked B answered while A was
// stranded 'delivered' forever and replayed as a ghost duplicate after every
// recycle. A FIFO (oldest first) makes reply N answer inbound N in arrival order.
const unansweredSeqsByChat = new Map<string, number[]>();
const inboundTextsByChat = new Map<string, Array<{ seq: number; text: string }>>();
const inboundGenerations = new Map<string, number>();
const verifierRepairs = new Map<string, number>();
const verifierSerials = new Map<string, Promise<void>>();
// Highest inbound seq already EMITTED to the parent Claude session. Seqs are
// monotonic per broker and replay is ordered, so a simple high-water mark
// dedups broker->session delivery: a row pushed live then replayed (or replayed
// twice across reconnects) is emitted to the session exactly once. The DB-layer
// UNIQUE(discord_msg_id) only dedups the Discord->broker leg — this closes the
// session-emission leg (the §4 "duplicate delivery on resume/replay" failure).
let maxEmittedSeq = 0;

interface ReplyAck {
  ok: boolean;
  id: string;
  error?: string;
}

interface CreateThreadAck {
  ok: boolean;
  threadId?: string;
  parentId?: string;
  /** True when the broker injected the `task` as the new thread lane's first
   *  inbound (delegate-to-thread). False/absent = thread exists, task did NOT
   *  hand off — the caller must seed it itself. */
  delegated?: boolean;
  error?: string;
}
const pendingCreateThread = new Map<string, (ack: CreateThreadAck) => void>();

interface ProgressAck {
  ok: boolean;
  error?: string;
}
const pendingProgress = new Map<string, (ack: ProgressAck) => void>();

interface RecallHit {
  ts: string;
  role: string;
  text: string;
}
interface RecallMemoryAck {
  ok: boolean;
  results: RecallHit[];
  error?: string;
}
const pendingRecall = new Map<string, (ack: RecallMemoryAck) => void>();

interface WorkflowWatchAck {
  ok: boolean;
  error?: string;
}
const pendingWorkflowWatch = new Map<string, (ack: WorkflowWatchAck) => void>();

interface HistoryMessage {
  direction: string;
  content: string;
  ts: number;
}
interface FetchHistoryAck {
  ok: boolean;
  messages?: HistoryMessage[];
  error?: string;
}
const pendingFetchHistory = new Map<string, (ack: FetchHistoryAck) => void>();

interface LaneInfo {
  sessionKey: string;
  chatId: string;
  threadName: string | null;
  state: string;
  lastActivityAgo: number;
  lastPongAgo: number;
  oldestOwedAgo: number | null;
}
interface ListLanesAck {
  ok: boolean;
  lanes?: LaneInfo[];
  error?: string;
}
const pendingListLanes = new Map<string, (ack: ListLanesAck) => void>();

interface ScheduleTaskAck {
  ok: boolean;
  id?: number;
  nextFireAt?: number;
  error?: string;
}
const pendingScheduleTask = new Map<string, (ack: ScheduleTaskAck) => void>();

interface ScheduleInfo {
  id: number;
  spec: string;
  prompt: string;
  enabled: boolean;
  nextFireAt: number;
  lastFiredAt: number | null;
  expiresAt: number | null;
}
interface ListSchedulesAck {
  ok: boolean;
  schedules?: ScheduleInfo[];
  error?: string;
}
const pendingListSchedules = new Map<string, (ack: ListSchedulesAck) => void>();

interface CancelScheduleAck {
  ok: boolean;
  error?: string;
}
const pendingCancelSchedule = new Map<string, (ack: CancelScheduleAck) => void>();

interface WatchTaskAck {
  ok: boolean;
  id?: number;
  deadlineAt?: number;
  match?: string;
  standing?: boolean;
  error?: string;
}
const pendingWatchTask = new Map<string, (ack: WatchTaskAck) => void>();

interface WatchInfo {
  id: number;
  kind: string;
  match: string;
  prompt: string;
  note: string | null;
  createdAt: number;
  deadlineAt: number;
  standing?: boolean;
}
interface ListWatchesAck {
  ok: boolean;
  watches?: WatchInfo[];
  error?: string;
}
const pendingListWatches = new Map<string, (ack: ListWatchesAck) => void>();

interface CancelWatchAck {
  ok: boolean;
  error?: string;
}
const pendingCancelWatch = new Map<string, (ack: CancelWatchAck) => void>();

/**
 * Render history rows as readable tool-result text, oldest-first (the broker
 * returns them oldest-first for chronological reading). One line per message:
 * `[ts] (in|out) content`. An explicit "no messages" marker keeps a blank result
 * from reading as an error.
 */
function renderHistory(messages: HistoryMessage[]): string {
  if (!messages || messages.length === 0) {
    return "no messages in history for that chat";
  }
  return messages
    .map((m) => `[${new Date(m.ts).toISOString()}] (${m.direction}) ${m.content}`)
    .join("\n");
}

/**
 * Render list_lanes rows as readable tool-result text, one lane per line
 * (broker order: the main channel lane first, then thread lanes). The thread
 * name IS the lane's task goal; "main" marks the channel lane. An explicit
 * "no lanes" marker keeps a blank result from reading as an error.
 */
function renderLanes(lanes: LaneInfo[]): string {
  if (!lanes || lanes.length === 0) {
    return "no lanes found for this channel";
  }
  return lanes
    .map((l) => {
      const label = l.threadName ? `"${l.threadName}"` : "main";
      const owed = l.oldestOwedAgo === null ? "nothing owed" : `owed ${l.oldestOwedAgo}s`;
      return `- ${label} [${l.state}] chat=${l.chatId} · active ${l.lastActivityAgo}s ago · pong ${l.lastPongAgo}s ago · ${owed}`;
    })
    .join("\n");
}

/**
 * Render schedule rows as readable tool-result text, one per line. Times as ISO
 * so the lane can reason about them; the prompt is truncated to keep the result
 * scannable. An explicit "none" marker keeps a blank result from reading as an
 * error.
 */
function renderSchedules(schedules: ScheduleInfo[]): string {
  if (!schedules || schedules.length === 0) {
    return "no schedules registered for this session";
  }
  return schedules
    .map((s) => {
      const head = s.prompt.length > 80 ? `${s.prompt.slice(0, 77)}...` : s.prompt;
      const last = s.lastFiredAt === null ? "never fired" : `last fired ${new Date(s.lastFiredAt).toISOString()}`;
      const expiry = s.expiresAt === null ? "" : ` · expires ${new Date(s.expiresAt).toISOString()}`;
      return `- #${s.id} ${s.spec} [${s.enabled ? "on" : "off"}] · next ${new Date(s.nextFireAt).toISOString()} · ${last}${expiry} · "${head}"`;
    })
    .join("\n");
}

/**
 * Render open watch rows as readable tool-result text, one per line. Deadline as
 * ISO so the lane can reason about it; the prompt is truncated to keep the
 * result scannable. An explicit "none" marker keeps a blank result from reading
 * as an error.
 */
function renderWatches(watches: WatchInfo[]): string {
  if (!watches || watches.length === 0) {
    return "no open watches for this session";
  }
  return watches
    .map((w) => {
      const head = w.prompt.length > 80 ? `${w.prompt.slice(0, 77)}...` : w.prompt;
      const note = w.note ? ` · ${w.note}` : "";
      const when = w.standing ? "standing" : `deadline ${new Date(w.deadlineAt).toISOString()}`;
      return `- #${w.id} ${w.kind} ${w.match} · ${when}${note} · "${head}"`;
    })
    .join("\n");
}

/**
 * Render recall hits as readable tool-result text, newest-first (the broker
 * already returns them newest-first). One line per hit: `[ts] (role) snippet`.
 * An explicit "no matches" marker keeps a blank result from reading as an error.
 */
function renderRecallResults(results: RecallHit[]): string {
  if (!results || results.length === 0) {
    return "no matches in memory or past conversation for that query";
  }
  return results.map((h) => `[${h.ts}] (${h.role}) ${h.text}`).join("\n");
}

/** Append an inbound seq to a chat's unanswered FIFO (newest at the tail). */
function trackInboundSeqFor(chatId: string, seq: number, content: string): void {
  const q = unansweredSeqsByChat.get(chatId);
  if (q) q.push(seq);
  else unansweredSeqsByChat.set(chatId, [seq]);
  const history = inboundTextsByChat.get(chatId) ?? [];
  history.push({ seq, text: content.slice(0, 4000) });
  inboundTextsByChat.set(chatId, history.slice(-12));
  inboundGenerations.set(chatId, (inboundGenerations.get(chatId) ?? 0) + 1);
}

/**
 * Read the OLDEST unanswered inbound seq for a chat WITHOUT consuming it (consume
 * only on egress success). Oldest-first so reply N answers inbound N in arrival
 * order — a later pipelined inbound can't steal an earlier message's reply.
 */
function peekInboundSeqFor(chatId: string): number | undefined {
  return unansweredSeqsByChat.get(chatId)?.[0];
}

/** Drop the oldest unanswered inbound seq for a chat (after a confirmed answer). */
function clearInboundSeqFor(chatId: string): void {
  const q = unansweredSeqsByChat.get(chatId);
  if (!q) return;
  q.shift();
  if (q.length === 0) unansweredSeqsByChat.delete(chatId);
}

function readExecutionEvidence(maxChars: number): string {
  const path = process.env.HERMES_TRANSCRIPT_PATH;
  if (!path) return "";
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, TRANSCRIPT_EVIDENCE_TAIL_BYTES);
    if (length <= 0) return "";
    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, size - length);
    return executionEvidenceDigest(buffer.toString("utf8", 0, bytesRead), maxChars);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function recordVerifierEvent(
  profile: VerifierProfile,
  seq: number,
  candidateHash: string,
  repairCount: number,
  verdict: VerifierEvent["verdict"],
  reason: VerifierEventReason,
  latencyMs: number,
  errorCode?: VerifierErrorCode,
): void {
  try {
    appendVerifierEvent(profile.stateRoot, {
      timestamp: new Date().toISOString(),
      seq,
      mode: profile.mode,
      verdict,
      reason,
      latencyMs,
      model: profile.model,
      candidateHash,
      repairCount,
      errorCode,
    });
  } catch {}
}

async function withVerifierSerial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = verifierSerials.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  verifierSerials.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (verifierSerials.get(key) === tail) verifierSerials.delete(key);
  }
}

async function verifyFinalReply(
  payload: { chatId: string; seq: number },
  context: { candidate: string; inbounds: Array<{ seq: number; text: string }>; generation: number },
): Promise<{ action: "send" | "retry"; feedback?: string }> {
  const profile = loadVerifierProfile(VERIFIER_PROFILE_PATH, SESSION_KEY, payload.chatId);
  if (!profile) return { action: "send" };

  const candidateHash = createHash("sha256").update(context.candidate).digest("hex");
  const repairKey = `${payload.chatId}:${payload.seq}`;
  const repairCount = verifierRepairs.get(repairKey) ?? 0;
  const startedAt = Date.now();
  let judgment;
  try {
    judgment = await judgeCandidate(
      {
        originalGoal: context.inbounds[0]?.text ?? "",
        laterInstructions: context.inbounds.slice(1).map((inbound) => inbound.text),
        candidate: context.candidate,
        evidenceDigest: readExecutionEvidence(profile.maxEvidenceChars),
        seq: payload.seq,
        repairCount,
      },
      profile,
      process.env,
    );
  } catch (error) {
    const errorCode = error instanceof VerifierError ? error.code : "transport";
    recordVerifierEvent(
      profile,
      payload.seq,
      candidateHash,
      repairCount,
      "error",
      "judge_error",
      Date.now() - startedAt,
      errorCode,
    );
    return completionGateAction({
      judgment: { verdict: "complete", reason: "" },
      mode: profile.mode,
      repairCount,
      generationChanged: (inboundGenerations.get(payload.chatId) ?? 0) !== context.generation,
    });
  }

  const latencyMs = Date.now() - startedAt;
  const eventReason: VerifierEventReason =
    judgment.verdict === "complete"
      ? "judge_complete"
      : judgment.verdict === "incomplete"
        ? "judge_incomplete"
        : "judge_needs_input";
  recordVerifierEvent(
    profile,
    payload.seq,
    candidateHash,
    repairCount,
    judgment.verdict,
    eventReason,
    latencyMs,
  );
  const generationChanged = (inboundGenerations.get(payload.chatId) ?? 0) !== context.generation;
  const decision = completionGateAction({
    judgment,
    mode: profile.mode,
    repairCount,
    generationChanged,
  });
  if (decision.repairExhausted) {
    recordVerifierEvent(
      profile,
      payload.seq,
      candidateHash,
      repairCount,
      judgment.verdict,
      "repair_exhausted",
      latencyMs,
    );
  }
  if (decision.blocked) {
    verifierRepairs.set(repairKey, 1);
    recordVerifierEvent(
      profile,
      payload.seq,
      candidateHash,
      1,
      judgment.verdict,
      "candidate_blocked",
      latencyMs,
    );
  }
  return decision;
}

function writeFrame(obj: object): void {
  const s = sock;
  if (!s || s.destroyed) return;
  s.write(frame(obj));
}

// An RPC that gets no ack must NOT await forever: if the broker received the
// frame but never acks (e.g. its per-lane egress chain is wedged), the MCP tool
// call would hang the whole Claude turn while the shim keeps answering pings —
// invisible to every watchdog. Each rpc arms this deadline; on expiry it deletes
// the pending entry and resolves ok:false so the turn surfaces an error instead.
const RPC_ACK_TIMEOUT_MS = Number(process.env.HERMES_RPC_ACK_TIMEOUT_MS ?? "90000");

/**
 * Register `resolve` in `map` under `rpcId` and arm an ack deadline. Returns a
 * wrapped resolver that the ack handler stores so resolving (via ack) cancels
 * the timer; if the timer fires first it removes the entry and resolves with the
 * provided timeout value. Single-shot either way.
 */
function registerWithDeadline<T>(
  map: Map<string, (ack: T) => void>,
  rpcId: string,
  resolve: (ack: T) => void,
  onTimeout: T,
): void {
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    map.delete(rpcId);
    process.stderr.write(`[shim ${SESSION_KEY}] rpc ${rpcId} ack timeout after ${RPC_ACK_TIMEOUT_MS}ms\n`);
    resolve(onTimeout);
  }, RPC_ACK_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
  map.set(rpcId, (ack: T) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(ack);
  });
}

function rpcReply(args: {
  chat_id: string;
  text: string;
  reply_to?: string;
  files?: string[];
  seq?: number;
  final?: boolean;
  silent?: boolean;
  completed_seqs?: number[];
  commitments?: unknown;
  task_review_id?: string;
}): Promise<ReplyAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ReplyAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, id: "", error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pending, rpcId, resolve, {
      ok: false,
      id: "",
      error: "broker ack timeout",
    });
    writeFrame({
      type: "reply",
      sessionKey: SESSION_KEY,
      rpcId,
      chat_id: args.chat_id,
      text: args.text,
      reply_to: args.reply_to,
      files: args.files,
      seq: args.seq,
      final: args.final,
      silent: args.silent,
      completed_seqs: args.completed_seqs,
      commitments: args.commitments,
      task_review_id: args.task_review_id,
    });
  });
}

function rpcCreateThread(args: {
  parent_chat_id: string;
  name: string;
  seed_text?: string;
  task?: string;
  seq?: number;
}): Promise<CreateThreadAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<CreateThreadAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingCreateThread, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({
      type: "create_thread",
      sessionKey: SESSION_KEY,
      rpcId,
      parent_chat_id: args.parent_chat_id,
      name: args.name,
      seed_text: args.seed_text,
      // Delegate-to-thread: the broker injects this as the new thread lane's
      // first inbound (spawning that lane) when present.
      task: args.task,
      // The parent inbound this create_thread answers — the broker marks that row
      // answered on success so it doesn't replay (and re-create the thread) forever.
      seq: args.seq,
    });
  });
}

function rpcProgress(args: { chat_id: string; text: string }): Promise<ProgressAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ProgressAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingProgress, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({ type: "progress", sessionKey: SESSION_KEY, rpcId, chat_id: args.chat_id, text: args.text });
  });
}

function rpcRecallMemory(args: { query: string; limit: number }): Promise<RecallMemoryAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<RecallMemoryAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, results: [], error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingRecall, rpcId, resolve, {
      ok: false,
      results: [],
      error: "broker ack timeout",
    });
    writeFrame({
      type: "recall_memory",
      sessionKey: SESSION_KEY,
      rpcId,
      query: args.query,
      limit: args.limit,
    });
  });
}

function rpcWorkflowWatch(args: {
  run_dir: string;
  chat_id: string;
  label?: string;
}): Promise<WorkflowWatchAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<WorkflowWatchAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingWorkflowWatch, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({
      type: "workflow_watch",
      sessionKey: SESSION_KEY,
      rpcId,
      run_dir: args.run_dir,
      chat_id: args.chat_id,
      label: args.label,
    });
  });
}

function rpcFetchHistory(args: {
  chat_id: string;
  limit?: number;
}): Promise<FetchHistoryAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<FetchHistoryAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingFetchHistory, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({
      type: "fetch_history",
      sessionKey: SESSION_KEY,
      rpcId,
      chat_id: args.chat_id,
      limit: args.limit,
    });
  });
}

function rpcListLanes(): Promise<ListLanesAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ListLanesAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingListLanes, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    // No scope argument on purpose: the broker resolves the family from the
    // AUTHED sessionKey (hello-bound), so this lane can only ever see its own
    // channel's lanes.
    writeFrame({ type: "list_lanes", sessionKey: SESSION_KEY, rpcId });
  });
}

let scheduleCreationVersion: unknown;

function rpcScheduleTask(args: {
  spec: string;
  prompt: string;
  expires_at?: string | number;
  creation_key?: string;
}): Promise<ScheduleTaskAck> {
  // Version skew is not a reason to refuse the duty. A broker that predates
  // creation receipts ignores the extra field and registers the schedule as it
  // always did; we only lose the dedupe guarantee, and we say so.
  if (scheduleCreationVersion !== 1 && args.creation_key !== undefined) {
    process.stderr.write(`[shim ${SESSION_KEY}] broker does not advertise schedule creation receipts; creation is UNGUARDED against retry/replay duplicates\n`);
  }
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ScheduleTaskAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingScheduleTask, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({
      type: "schedule_task",
      sessionKey: SESSION_KEY,
      rpcId,
      spec: args.spec,
      prompt: args.prompt,
      expires_at: args.expires_at,
      creation_key: args.creation_key,
    });
  });
}

function rpcListSchedules(): Promise<ListSchedulesAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ListSchedulesAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingListSchedules, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    // No sessionKey scoping argument on purpose: the broker lists under the
    // AUTHED sessionKey only (hello-bound), same model as list_lanes.
    writeFrame({ type: "list_schedules", sessionKey: SESSION_KEY, rpcId });
  });
}

function rpcCancelSchedule(args: { id: number }): Promise<CancelScheduleAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<CancelScheduleAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingCancelSchedule, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({ type: "cancel_schedule", sessionKey: SESSION_KEY, rpcId, id: args.id });
  });
}

let watchVersion: unknown;
/** Optional watch capabilities the broker advertised in hello_ack. */
let watchFeatures: string[] = [];

function rpcWatchTask(args: {
  kind: string;
  match: Record<string, unknown>;
  prompt: string;
  deadline?: string | number;
  note?: string;
  creation_key?: string;
  standing?: boolean;
}): Promise<WatchTaskAck> {
  // Unlike schedule_task, refuse outright on version skew: an older broker logs
  // watch_task as an unknown frame and never acks, so proceeding would hang the
  // turn for the full ack timeout and then fail anyway — with the lane having
  // meanwhile believed it was covered.
  if (watchVersion !== 1) {
    return Promise.resolve({
      ok: false,
      error: "this broker has no watch support; use schedule_task for a periodic check instead",
    });
  }
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<WatchTaskAck>((resolve) => {
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingWatchTask, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({
      type: "watch_task",
      sessionKey: SESSION_KEY,
      rpcId,
      kind: args.kind,
      match: args.match,
      prompt: args.prompt,
      deadline: args.deadline,
      note: args.note,
      creation_key: args.creation_key,
      standing: args.standing,
    });
  });
}

function rpcListWatches(): Promise<ListWatchesAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<ListWatchesAck>((resolve) => {
    if (watchVersion !== 1) {
      resolve({ ok: false, error: "this broker has no watch support" });
      return;
    }
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingListWatches, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    // No scoping argument on purpose: the broker lists under the AUTHED
    // sessionKey only (hello-bound), same model as list_schedules.
    writeFrame({ type: "list_watches", sessionKey: SESSION_KEY, rpcId });
  });
}

function rpcCancelWatch(args: { id: number }): Promise<CancelWatchAck> {
  const rpcId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise<CancelWatchAck>((resolve) => {
    if (watchVersion !== 1) {
      resolve({ ok: false, error: "this broker has no watch support" });
      return;
    }
    if (!sock || sock.destroyed) {
      resolve({ ok: false, error: "broker socket not connected" });
      return;
    }
    registerWithDeadline(pendingCancelWatch, rpcId, resolve, {
      ok: false,
      error: "broker ack timeout",
    });
    writeFrame({ type: "cancel_watch", sessionKey: SESSION_KEY, rpcId, id: args.id });
  });
}

function handleFrame(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case "hello_ack": {
      exactCompletionSupported = msg.completionScope === "exact-v1";
      taskStopVersion = msg.taskStopVersion;
      scheduleCreationVersion = msg.scheduleCreationVersion;
      watchVersion = msg.watchVersion;
      watchFeatures = Array.isArray(msg.watchFeatures)
        ? msg.watchFeatures.filter((f): f is string => typeof f === "string")
        : [];
      // Reset backoff ONLY after the broker has VERIFIED our token (hello_ack),
      // not on bare TCP connect. A shim holding a rotated/stale token connects
      // fine but is rejected at hello (socket destroyed); resetting on connect
      // would pin the delay at BACKOFF_BASE_MS and hammer the broker in a tight
      // reject loop. Resetting here keeps an auth-rejected loop doubling toward
      // BACKOFF_MAX_MS.
      backoffMs = BACKOFF_BASE_MS;
      const replayCount = typeof msg.replayCount === "number" ? msg.replayCount : 0;
      process.stderr.write(`[shim ${SESSION_KEY}] hello_ack (replayCount=${replayCount})\n`);
      break;
    }
    case "inbound": {
      const seq = typeof msg.seq === "number" ? msg.seq : undefined;
      const content = typeof msg.content === "string" ? msg.content : "";
      const meta = (msg.meta && typeof msg.meta === "object" ? msg.meta : {}) as Record<
        string,
        unknown
      >;
      const chatId = typeof meta.chat_id === "string" ? meta.chat_id : undefined;
      // Dedup broker->session emission by high-water mark: a row delivered live
      // and then replayed (e.g. shim dropped before acking, reconnected) must
      // NOT be shown to Claude twice.
      const alreadyEmitted = seq !== undefined && seq <= maxEmittedSeq;
      if (seq !== undefined) meta.inbound_seq = String(seq);
      if (!alreadyEmitted) {
        if (chatId !== undefined && seq !== undefined) trackInboundSeqFor(chatId, seq, content);
        if (seq !== undefined) maxEmittedSeq = seq;
        if (!channelReady) {
          // Claude hasn't registered the channel listener yet — buffer, and DEFER
          // the ack until the flush actually emits it (#11). Acking a buffered-only
          // inbound would mark the row delivered while claude may never see it.
          pendingEmissions.push({ content, meta, seq });
          break;
        }
        emitInbound(content, meta);
      }
      // Emitted now (or a replay of one already emitted) → ack so the broker marks
      // the row delivered and resolves awaitDelivered (idempotent on a re-ack).
      if (seq !== undefined) {
        writeFrame({ type: "inbound_ack", sessionKey: SESSION_KEY, seq });
      }
      break;
    }
    case "task_context_ack":
    case "task_review_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingTaskRpc.get(rpcId);
      if (resolve) { pendingTaskRpc.delete(rpcId); resolve(msg as unknown as TaskAck); }
      break;
    }
    case "reply_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pending.get(rpcId);
      if (resolve) {
        pending.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          id: typeof msg.id === "string" ? msg.id : "",
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "create_thread_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingCreateThread.get(rpcId);
      if (resolve) {
        pendingCreateThread.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          threadId: typeof msg.threadId === "string" ? msg.threadId : undefined,
          parentId: typeof msg.parentId === "string" ? msg.parentId : undefined,
          delegated: msg.delegated === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "progress_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingProgress.get(rpcId);
      if (resolve) {
        pendingProgress.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "recall_memory_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingRecall.get(rpcId);
      if (resolve) {
        pendingRecall.delete(rpcId);
        const results = Array.isArray(msg.results)
          ? (msg.results as unknown[])
              .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
              .map((r) => ({
                ts: typeof r.ts === "string" ? r.ts : "",
                role: typeof r.role === "string" ? r.role : "",
                text: typeof r.text === "string" ? r.text : "",
              }))
          : [];
        resolve({
          ok: msg.ok === true,
          results,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "workflow_watch_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingWorkflowWatch.get(rpcId);
      if (resolve) {
        pendingWorkflowWatch.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "fetch_history_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingFetchHistory.get(rpcId);
      if (resolve) {
        pendingFetchHistory.delete(rpcId);
        const messages = Array.isArray(msg.messages)
          ? (msg.messages as unknown[])
              .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
              .map((m) => ({
                direction: typeof m.direction === "string" ? m.direction : "",
                content: typeof m.content === "string" ? m.content : "",
                ts: typeof m.ts === "number" ? m.ts : 0,
              }))
          : undefined;
        resolve({
          ok: msg.ok === true,
          messages,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "list_lanes_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingListLanes.get(rpcId);
      if (resolve) {
        pendingListLanes.delete(rpcId);
        const lanes = Array.isArray(msg.lanes)
          ? (msg.lanes as unknown[])
              .filter((l): l is Record<string, unknown> => !!l && typeof l === "object")
              .map((l) => ({
                sessionKey: typeof l.sessionKey === "string" ? l.sessionKey : "",
                chatId: typeof l.chatId === "string" ? l.chatId : "",
                threadName: typeof l.threadName === "string" ? l.threadName : null,
                state: typeof l.state === "string" ? l.state : "",
                lastActivityAgo: typeof l.lastActivityAgo === "number" ? l.lastActivityAgo : 0,
                lastPongAgo: typeof l.lastPongAgo === "number" ? l.lastPongAgo : 0,
                oldestOwedAgo: typeof l.oldestOwedAgo === "number" ? l.oldestOwedAgo : null,
              }))
          : undefined;
        resolve({
          ok: msg.ok === true,
          lanes,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "schedule_task_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingScheduleTask.get(rpcId);
      if (resolve) {
        pendingScheduleTask.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          id: typeof msg.id === "number" ? msg.id : undefined,
          nextFireAt: typeof msg.nextFireAt === "number" ? msg.nextFireAt : undefined,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "list_schedules_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingListSchedules.get(rpcId);
      if (resolve) {
        pendingListSchedules.delete(rpcId);
        const schedules = Array.isArray(msg.schedules)
          ? (msg.schedules as unknown[])
              .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
              .map((s) => ({
                id: typeof s.id === "number" ? s.id : 0,
                spec: typeof s.spec === "string" ? s.spec : "",
                prompt: typeof s.prompt === "string" ? s.prompt : "",
                enabled: s.enabled === true,
                nextFireAt: typeof s.nextFireAt === "number" ? s.nextFireAt : 0,
                lastFiredAt: typeof s.lastFiredAt === "number" ? s.lastFiredAt : null,
                expiresAt: typeof s.expiresAt === "number" ? s.expiresAt : null,
              }))
          : undefined;
        resolve({
          ok: msg.ok === true,
          schedules,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "cancel_schedule_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingCancelSchedule.get(rpcId);
      if (resolve) {
        pendingCancelSchedule.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "watch_task_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingWatchTask.get(rpcId);
      if (resolve) {
        pendingWatchTask.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          id: typeof msg.id === "number" ? msg.id : undefined,
          deadlineAt: typeof msg.deadlineAt === "number" ? msg.deadlineAt : undefined,
          match: typeof msg.match === "string" ? msg.match : undefined,
          standing: msg.standing === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "list_watches_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingListWatches.get(rpcId);
      if (resolve) {
        pendingListWatches.delete(rpcId);
        const watches = Array.isArray(msg.watches)
          ? (msg.watches as unknown[])
              .filter((w): w is Record<string, unknown> => !!w && typeof w === "object")
              .map((w) => ({
                id: typeof w.id === "number" ? w.id : 0,
                kind: typeof w.kind === "string" ? w.kind : "",
                match: typeof w.match === "string" ? w.match : "",
                prompt: typeof w.prompt === "string" ? w.prompt : "",
                note: typeof w.note === "string" ? w.note : null,
                createdAt: typeof w.createdAt === "number" ? w.createdAt : 0,
                deadlineAt: typeof w.deadlineAt === "number" ? w.deadlineAt : 0,
                standing: w.standing === true,
              }))
          : undefined;
        resolve({
          ok: msg.ok === true,
          watches,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "cancel_watch_ack": {
      const rpcId = typeof msg.rpcId === "string" ? msg.rpcId : "";
      const resolve = pendingCancelWatch.get(rpcId);
      if (resolve) {
        pendingCancelWatch.delete(rpcId);
        resolve({
          ok: msg.ok === true,
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      break;
    }
    case "ping": {
      const ts = typeof msg.ts === "number" ? msg.ts : Date.now();
      writeFrame({ type: "pong", sessionKey: SESSION_KEY, ts });
      break;
    }
    default:
      process.stderr.write(`[shim ${SESSION_KEY}] unknown frame type: ${String(msg.type)}\n`);
  }
}

// Capped exponential backoff reconnect — NEVER hard-exit (per-session isolation).
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 10_000;
let backoffMs = BACKOFF_BASE_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBroker();
  }, delay);
  reconnectTimer.unref?.();
}

function failAllPending(reason: string): void {
  for (const [rpcId, resolve] of pending) {
    pending.delete(rpcId);
    resolve({ ok: false, id: "", error: reason });
  }
  for (const [rpcId, resolve] of pendingCreateThread) {
    pendingCreateThread.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingProgress) {
    pendingProgress.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingRecall) {
    pendingRecall.delete(rpcId);
    resolve({ ok: false, results: [], error: reason });
  }
  for (const [rpcId, resolve] of pendingWorkflowWatch) {
    pendingWorkflowWatch.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingFetchHistory) {
    pendingFetchHistory.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingListLanes) {
    pendingListLanes.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingScheduleTask) {
    pendingScheduleTask.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingListSchedules) {
    pendingListSchedules.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingCancelSchedule) {
    pendingCancelSchedule.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingWatchTask) {
    pendingWatchTask.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingListWatches) {
    pendingListWatches.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
  for (const [rpcId, resolve] of pendingCancelWatch) {
    pendingCancelWatch.delete(rpcId);
    resolve({ ok: false, error: reason });
  }
}

function connectBroker(): void {
  exactCompletionSupported = false;
  const decode = createFrameDecoder(handleFrame, () => {
    // Oversized frame from the broker: destroy + let 'close' schedule reconnect.
    try {
      sock?.destroy();
    } catch {
      // already gone
    }
  });
  const s = connect(SOCK);
  sock = s;

  s.on("connect", () => {
    // NB: do NOT reset backoff here — a stale-token shim connects fine then gets
    // rejected at hello. Backoff is reset in the 'hello_ack' case (post-auth).
    process.stderr.write(`[shim ${SESSION_KEY}] connected to broker ${SOCK}\n`);
    writeFrame({ type: "hello", sessionKey: SESSION_KEY, token: TOKEN, shimPid: process.pid });
  });

  s.on("data", (d: Buffer) => decode(d));

  s.on("error", (e: Error) => {
    process.stderr.write(`[shim ${SESSION_KEY}] socket error: ${e.message}\n`);
    // 'close' fires after 'error'; reconnect is scheduled there.
  });

  s.on("close", () => {
    process.stderr.write(`[shim ${SESSION_KEY}] socket closed; scheduling reconnect\n`);
    sock = null;
    exactCompletionSupported = false;
    scheduleCreationVersion = undefined;
    watchVersion = undefined;
    watchFeatures = [];
    failAllPending("broker socket closed");
    scheduleReconnect();
  });
}

process.on("unhandledRejection", (e) => process.stderr.write(`unhandledRejection ${e}\n`));
process.on("uncaughtException", (e) => process.stderr.write(`uncaughtException ${e}\n`));

await server.connect(new StdioServerTransport());

if (BROKER_MODE) {
  connectBroker();
} else {
  // POC: prove the round-trip by pushing one inbound a moment after boot.
  setTimeout(() => {
    emitInbound(
      "PING from Hermes POC smoke test. Reply with the reply tool now: chat_id=POC_CHAT, text=pong.",
      { chat_id: "POC_CHAT", message_id: "1", user: "smoke-test" },
    );
  }, 2500);
}
