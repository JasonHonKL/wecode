// Session-local store of text quoted from a Brief for follow-up questions.
// Quotes are kept per target key ("node:<id>" / "folder:<path>") so switching
// targets preserves pending quotes; they are cleared once sent.

import { useCallback, useSyncExternalStore } from "react";
import { normalizeTargetId } from "./askSession";
import type { TargetKind } from "../types/wire";

export const MAX_ASK_QUOTES = 3;
export const MAX_QUOTE_CHARS = 600;

export interface AskQuotesState {
  quotes: string[];
}

type Listener = () => void;

const states = new Map<string, AskQuotesState>();
const listenersByKey = new Map<string, Set<Listener>>();
const EMPTY_STATE: AskQuotesState = { quotes: [] };

export function askQuotesKey(targetKind: TargetKind, targetId: string): string {
  return `${targetKind}:${normalizeTargetId(targetKind, targetId)}`;
}

/** Collapses whitespace/newlines to single spaces, ignores < 2 chars, caps at ~600 chars. */
export function normalizeQuoteText(raw: string): string {
  const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (clean.length < 2) return "";
  if (clean.length <= MAX_QUOTE_CHARS) return clean;
  return `${clean.slice(0, MAX_QUOTE_CHARS - 1).trimEnd()}…`;
}

/** Builds the message text sent for a question with pending quotes as Markdown blockquotes. */
export function buildAskMessage(quotes: readonly string[], question: string): string {
  const q = question.trim();
  if (quotes.length === 0) return q;
  const blocks = quotes
    .map((quote) =>
      String(quote ?? "")
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n"),
    )
    .filter(Boolean);
  if (blocks.length === 0) return q;
  const prefix = blocks.join("\n\n");
  return q ? `${prefix}\n\n${q}` : prefix;
}

export interface ParsedAskMessage {
  quotes: string[];
  body: string;
}

/** Splits a sent user message into leading quoted blocks and the remaining question text. */
export function parseAskQuotes(content: string): ParsedAskMessage {
  const text = String(content ?? "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const quotes: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith("> ")) break;
    const group: string[] = [];
    while (i < lines.length && lines[i].startsWith("> ")) {
      group.push(lines[i].slice(2));
      i += 1;
    }
    quotes.push(group.join("\n"));
    let j = i;
    while (j < lines.length && lines[j].trim() === "") j += 1;
    if (j < lines.length && lines[j].startsWith("> ")) {
      i = j;
      continue;
    }
    break;
  }
  if (quotes.length === 0) return { quotes: [], body: text };
  const body = lines
    .slice(i)
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
  return { quotes, body };
}

function notify(key: string): void {
  const set = listenersByKey.get(key);
  if (!set) return;
  for (const listener of [...set]) listener();
}

function setQuotes(key: string, quotes: string[]): void {
  if (quotes.length === 0) states.delete(key);
  else states.set(key, { quotes });
  notify(key);
}

export function getAskQuotesSnapshot(key: string): AskQuotesState {
  return states.get(key) ?? EMPTY_STATE;
}

export function subscribeAskQuotes(key: string, listener: Listener): () => void {
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByKey.delete(key);
  };
}

/** Adds a quote (deduped; keeps the newest up to 3, dropping the oldest). */
export function addAskQuote(key: string, text: string): void {
  const clean = normalizeQuoteText(text);
  if (!clean) return;
  const prev = getAskQuotesSnapshot(key).quotes;
  if (prev.includes(clean)) return;
  setQuotes(key, [...prev, clean].slice(-MAX_ASK_QUOTES));
}

export function removeAskQuote(key: string, index: number): void {
  const prev = getAskQuotesSnapshot(key).quotes;
  if (!Number.isInteger(index) || index < 0 || index >= prev.length) return;
  setQuotes(
    key,
    prev.filter((_, i) => i !== index),
  );
}

export function clearAskQuotes(key: string): void {
  if (!states.has(key)) return;
  states.delete(key);
  notify(key);
}

export function useAskQuotes(key: string): AskQuotesState {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAskQuotes(key, listener),
    [key],
  );
  const getSnapshot = useCallback(() => getAskQuotesSnapshot(key), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
