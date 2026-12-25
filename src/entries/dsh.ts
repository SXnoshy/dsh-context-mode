// src/entries/dsh.ts — DeepSeek Harness (DSH) Cordis plugin, in-process.
// DSH loads this module as a profile bundle row (cordis.patch.yml -> ./dsh/index.js). The plugin registers the
// 9 ctx_* tools on ctx.tools, adds the routing instructions as a system prompt section, and maps DSH's in-process
// events onto handleHook: agent/created -> SessionStart, agent/pre-step user messages -> UserPromptSubmit,
// tools/pre-execute -> PreToolUse, tools/post-execute -> PostToolUse, session/event compaction/end -> PreCompact.
// DSH 0.3.0 dispatches agent-scoped events through a carrier filter, so every listener registers { global: true }.
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { INTERNAL_ERROR_LINE } from "../core/contracts/constants.ts";
import { CtxError } from "../core/contracts/errors.ts";
import type { HookOutput, ProjectContext, ToolContext, ToolReply } from "../core/contracts/types.ts";
import { handleHook } from "../core/hooks/dispatch.ts";
import { logHookError } from "../core/hooks/fallback.ts";
import { closeHookDbs, hookDbs, withHookDbs } from "../core/hooks/spool.ts";
import { ownJournal } from "../core/journal/own-call.ts";
import { resolveProject } from "../core/project/resolve.ts";
import { TOOLS, checkCall, type RegisteredTool } from "../core/tools/registry.ts";
import { INSTRUCTIONS, SKILL_TEXTS } from "../prompt/_generated.ts";

const AGENT = "dsh";
const SECTION = "context_mode";
const SECTION_ORDER = 5000; // after tool guidance and MCP servers, before deliverable references
const SUMMARY_MAX_CHARS = 120;

/** The DSH services this plugin reads. */
export interface DshSkillDefinition {
  name: string;
  description: string;
  content: string;
  source: string;
  provider: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
}

export interface DshContext {
  tools: { register(tool: DshToolDefinition): () => void };
  systemPrompt?: { section(section: { name: string; order: number; text: string; interpolate?: boolean }): () => void };
  skills?: { register(skill: DshSkillDefinition): () => void };
  inject?(services: string[], callback: (ctx: DshContext) => void): void;
  get?(name: string): unknown;
  on?(event: string, listener: (...args: any[]) => unknown, options?: { global?: boolean; prepend?: boolean }): void;
  effect?(callback: () => (() => void) | void, label?: string): void;
  logger?: { warn?(message: string, ...args: unknown[]): void };
}

interface DshContentBlock { type?: string; text?: string }
interface DshMessage { id?: string; role?: string; content?: DshContentBlock[]; source?: { kind?: string; form?: string; summary?: string } }
interface DshSession { id?: string; header?: { cwd?: string } }
interface DshAgent { session?: DshSession }
interface DshToolExec { agent?: DshAgent; callId?: string; signal?: AbortSignal }
interface DshToolResult { isError?: boolean; content?: DshContentBlock[] }
type DshPostDecision =
  | { kind: "accept"; content?: DshContentBlock[]; value?: unknown; additionalContexts?: DshMessage[] }
  | { kind: "block"; feedback: DshContentBlock[]; additionalContexts?: DshMessage[] };
type DshPreDecision = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "ask"; reason?: string } | { kind: "cancel" };
interface DshPreStepPayload { agent?: DshAgent; messages?: DshMessage[]; turn?: number; step?: number }
type DshPreStepDecision = { kind: "reject" } | { kind: "enter"; messages: DshMessage[] };

export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): DshContentBlock[];
  };
  execute(args: unknown, exec: DshToolExec): Promise<{ text: string }>;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function sessionOf(agent: DshAgent | undefined): { id: string; cwd: string } {
  const session = agent?.session;
  return { id: str(session?.id), cwd: str(session?.header?.cwd) };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: DshContentBlock) => (part?.type === "text" ? str(part.text) : "")).join("");
}

function summaryOf(text: string): string {
  return text.length <= SUMMARY_MAX_CHARS ? text : text.slice(0, SUMMARY_MAX_CHARS - 1) + "\u2026";
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return Object.freeze(value);
}

