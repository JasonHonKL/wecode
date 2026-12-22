// Simplified Chinese strings for the live GitHub PR summary in Review.
export const zhReviewSync: Record<string, string> = {
  "GitHub pull request #{n}": "GitHub 拉取请求 #{n}",
  "Refresh GitHub pull request data": "刷新 GitHub 拉取请求数据",
  "Local changes not on GitHub": "本地有未同步到 GitHub 的改动",
  "Different commit than GitHub": "本地提交与 GitHub 不一致",
  "In sync with GitHub": "已与 GitHub 同步",
  "Local HEAD {local} differs from the GitHub PR head {remote} — the review below reflects your local worktree.":
    "本地 HEAD {local} 与 GitHub PR 最新提交 {remote} 不一致——下方审查基于本地工作树。",
  "{n} uncommitted file is not in the GitHub PR — the review below includes it.":
    "有 {n} 个未提交文件不在 GitHub PR 中——下方审查会包含它。",
  "{n} uncommitted files are not in the GitHub PR — the review below includes them.":
    "有 {n} 个未提交文件不在 GitHub PR 中——下方审查会包含它们。",
  "Couldn’t refresh GitHub pull requests: {error}": "无法刷新 GitHub 拉取请求：{error}",
};
