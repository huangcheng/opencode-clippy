import { TipsEngine, getIPCPath } from "@opencode-clippy/shared";
import * as net from "net";

// ============================================================
// Plugin — uses Unix socket / named pipe (no WebSocket, no ws dependency)
//
// OpenCode v2 plugin API: the module must default-export
//   { id: string, setup: (ctx) => void | cleanup }
//
// The widget speaks the v1 event vocabulary, so this gateway
// translates v2 into those names:
//   ctx.tool.hook("execute.before")   -> tool.execute.before
//   ctx.tool.hook("execute.after")    -> tool.execute.after (error on failure)
//   ctx.permission.hook("evaluate")   -> permission.asked (when the user is asked)
//   permission.asked / permission.replied events (deduped against the hook)
//   session.step.started              -> message.updated   (Thinking)
//   session.status {type:"idle"}      -> session.idle      (Congratulate)
//   filesystem.changed                -> file.edited       (Save)
//   session.created/updated/deleted/diff, message.* pass through unchanged
// v2 event payloads carry their fields under `data` (v1 used `properties`).
// Only events the widget understands are forwarded; v2's high-frequency
// stream events (reasoning/text deltas, tool input streaming, usage) are
// dropped to keep the widget from flickering on every token.
// ============================================================

interface PluginEvent {
  type: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

// Minimal views of the v2 setup context we depend on. Kept local so the
// package builds without a @opencode-ai/plugin v2 type dependency; the host
// injects the real implementation at load time.
interface ToolHookInput {
  tool: string;
  sessionID: string;
  id: string;
  input: unknown;
  status?: "completed" | "error";
  [key: string]: unknown;
}
interface PermissionHookInput {
  sessionID: string;
  action: string;
  resources: ReadonlyArray<string>;
  effect: "allow" | "deny" | "ask";
  [key: string]: unknown;
}
interface PluginContext {
  event: {
    subscribe: (options?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<PluginEvent>;
  };
  tool: {
    hook: (name: "execute.before" | "execute.after", cb: (input: ToolHookInput) => void | Promise<void>) => Promise<unknown>;
  };
  permission: {
    hook: (name: "evaluate", cb: (input: PermissionHookInput) => void | Promise<void>) => Promise<unknown>;
  };
}

const IPC_PATH = getIPCPath();

const RECONNECT_MS = 1000;
const HEARTBEAT_MS = 5000;
const PERMISSION_DEDUP_MS = 2000;

export const id = "opencode-clippy";

const setup = (ctx: PluginContext): (() => void) | void => {
  let socket: net.Socket | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let currentSessionID: string | null = null;
  const tips = new TipsEngine();
  tips.onSessionCreated();
  const abort = new AbortController();
  const permissionSeen = new Map<string, number>();

  function log(level: "info" | "warn" | "error", msg: string) {
    // v2 plugins no longer expose client.app.log; the runtime forwards
    // console output into the OpenCode server log (service "clippy").
    const line = `[clippy:${level}] ${msg}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  function send(msg: object): void {
    if (socket && !socket.destroyed && socket.writable) {
      try {
        socket.write(JSON.stringify(msg) + "\n");
      } catch {
        cleanup();
        reconnect();
      }
    } else {
      reconnect();
    }
  }

  function cleanup(): void {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    if (socket) { try { socket.destroy(); } catch {} socket = null; }
  }

  function connect(): void {
    cleanup();
    try {
      socket = net.createConnection(IPC_PATH, () => {
        log("info", `Connected to Clippy at ${IPC_PATH}`);
        heartbeat = setInterval(() => {
          try { send({ type: "ping" }); } catch { cleanup(); reconnect(); }
        }, HEARTBEAT_MS);
      });

      socket.on("close", () => {
        cleanup();
        reconnect();
      });

      socket.on("error", (err) => {
        log("warn", `IPC error: ${err.message}`);
        cleanup();
        reconnect();
      });
    } catch (e: unknown) {
      log("warn", `Connect exception: ${e}`);
      reconnect();
    }
  }

  function reconnect(): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, RECONNECT_MS);
  }

  function forward(eventType: string, detail?: { tool?: string; error?: boolean; filePath?: string }): void {
    send({ type: "event", event: eventType, ...detail });
    const tip = tips.pushEvent({ type: eventType, ...detail, timestamp: Date.now() });
    if (tip) send({ type: "tip", ...tip });
  }

  // The permission hook and the permission.asked event can both describe the
  // same prompt; collapse duplicates per session+action within a short window.
  function forwardPermissionAsked(sessionID: string | null, action: string | undefined): void {
    const key = `${sessionID ?? "?"}:${action ?? "?"}`;
    const now = Date.now();
    const last = permissionSeen.get(key) ?? 0;
    if (now - last < PERMISSION_DEDUP_MS) return;
    permissionSeen.set(key, now);
    if (permissionSeen.size > 64) {
      for (const [k, t] of permissionSeen) if (now - t > PERMISSION_DEDUP_MS) permissionSeen.delete(k);
    }
    forward("permission.asked", { tool: action });
  }

  // Find a file path in a tool's input object (read/edit/write carry `path`).
  function filePathOf(input: unknown): string | undefined {
    if (!input || typeof input !== "object") return undefined;
    const rec = input as Record<string, unknown>;
    for (const key of ["filePath", "path", "file_path", "filename"]) {
      const v = rec[key];
      if (typeof v === "string" && v.length > 0) return v;
    }
    return undefined;
  }

  // Drop filesystem noise that is not the user's code being saved.
  function relevantFile(p: unknown): string | undefined {
    if (typeof p !== "string" || p.length === 0) return undefined;
    if (p.includes("node_modules/") || p.includes("\\node_modules\\")) return undefined;
    if (p.includes("/.git/") || p.includes("\\.git\\")) return undefined;
    return p;
  }

  // Adopt the active session ID from the first event we see, so the idle
  // filter works even when the session predates this plugin load.
  function trackSession(sessionID: string | null): void {
    if (sessionID && !currentSessionID) currentSessionID = sessionID;
  }

  async function handleEvent(ev: PluginEvent): Promise<void> {
    const t = ev.type;
    const p = (ev.data ?? ev.properties ?? {}) as Record<string, unknown>;
    const eventSessionID = typeof p.sessionID === "string" ? p.sessionID : null;
    trackSession(eventSessionID);

    switch (t) {
      case "session.created":
        if (eventSessionID) {
          currentSessionID = eventSessionID;
          tips.onSessionCreated();
        }
        forward(t);
        break;
      case "session.idle":
      case "session.deleted":
      case "session.updated":
      case "session.diff":
      case "message.updated":
      case "message.part.updated":
        // Only celebrate session.idle for the current session.
        if (t === "session.idle" && eventSessionID && eventSessionID !== currentSessionID) return;
        forward(t);
        break;
      case "session.status":
        // v2 replaced the deprecated session.idle with session.status
        // ({ type: "idle" | "busy" | "retry" }). Forward the status for the
        // RestPose mapping, and synthesize session.idle so the "All done!"
        // Congratulate still fires when this session goes idle.
        forward(t);
        if ((p.status as { type?: string })?.type === "idle"
            && (!eventSessionID || eventSessionID === currentSessionID)) {
          forward("session.idle");
        }
        break;
      case "session.step.started":
        // v2's "the assistant started a step" — the widget's Thinking cue.
        forward("message.updated");
        break;
      case "permission.asked":
        forwardPermissionAsked(eventSessionID, typeof p.action === "string" ? p.action : undefined);
        break;
      case "permission.replied":
        forward(t, { error: (p.reply as string) === "reject" });
        break;
      case "filesystem.changed": {
        const file = relevantFile(p.file);
        if (file) forward("file.edited", { filePath: file });
        break;
      }
      // v2 tool lifecycle events are covered by ctx.tool.hook (which carries
      // the tool name); drop them here so we don't double-forward or
      // stream input deltas.
      default:
        break;
    }
  }

  connect();
  log("info", "Clippy gateway loaded (IPC, v2)");

  // Tool activity — the hook delivers the tool name + input directly.
  ctx.tool
    .hook("execute.before", (input) => {
      trackSession(input.sessionID);
      forward("tool.execute.before", { tool: input.tool, filePath: filePathOf(input.input) });
    })
    .catch((e: unknown) => log("warn", `tool.execute.before hook failed: ${e}`));

  ctx.tool
    .hook("execute.after", (input) => {
      trackSession(input.sessionID);
      forward("tool.execute.after", {
        tool: input.tool,
        ...(input.status === "error" ? { error: true } : {}),
        filePath: filePathOf(input.input),
      });
    })
    .catch((e: unknown) => log("warn", `tool.execute.after hook failed: ${e}`));

  // Permission prompts — "evaluate" is the v2 successor to the v1 ask hook;
  // deduped against the permission.asked event.
  ctx.permission
    .hook("evaluate", (input) => {
      trackSession(input.sessionID);
      if (input.effect === "ask") {
        forwardPermissionAsked(input.sessionID, input.action);
      }
    })
    .catch((e: unknown) => log("warn", `permission.evaluate hook failed: ${e}`));

  void (async () => {
    for await (const ev of ctx.event.subscribe({ signal: abort.signal })) {
      try {
        await handleEvent(ev);
      } catch (e: unknown) {
        log("warn", `handle event failed: ${e}`);
      }
    }
  })().catch((e: unknown) => {
    log("warn", `event subscription ended: ${e}`);
  });

  // Cleanup on plugin disposal.
  return () => {
    abort.abort();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    cleanup();
    log("info", "Clippy gateway stopped");
  };
};

export default { id, setup };
