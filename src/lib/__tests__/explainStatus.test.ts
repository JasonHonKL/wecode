import { afterEach, describe, expect, it } from "vitest";
import { setSettingsSnapshot } from "../appSettings";
import { explainRetryHint, explainWaitHint, friendlyExplainStatus } from "../explainStatus";

afterEach(() => {
  setSettingsSnapshot(null);
});

describe("explainStatus", () => {
  it("maps backend status codes to friendly localized labels", () => {
    setSettingsSnapshot({ ui: { language: "zh" } });
    expect(friendlyExplainStatus("running agent", "fallback")).toBe(
      "正在阅读代码并生成解释…",
    );
    expect(friendlyExplainStatus(" RUNNING ", "fallback")).toBe(
      "正在阅读代码并生成解释…",
    );
    expect(friendlyExplainStatus("cached", "fallback")).toBe("已读取已保存的解释");
    expect(friendlyExplainStatus("running agent", "fallback", "ask")).toBe(
      "正在阅读代码并撰写回答…",
    );
    expect(friendlyExplainStatus("Asking opencode…", "fallback")).toBe("Asking opencode…");
    expect(friendlyExplainStatus("", "fallback")).toBe("fallback");
    expect(friendlyExplainStatus(null, "fallback")).toBe("fallback");
  });

  it("uses the English source strings when the UI language is English", () => {
    setSettingsSnapshot({ ui: { language: "en" } });
    expect(friendlyExplainStatus("running agent", "fallback")).toBe(
      "Reading the code and drafting the explanation…",
    );
    expect(explainWaitHint(5)).toContain("15–40 seconds");
  });

  it("gradually updates the wait hint and retry guidance in Chinese", () => {
    setSettingsSnapshot({ ui: { language: "zh" } });
    expect(explainWaitHint(10)).toContain("15–40 秒");
    expect(explainWaitHint(45)).toContain("仍在生成");
    expect(explainRetryHint()).toContain("代理或模型");
  });
});