/** A producer-owned notice message (DSH v4 requires `plugin:<name>`, never bare `plugin`). */
function notice(text: string, summary: string): DshMessage {
  return deepFreeze({
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "plugin:dsh-context-mode", form: "notice", summary: summaryOf(summary) },
  });
}

/** Convert a zod JSON Schema to DSH's enforced subset: drop unsupported keywords, simplify anyOf, keep annotations. */
export function toDshSchema(node: unknown): Record<string, unknown> {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return {};
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["description", "title", "default", "examples"]) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  const branches = Array.isArray(src.anyOf) ? src.anyOf : Array.isArray(src.oneOf) ? src.oneOf : undefined;
  if (branches !== undefined) {
    const converted = branches.map(toDshSchema).filter((b) => Object.keys(b).length > 0);
    const nonNull = converted.filter((b) => b.type !== "null");
    if (nonNull.length === 1) return { ...out, ...nonNull[0] };
    const types = new Set(converted.map((b) => b.type));
    if (converted.length > 0 && types.size === 1 && typeof [...types][0] === "string") {
      const type = [...types][0] as string;
      if (type !== "object" && type !== "array") {
        const allEnum = converted.every((b) => Array.isArray(b.enum) || b.const !== undefined);
        const values = converted.flatMap((b) => (Array.isArray(b.enum) ? b.enum : b.const !== undefined ? [b.const] : []));
        out.type = type;
        if (allEnum && values.length > 0) out.enum = values;
        return out;
      }
    }
    if (converted.length >= 2) {
      out.oneOf = converted;
      return out;
    }
    if (converted.length === 1) return { ...out, ...converted[0] };
    return out;
  }
  if (typeof src.type === "string") out.type = src.type;
  if (Array.isArray(src.enum)) out.enum = src.enum.filter((v) => v === null || ["string", "number", "boolean"].includes(typeof v));
  if (src.const !== undefined) out.const = src.const;
  if (typeof src.properties === "object" && src.properties !== null && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src.properties as Record<string, unknown>)) props[key] = toDshSchema(value);
    out.properties = props;
  }
  if (Array.isArray(src.required)) out.required = src.required.filter((x): x is string => typeof x === "string");
  if (typeof src.additionalProperties === "boolean") out.additionalProperties = src.additionalProperties;
  if (src.items !== undefined) out.items = toDshSchema(src.items);
  if (out.type === undefined && out.properties !== undefined) out.type = "object";
  return out;
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};

function errorReply(err: unknown): ToolReply {
  return { text: err instanceof CtxError ? err.toLine() : INTERNAL_ERROR_LINE, isError: true, sandboxBytes: 0 };
}

export const name = "dsh-context-mode";
export const inject = ["tools"];

