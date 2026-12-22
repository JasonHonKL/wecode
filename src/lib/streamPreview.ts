// Incremental, tolerant extraction of human-readable text from an agent's streaming Brief JSON.
// The model streams JSON tokens (`{"purpose":"...","steps":[...]`); showing the draft purpose as
// soon as it arrives makes the long-running Explain flow feel responsive without waiting for
// the full JSON document.

export interface StreamingPurpose {
  /** Decoded purpose text parsed so far ("" when the field has not started yet). */
  purpose: string;
  /** True once the closing quote of the purpose string was seen. */
  complete: boolean;
}

const EMPTY: StreamingPurpose = { purpose: "", complete: false };

function hexVal(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48; // 0-9
  if (code >= 65 && code <= 70) return code - 55; // A-F
  if (code >= 97 && code <= 102) return code - 87; // a-f
  return -1;
}

/**
 * Finds a JSON string field (default `purpose`) inside a possibly incomplete JSON stream and
 * decodes as much of its string value as is currently available. Handles escape sequences,
 * partial escapes, `\uXXXX` (including surrogate pairs when complete) and returns "" for
 * streams that are plain text or don't contain the field yet.
 */
export function extractStreamingString(
  stream: string,
  field = "purpose",
): StreamingPurpose {
  if (!stream || !stream.includes(field)) return EMPTY;
  // Look for `"field"` followed by optional whitespace, a colon and the opening quote.
  const needle = `"${field}"`;
  let from = 0;
  let start = -1;
  while (true) {
    const at = stream.indexOf(needle, from);
    if (at < 0) return EMPTY;
    let i = at + needle.length;
    while (i < stream.length && /\s/.test(stream[i])) i++;
    if (stream[i] !== ":") {
      from = at + needle.length;
      continue;
    }
    i++;
    while (i < stream.length && /\s/.test(stream[i])) i++;
    if (stream[i] === '"') {
      start = i + 1;
      break;
    }
    from = at + needle.length;
  }

  let out = "";
  for (let i = start; i < stream.length; i++) {
    const ch = stream[i];
    if (ch === '"') return { purpose: out, complete: true };
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    // Escape sequence — may be cut off mid-way in the stream.
    if (i + 1 >= stream.length) break;
    const esc = stream[++i];
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "u": {
        if (i + 4 >= stream.length) return { purpose: out, complete: false };
        let code = 0;
        let valid = true;
        for (let k = 0; k < 4; k++) {
          const v = hexVal(stream[i + 1 + k]);
          if (v < 0) {
            valid = false;
            break;
          }
          code = code * 16 + v;
        }
        if (!valid) return { purpose: out, complete: false };
        out += String.fromCharCode(code);
        i += 4;
        break;
      }
      default:
        // Unknown escape — keep the literal character (tolerant of loose model JSON).
        out += esc;
        break;
    }
  }
  return { purpose: out, complete: false };
}

/** Convenience wrapper for the Brief `purpose` field. */
export function extractStreamingPurpose(stream: string): StreamingPurpose {
  return extractStreamingString(stream, "purpose");
}

/**
 * Best-effort readable snippet from an agent stream while it is still running:
 * prefers the partial `purpose` string, otherwise returns "" so the UI can show a calm skeleton.
 */
export function streamingPurposeText(stream: string): string {
  return extractStreamingPurpose(stream).purpose.trim();
}
