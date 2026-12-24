// DeepSeek Harness (DSH) adapter. DSH is a Cordis-based harness: the plugin entry (src/entries/dsh.ts) runs
// in-process and calls handleHook with a raw object whose `type` is the DSH event name, plus the event fields.
// decode/encode exist so handleHook stays one code path for every agent (ADR-0001 Decision 3).
import type { AuxEventName, CanonicalEventName, CanonicalHookEvent, Decision, HookOutput, ToolResultInfo } from "../core/contracts/types.ts";

export const TOOL_NAME_PREFIX = ""; // DSH registers ctx_* under their bare names

// DSH built-in tool names (packages: dsh-tool-bash, dsh-tool-pwsh, dsh-tool-fs, dsh-tool-fs-search, dsh-tool-web).
export const SHELL_TOOL_NAMES: readonly string[] = Object.freeze(["bash", "pwsh"]);
export const READ_TOOL_NAME = "read";
export const GREP_TOOL_NAME = "grep";
export const WEBFETCH_TOOL_NAME = "web_fetch";
export const EDIT_TOOL_NAMES: readonly string[] = Object.freeze(["edit", "write", "apply_patch"]);

// DSH event name -> canonical event. Canonical names are accepted too, for the setup golden payload and direct callers.
const DSH_EVENTS: Readonly<Record<string, CanonicalEventName | AuxEventName>> = {
  "agent/created": "SessionStart",
  "agent/inbox/claimed": "UserPromptSubmit",
  "tools/pre-execute": "PreToolUse",
  "tools/post-execute": "PostToolUse",
  "compaction/end": "PreCompact",
  SessionStart: "SessionStart",
  UserPromptSubmit: "UserPromptSubmit",
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  PreCompact: "PreCompact",
};

const NATIVE_TO_CANONICAL: Readonly<Record<string, string>> = {
  bash: "Bash",
  pwsh: "Bash",
  read: "Read",
  grep: "Grep",
  web_fetch: "WebFetch",
  edit: "Edit",
  write: "Write",
  apply_patch: "apply_patch",
  skill: "Skill",
};

export function toCanonicalTool(name: string): string {
  return Object.prototype.hasOwnProperty.call(NATIVE_TO_CANONICAL, name) ? NATIVE_TO_CANONICAL[name] : name;
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function readResult(p: Record<string, unknown>): ToolResultInfo {
  const raw = p.content ?? p.output ?? p.tool_response;
  const text = raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw);
  const info: ToolResultInfo = { isError: p.isError === true || p.is_error === true, bytes: Buffer.byteLength(text), text };
  if (typeof p.exitCode === "number") info.exitCode = p.exitCode;
  return info;
}

export function decode(raw: unknown): CanonicalHookEvent {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("dsh: hook payload is not an object");
  const p = raw as Record<string, unknown>;
  const native = str(p.type) || str(p.hook_event_name);
  const event = Object.prototype.hasOwnProperty.call(DSH_EVENTS, native) ? DSH_EVENTS[native] : undefined;
  if (event === undefined) throw new Error("dsh: unknown hook event " + JSON.stringify(native));
  const ev: CanonicalHookEvent = {
    event,
    agent: "dsh",
    sessionId: str(p.sessionId) || str(p.session_id),
    cwd: str(p.cwd),
  };
  if (event === "SessionStart") {
    const source = str(p.source);
    ev.source = source === "resume" || source === "clear" || source === "compact" ? source : "startup";
  }
  if (event === "UserPromptSubmit") {
    const message = p.message ?? p.prompt;
    if (typeof message === "string") ev.prompt = message;
  }
  if (event === "PreToolUse" || event === "PostToolUse") {
    const name = str(p.toolName) || str(p.tool_name) || str(p.tool);
    ev.tool = { name, canonicalName: toCanonicalTool(name), input: record(p.input ?? p.tool_input ?? p.args) };
    const callId = str(p.toolCallId) || str(p.callId) || str(p.tool_call_id);
    if (callId !== "") ev.tool.callId = callId;
  }
  if (event === "PostToolUse") ev.result = readResult(p);
  if (typeof p.turn === "number") ev.turn = p.turn;
  return ev;
}

// hint: SessionStart and UserPromptSubmit carry text (the entry injects it as a notice). deny: PreToolUse only,
// rewrite first, exit 2. replace: PostToolUse only, the entry writes stdout back into the result content.
export function encode(ev: CanonicalHookEvent, d: Decision, _extra?: string): HookOutput {
  switch (d.kind) {
    case "ask": // ask rules come from Claude Code settings only
    case "allow":
      return { stdout: "", exitCode: 0 };
    case "hint":
      return { stdout: ev.event === "SessionStart" || ev.event === "UserPromptSubmit" ? d.text : "", exitCode: 0 };
    case "deny":
      if (ev.event !== "PreToolUse") return { stdout: "", exitCode: 0 };
      return { stdout: d.rewritten === undefined ? d.reason : d.rewritten + "\n" + d.reason, exitCode: 2 };
    case "replace":
      return { stdout: ev.event === "PostToolUse" ? d.output : "", exitCode: 0 };
  }
}
