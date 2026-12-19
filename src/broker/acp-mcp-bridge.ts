#!/usr/bin/env bun
/**
 * MCP stdio tool bridge exposed to ACP agents (`agy acp`, `codex-acp`) via
 * `session/new` / `session/resume` `mcpServers`.
 *
 * The parent `acp-lane-worker` owns the single authenticated `HERMES_BROKER_SOCK`
 * connection for this lane (`conns` in `ipc.ts` is 1:1 per `sessionKey`). This
 * bridge forwards MCP tool invocations over a private per-lane AF_UNIX socket
 * (`HERMES_ACP_BRIDGE_SOCK`) so the ACP agent gets full Hermes tool parity
 * (`reply`, `progress`, `fetch_history`, `recall_memory`, `schedule_task`,
 * `watch_task`, `create_thread`, `list_lanes`, `workflow_watch`) without
 * competing for the broker session token.
 */
import { connect } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createFrameDecoder, frame } from "./ipc";

export interface BridgeToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface BridgeToolCallResponse {
  id: string;
  isError?: boolean;
  text: string;
}

const BRIDGE_SOCK = process.env.HERMES_ACP_BRIDGE_SOCK ?? "";
const CALL_TIMEOUT_MS = 95_000;

export const ACP_HERMES_TOOLS = [
  {
    name: "reply",
    description:
      "Send a message (or file attachment) back to the originating Discord/Telegram chat. " +
      "You can either call `reply` explicitly (for example to attach `files`, send an intermediate " +
      "`final:false` update, or `silent:true` ack), OR simply write your final response normally " +
      "at the end of your turn (the Hermes ACP host automatically delivers your final turn prose " +
      "if you have not already closed the inbound via `reply` with `final:true`). " +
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
        chat_id: { type: "string", description: "Target chat_id from the <channel> header" },
        text: { type: "string", description: "Message body to send" },
        reply_to: { type: "string", description: "Optional message_id to quote-reply to" },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional absolute file paths to upload as attachments",
        },
        final: {
          type: "boolean",
          description: "true (default) closes the inbound; false sends an interim message",
        },
        silent: {
          type: "boolean",
          description: "true closes the inbound without posting visible chat text",
        },
        completed_seqs: {
          type: "array",
          items: { type: "number" },
          description: "Optional explicit inbound_seq numbers completed by this final reply",
        },
        commitments: {
          type: "array",
          maxItems: 20,
          description:
            "Commitment ledger updates: what this lane opened/finished/is blocked on. done requires evidence.",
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
    name: "progress",
    description:
      "Show or update a single live status line in the chat during a multi-step turn " +
      "(edits in place, auto-cleared when the final reply goes out).",
    inputSchema: {
      type: "object",
      required: ["chat_id", "text"],
      properties: {
        chat_id: { type: "string", description: "Chat id from the <channel> header" },
        text: { type: "string", description: "Short status line (e.g. '🔍 查緊資料…')" },
      },
    },
  },
  {
    name: "recall_memory",
    description:
      "Search durable memory and past conversation history in this channel/project. " +
      "Call this first when you need prior context, decisions, or earlier messages.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Keywords to search memory and chat history" },
        limit: { type: "number", description: "Max hits (default 8, 1..20)" },
      },
    },
  },
  {
    name: "fetch_history",
    description: "Fetch recent chronological messages in a chat from the broker log.",
    inputSchema: {
      type: "object",
      required: ["chat_id"],
      properties: {
        chat_id: { type: "string", description: "Chat id to read recent messages from" },
        limit: { type: "number", description: "Number of recent messages (default 20, max 100)" },
      },
    },
  },
  {
    name: "list_lanes",
    description: "List active broker lanes (main channel and threads) in this workspace.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "create_thread",
    description:
      "Create a Discord thread under `chat_id`, optionally delegating `task` to spawn a dedicated thread lane.",
    inputSchema: {
      type: "object",
      required: ["chat_id", "name"],
      properties: {
        chat_id: { type: "string", description: "Parent channel or sibling thread id" },
        name: { type: "string", description: "Thread title (<= 100 chars)" },
        seed_text: { type: "string", description: "Optional first visible message in the thread" },
        task: { type: "string", description: "Optional delegated task prompt for the new thread lane" },
      },
    },
  },
  {
    name: "schedule_task",
    description:
      "Register a persistent broker schedule (`every:<seconds>` >= 60 or `daily:HH:MM`) that survives lane recycles and daemon restarts.",
    inputSchema: {
      type: "object",
      required: ["spec", "prompt"],
      properties: {
        spec: { type: "string", description: "every:<seconds> (>= 60) or daily:HH:MM" },
        prompt: { type: "string", description: "Self-contained prompt injected at each fire" },
        expires_at: { type: "string", description: "Optional ISO timestamp or epoch ms expiry" },
        creation_key: { type: "string", description: "Stable deduplication key for this schedule" },
      },
    },
  },
  {
    name: "list_schedules",
    description: "List recurring schedules owned by this session.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "cancel_schedule",
    description: "Cancel a recurring schedule owned by this session by numeric id.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "number", description: "Schedule id from list_schedules / schedule_task" },
      },
    },
  },
  {
    name: "watch_task",
    description:
      "Register an event-driven watch (e.g. `kind: 'email'`) that wakes this session as soon as a matching item arrives.",
    inputSchema: {
      type: "object",
      required: ["kind", "match", "prompt"],
      properties: {
        kind: { type: "string", enum: ["email"], description: "Event kind to watch" },
        match: {
          type: "object",
          properties: {
            account: { type: "string" },
            from: { type: "string" },
            subject: { type: "string" },
            thread_id: { type: "string" },
            from_regex: { type: "string" },
            subject_regex: { type: "string" },
          },
        },
        prompt: { type: "string", description: "Prompt injected when the watch fires or times out" },
        standing: { type: "boolean", description: "true = standing watch (never expires)" },
        deadline: { type: "string", description: "Optional ISO date or epoch ms deadline" },
        note: { type: "string", description: "Optional note for list_watches" },
        creation_key: { type: "string", description: "Stable deduplication key" },
      },
    },
  },
  {
    name: "list_watches",
    description: "List open event watches owned by this session.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "cancel_watch",
    description: "Cancel an open event watch owned by this session by numeric id.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "number", description: "Watch id from list_watches / watch_task" },
      },
    },
  },
  {
    name: "workflow_watch",
    description: "Relay live multi-agent workflow progress from `run_dir` to `chat_id`.",
    inputSchema: {
      type: "object",
      required: ["run_dir", "chat_id"],
      properties: {
        run_dir: { type: "string", description: "Workflow transcript directory" },
        chat_id: { type: "string", description: "Target chat id" },
        label: { type: "string", description: "Optional workflow label" },
      },
    },
  },
] as const;