export function apply(ctx: DshContext): void {
  // DSH publishes the booted profile on the profileContext service. Doctor and upgrade read DSH_PROFILE/DSH_HOME from
  // process.env, so mirror the active profile there when the user has not set an override (desktop profile, not web).
  try {
    const profileContext = ctx.get?.("profileContext") as { name?: unknown; home?: unknown } | undefined;
    if (typeof profileContext?.name === "string" && profileContext.name !== "" && (process.env.DSH_PROFILE === undefined || process.env.DSH_PROFILE === "")) {
      process.env.DSH_PROFILE = profileContext.name;
    }
    if (typeof profileContext?.home === "string" && profileContext.home !== "" && (process.env.DSH_HOME === undefined || process.env.DSH_HOME === "")) {
      process.env.DSH_HOME = profileContext.home;
    }
  } catch {
    // No profileContext service (older DSH or a test ctx): keep the documented DSH_PROFILE default.
  }
  const env = process.env;
  const journal = ownJournal();
  let dbs = hookDbs();
  const projects = new Map<string, ProjectContext>();
  const turns = new Map<string, number>();
  const pendingNotices = new Map<string, string[]>();
  const taken = new Set<string>();

  function projectOf(cwd: string): ProjectContext {
    let project = projects.get(cwd);
    if (project === undefined) {
      project = resolveProject(AGENT, { env, argv: process.argv, cwd });
      projects.set(cwd, project);
    }
    return project;
  }

  async function hook(raw: Record<string, unknown>, sessionId: string, cwd: string, turn: number): Promise<HookOutput> {
    try {
      return await withHookDbs(dbs, () => handleHook(AGENT, { ...raw, sessionId, cwd, turn }, env));
    } catch (err) {
      logHookError(env, AGENT, "hook", err);
      return { stdout: "", exitCode: 0 };
    }
  }

  async function runTool(tool: RegisteredTool<unknown>, params: unknown, exec: DshToolExec): Promise<ToolReply> {
    const checked = checkCall(tool, params);
    if (!checked.ok) return { text: checked.line, isError: true, sandboxBytes: 0 };
    const { id: sessionId, cwd } = sessionOf(exec.agent);
    const turn = turns.get(sessionId) ?? 0;
    let project: ProjectContext | undefined;
    const toolCtx: ToolContext = {
      get project(): ProjectContext {
        project ??= projectOf(cwd);
        return project;
      },
      sessionId,
      turn,
      signal: exec.signal ?? new AbortController().signal,
      protocolVersion: "",
      agent: AGENT,
      callId: exec.callId,
    };
    let reply: ToolReply;
    try {
      reply = await tool.handler(checked.data, toolCtx);
    } catch (err) {
      return errorReply(err);
    }
    if (project !== undefined) await journal(project, toolCtx, tool.name, reply);
    return reply;
  }

  function dshTool(tool: RegisteredTool<unknown>): DshToolDefinition {
    return {
      name: tool.name,
      description: tool.description,
      parameters: toDshSchema(z.toJSONSchema(tool.schema)),
      output: {
        schema: OUTPUT_SCHEMA,
        render(_args: unknown, value: unknown) {
          const text = str(record(value).text);
          return [{ type: "text", text }];
        },
      },
      async execute(args: unknown, exec: DshToolExec): Promise<{ text: string }> {
        const reply = await runTool(tool, args, exec);
        if (reply.isError) throw new Error(reply.text);
        return { text: reply.text };
      },
    };
  }

  function registerTools(): void {
    for (const tool of TOOLS) {
      if (taken.has(tool.name)) continue;
      try {
        ctx.tools.register(dshTool(tool));
        taken.add(tool.name);
      } catch (err) {
        logHookError(env, AGENT, "register-tools", err);
      }
    }
  }

  // Routing instructions as a static system prompt section: byte-stable across turns (ADR-0021).
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["systemPrompt"], (child) => {
        const register = (): (() => void) => child.systemPrompt!.section({ name: SECTION, order: SECTION_ORDER, text: INSTRUCTIONS, interpolate: false });
        if (typeof child.effect === "function") child.effect(register, "context-mode: instructions section");
        else register();
      });
    }
  } catch (err) {
    logHookError(env, AGENT, "instructions", err);
  }

  // The three command skills as DSH runtime skills: /ctx-stats, /ctx-doctor and /ctx-upgrade in the DSH input.
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["skills"], (child) => {
        const skills = child.skills;
        if (skills === undefined) return;
        const register = (): (() => void) => {
          const disposers = Object.values(SKILL_TEXTS).map((s) => skills.register({
            name: s.name, description: s.description, content: s.content,
            source: "runtime", provider: "dsh-context-mode",
            invocation: { modelInvocable: false, userInvocable: true },
          }));
          return () => { for (const dispose of disposers) dispose(); };
        };
        if (typeof child.effect === "function") child.effect(register, "context-mode: skills");
        else register();
      });
    }
  } catch (err) {
    logHookError(env, AGENT, "skills", err);
  }

  registerTools();

  // SessionStart: resume hint (once per session) is queued for the first pre-step.
  ctx.on?.("agent/created", async (payload: { agent?: DshAgent; source?: string }) => {
    try {
      const { id: sessionId, cwd } = sessionOf(payload?.agent);
      if (sessionId === "") return;
      const source = payload?.source;
      const out = await hook({ type: "agent/created", source: source === "resume" || source === "clear" || source === "compact" ? source : "startup" }, sessionId, cwd, 0);
      if (out.stdout !== "") {
        const list = pendingNotices.get(sessionId) ?? [];
        list.push(out.stdout);
        pendingNotices.set(sessionId, list);
      }
    } catch (err) {
      logHookError(env, AGENT, "session-start", err);
    }
  }, { global: true });

  // UserPromptSubmit and pending compact state: delivered as notice messages in the step that claims the prompt.
  ctx.on?.("agent/pre-step", async (payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => {
    const decision = await next();
    if (decision?.kind !== "enter") return decision;
    try {
      const { id: sessionId, cwd } = sessionOf(payload?.agent);
      if (sessionId === "") return decision;
      const turn = typeof payload?.turn === "number" ? payload.turn : (turns.get(sessionId) ?? 0) + 1;
      turns.set(sessionId, turn);
      const notices: DshMessage[] = [];
      const queued = pendingNotices.get(sessionId);
      if (queued !== undefined) {
        pendingNotices.delete(sessionId);
        for (const text of queued) notices.push(notice(text, "context-mode: session start"));
      }
      for (const message of payload?.messages ?? []) {
        if (message?.role !== "user" || message?.source?.kind !== "user") continue;
        const text = textOf(message.content);
        if (text === "") continue;
        const out = await hook({ type: "agent/inbox/claimed", message: text }, sessionId, cwd, turn);
        if (out.stdout !== "") notices.push(notice(out.stdout, "context-mode: recall"));
      }
      if (notices.length === 0) return decision;
      return { ...decision, messages: [...decision.messages, ...notices] };
    } catch (err) {
      logHookError(env, AGENT, "pre-step", err);
      return decision;
    }
  }, { global: true });

  // PreToolUse: deny with the upstream reason (or rewritten command + reason).
  ctx.on?.("tools/pre-execute", async (exec: { name?: string; arguments?: unknown; callId?: string; agent?: DshAgent }, next: () => Promise<DshPreDecision>) => {
    try {
      const { id: sessionId, cwd } = sessionOf(exec?.agent);
      const turn = turns.get(sessionId) ?? 0;
      const out = await hook({
        type: "tools/pre-execute",
        toolName: str(exec?.name),
        toolCallId: str(exec?.callId),
        input: record(exec?.arguments),
      }, sessionId, cwd, turn);
      if (out.exitCode === 2) return { kind: "deny", reason: out.stdout };
    } catch (err) {
      logHookError(env, AGENT, "pre-tool", err);
    }
    return next();
  }, { global: true });

  // PostToolUse: replace a large result with the upstream ctx_search pointer.
  ctx.on?.("tools/post-execute", async (exec: { name?: string; arguments?: unknown; callId?: string; agent?: DshAgent }, result: DshToolResult, next: () => Promise<DshPostDecision>) => {
    const final = await next();
    try {
      if (final?.kind !== "accept" || !Array.isArray(final.content)) return final;
      const { id: sessionId, cwd } = sessionOf(exec?.agent);
      const turn = turns.get(sessionId) ?? 0;
      const text = textOf(final.content);
      const out = await hook({
        type: "tools/post-execute",
        toolName: str(exec?.name),
        toolCallId: str(exec?.callId),
        input: record(exec?.arguments),
        content: text,
        isError: result?.isError === true,
      }, sessionId, cwd, turn);
      if (out.stdout === "") return final;
      return {
        kind: "accept",
        content: [{ type: "text", text: out.stdout }],
        ...(final.additionalContexts === undefined ? {} : { additionalContexts: final.additionalContexts }),
      };
    } catch (err) {
      logHookError(env, AGENT, "post-tool", err);
      return final;
    }
  }, { global: true });

  // PreCompact: DSH appends compaction/end after its compaction backend finishes; the pending flag is consumed by
  // the next UserPromptSubmit, which delivers the state block as a notice.
  ctx.on?.("session/event", (session: DshSession, event: { type?: string; data?: { error?: unknown } }) => {
    try {
      if (event?.type !== "compaction/end" || event?.data?.error !== undefined) return;
      const sessionId = str(session?.id);
      if (sessionId === "") return;
      const cwd = str(session?.header?.cwd);
      void hook({ type: "compaction/end" }, sessionId, cwd, turns.get(sessionId) ?? 0);
    } catch (err) {
      logHookError(env, AGENT, "compact", err);
    }
  }, { global: true });

  // Close the store handles this plugin instance opened when the bundle is disposed/reloaded.
  ctx.effect?.(() => () => {
    const done = dbs;
    dbs = hookDbs();
    void Promise.all([closeHookDbs(done), journal.close()]).catch(() => undefined);
  }, "context-mode: close stores");
}

export default { name, inject, apply };
