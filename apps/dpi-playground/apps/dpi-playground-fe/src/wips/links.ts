// Routes for the views, and the GitHub links the review pages show.

export const reviewQueueRoute = () => "/peer-review";
export const reviewRoute = (session: string) => `/peer-review/${encodeURIComponent(session)}`;

export function evalCasesRoute(
  filters: { repo?: string; lens?: string; unlabeled?: boolean } = {},
) {
  const query = new URLSearchParams();
  if (filters.repo) query.set("repo", filters.repo);
  if (filters.lens) query.set("lens", filters.lens);
  if (filters.unlabeled) query.set("unlabeled", "1");
  return query.size ? `/eval/cases?${query}` : "/eval/cases";
}

/** A hub conversation: the agent view of one conversation in a dpi session on a device. */
export const conversationRoute = (device: string, session: string, conversation: number) =>
  `/devices/${encodeURIComponent(device)}/sessions/${encodeURIComponent(session)}/conversations/${conversation}`;

const github = "https://github.com";

export const prUrl = (repo: string, number: number) => `${github}/${repo}/pull/${number}`;
export const prFilesUrl = (repo: string, number: number) => `${prUrl(repo, number)}/files`;

/** The file at a commit, with the lines highlighted. */
export function codeUrl(repo: string, sha: string, path: string, start?: number, end?: number) {
  const anchor = start ? (end && end !== start ? `#L${start}-L${end}` : `#L${start}`) : "";
  return `${github}/${repo}/blob/${sha}/${path}${anchor}`;
}

/** A review thread, by the comment id the post returned. */
export const threadUrl = (repo: string, number: number, commentId: string) =>
  `${prUrl(repo, number)}#discussion_r${commentId}`;

/** `owner/repo#N` from that form or a GitHub PR URL; undefined when the text is neither. */
export function parsePr(text: string): string | undefined {
  const value = text.trim();
  const url = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(value);
  if (url) return `${url[1]}#${url[2]}`;
  return /^[\w.-]+\/[\w.-]+#\d+$/.test(value) ? value : undefined;
}