function callWorkerBridge(req: BridgeToolCallRequest): Promise<BridgeToolCallResponse> {
  if (!BRIDGE_SOCK) {
    return Promise.resolve({
      id: req.id,
      isError: true,
      text: "HERMES_ACP_BRIDGE_SOCK is not set",
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const sock = connect(BRIDGE_SOCK);
    const finish = (res: BridgeToolCallResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(res);
    };
    const timer = setTimeout(() => {
      finish({ id: req.id, isError: true, text: "Hermes ACP bridge timeout" });
    }, CALL_TIMEOUT_MS);
    timer.unref?.();

    const decode = createFrameDecoder(
      (raw) => {
        const msg = raw as unknown as BridgeToolCallResponse;
        if (msg && msg.id === req.id) {
          finish({
            id: req.id,
            isError: msg.isError === true,
            text: typeof msg.text === "string" ? msg.text : "",
          });
        }
      },
      () => finish({ id: req.id, isError: true, text: "Hermes ACP bridge frame overflow" }),
    );

    sock.on("connect", () => {
      sock.write(frame(req));
    });
    sock.on("data", decode);
    sock.on("error", (err) => {
      finish({ id: req.id, isError: true, text: `Hermes ACP bridge error: ${err.message}` });
    });
    sock.on("close", () => {
      finish({ id: req.id, isError: true, text: "Hermes ACP bridge closed before replying" });
    });
  });
}

async function runBridgeServer(): Promise<void> {
  const server = new Server(
    { name: "hermes", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Hermes broker tools for Discord/Telegram lanes (reply, progress, recall_memory, fetch_history, schedules, watches, threads).",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...ACP_HERMES_TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const args =
      req.params.arguments && typeof req.params.arguments === "object"
        ? (req.params.arguments as Record<string, unknown>)
        : {};
    const res = await callWorkerBridge({
      id,
      name: req.params.name,
      arguments: args,
    });
    return {
      isError: res.isError === true ? true : undefined,
      content: [{ type: "text", text: res.text }],
    };
  });

  await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
  await runBridgeServer();
}
