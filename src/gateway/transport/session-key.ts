// Session identity for upstream prompt caching (0.3.136).
//
// A prompt cache only helps when the same conversation keeps hitting the same
// upstream session (and, with a load balancer, the same account). The client may
// pin it explicitly; otherwise it is derived from the conversation itself.

import crypto from "node:crypto";

const SESSION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

// Order matters: the most specific source wins.
const HEADER_SOURCES = ["x-opencode-session", "x-session-affinity", "session_id", "x-session-id"];
const CREDENTIAL_HEADERS = ["x-api-key", "x-goog-api-key", "authorization"];

type HeadersLike = Record<string, unknown> | undefined;

export type ConversationFingerprint = { systemPrompt: string; firstUserMessage: string };

export type SessionKeyInput = {
  headers?: HeadersLike;
  promptCacheKey?: unknown;
  clientKey?: unknown;
  model?: unknown;
} & Partial<ConversationFingerprint>;

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function headerValue(headers: HeadersLike, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const direct = headers[name];
  if (typeof direct === "string") return direct;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === "string") return value;
  }
  return undefined;
}

/** A valid session value, or null when it must be ignored (never an error). */
export function normalizeSessionKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SESSION_PATTERN.test(trimmed) ? trimmed : null;
}

export function deriveSessionKey(input: { clientKey?: unknown; model?: unknown; systemPrompt?: unknown; firstUserMessage?: unknown }): string {
  const seed = [
    sha256(String(input.clientKey ?? "anonymous")),
    String(input.model ?? ""),
    String(input.systemPrompt ?? ""),
    String(input.firstUserMessage ?? ""),
  ].join("\u0000");
  return sha256(seed).slice(0, 32);
}

export function resolveSessionKey(input: SessionKeyInput): string {
  for (const name of HEADER_SOURCES) {
    const value = normalizeSessionKey(headerValue(input.headers, name));
    if (value) return value;
  }
  const explicit = normalizeSessionKey(input.promptCacheKey);
  if (explicit) return explicit;
  return deriveSessionKey(input);
}

/** Stable, non-reversible identity of the calling credential: never sent in clear. */
export function clientKeyIdentity(headers: HeadersLike): string {
  for (const name of CREDENTIAL_HEADERS) {
    const value = headerValue(headers, name);
    if (value && value.trim()) return sha256(value.trim()).slice(0, 32);
  }
  return "anonymous";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

/** The two fields that identify a conversation for prompt caching (Anthropic request body). */
export function describeConversation(body: unknown): ConversationFingerprint {
  const request = body && typeof body === "object" ? (body as { system?: unknown; messages?: unknown }) : {};
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const firstUser = messages.find((message) => message && typeof message === "object" && (message as { role?: unknown }).role === "user");
  return {
    systemPrompt: textOf(request.system),
    firstUserMessage: textOf(firstUser ? (firstUser as { content?: unknown }).content : ""),
  };
}
