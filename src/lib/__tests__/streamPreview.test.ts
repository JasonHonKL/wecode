import { describe, expect, it } from "vitest";
import { extractStreamingPurpose, extractStreamingString, streamingPurposeText } from "../streamPreview";

describe("extractStreamingPurpose", () => {
  it("decodes growing partial purpose strings as tokens stream in", () => {
    expect(extractStreamingPurpose('{"purpose": "Reads')).toEqual({
      purpose: "Reads",
      complete: false,
    });
    expect(extractStreamingPurpose('{"purpose": "Reads a file and returns')).toEqual({
      purpose: "Reads a file and returns",
      complete: false,
    });
    expect(extractStreamingPurpose('{"purpose": "Reads a file and returns it.", "steps": [')).toEqual({
      purpose: "Reads a file and returns it.",
      complete: true,
    });
  });

  it("handles escaped quotes, backslashes, newlines and unicode escapes", () => {
    const stream = String.raw`{"purpose":"Says \"hi\"\nPath: C:\\tmp \u4e2d\u6587","confidence":"high"}`;
    expect(extractStreamingPurpose(stream)).toEqual({
      purpose: 'Says "hi"\nPath: C:\\tmp 中文',
      complete: true,
    });
  });

  it("stops cleanly at incomplete escapes mid-stream", () => {
    expect(extractStreamingPurpose('{"purpose":"line\\')).toEqual({ purpose: "line", complete: false });
    expect(extractStreamingPurpose('{"purpose":"\\u4e')).toEqual({ purpose: "", complete: false });
    expect(extractStreamingPurpose('{"purpose":"ok\\u4e2d')).toEqual({
      purpose: "ok中",
      complete: false,
    });
  });

  it("finds the field after other JSON fields and ignores whitespace/formatting", () => {
    const stream = '{\n  "confidence": "high",\n  "purpose" :  "Second field" }';
    expect(extractStreamingPurpose(stream)).toEqual({ purpose: "Second field", complete: true });
  });

  it("returns empty for plain text, unrelated keys, or a non-string purpose", () => {
    expect(extractStreamingPurpose("")).toEqual({ purpose: "", complete: false });
    expect(extractStreamingPurpose('{"title":"purpose","other":"x"}')).toEqual({
      purpose: "",
      complete: false,
    });
    expect(extractStreamingPurpose('{"purpose": ["a","b"]}')).toEqual({
      purpose: "",
      complete: false,
    });
  });

  it("supports other string fields and trims the convenience preview", () => {
    expect(extractStreamingString('{"outputs":"A number"}', "outputs")).toEqual({
      purpose: "A number",
      complete: true,
    });
    expect(streamingPurposeText('{"purpose":"  hello  "}')).toBe("hello");
    expect(streamingPurposeText("not json")).toBe("");
  });
});
