/**
 * Contribution gate: enforces the pg-toolbelt contribution workflow across all
 * OPEN pull requests opened by external contributors.
 *
 * A PR passes only when it links to an OPEN GitHub issue that carries the
 * `open-for-contribution` label. Maintainers and bots are exempt. PRs that do
 * not follow the process are commented on and closed.
 *
 * Evaluates every open PR on a schedule or on-demand `workflow_dispatch`. Set
 * `DRY_RUN=true` to log decisions without commenting/closing.
 *
 * The workflow checks out the default branch, so this only ever executes
 * trusted repository code. It never runs a fork's code.
 *
 * Run in CI as: `bun .github/scripts/contribution-gate.ts`.
 * The pure `evaluateGate` decision and the `evaluateAllOpenPrs` orchestrator
 * (I/O injected) are unit-tested in `contribution-gate.test.ts`; `main()` wires
 * up the real GitHub I/O.
 */

export const GATE_LABEL = "open-for-contribution";

const INTERNAL_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export type AuthorPermission = "admin" | "write" | "read" | "none";

function isInternalAuthor(
  authorAssociation: string,
  permission?: AuthorPermission,
): boolean {
  return (
    INTERNAL_ASSOCIATIONS.has(authorAssociation) ||
    permission === "admin" ||
    permission === "write"
  );
}

export interface LinkedIssue {
  /** `owner/name` of the repo the issue lives in (from GraphQL nameWithOwner). */
  repository: string;
  number: number;
  state: "OPEN" | "CLOSED";
  labels: string[];
}

export interface GateInput {
  /** `owner/name` of this repository (from GITHUB_REPOSITORY). */
  repository: string;
  authorAssociation: string;
  authorPermission?: AuthorPermission;
  isBot: boolean;
  linkedIssues: LinkedIssue[];
}

export type GateReason =
  | "bot"
  | "internal"
  | "ok"
  | "no-linked-issue"
  | "missing-label"
  | "issue-closed";

export interface GateResult {
  pass: boolean;
  reason: GateReason;
  /** Explanatory comment body, present only when `pass` is false. */
  message?: string;
}

const DOCS_FOOTER =
  `\nSee [CONTRIBUTING.md](../blob/main/CONTRIBUTING.md) for the full workflow. ` +
  `Once a maintainer adds the \`${GATE_LABEL}\` label to a linked open issue, ` +
  `reopen or open a new pull request and it will be accepted.`;

function buildMessage(reason: GateReason): string {
  switch (reason) {
    case "no-linked-issue":
      return (
        `👋 Thanks for the contribution! This pull request isn't linked to a ` +
        `tracked issue, so it's being closed automatically.\n\n` +
        `Please open an issue first, wait for a maintainer to add the ` +
        `\`${GATE_LABEL}\` label, then open a pull request that links the issue ` +
        `with a closing keyword (e.g. \`Closes #123\`).${DOCS_FOOTER}`
      );
    case "missing-label":
      return (
        `👋 Thanks! The linked issue hasn't been marked \`${GATE_LABEL}\` yet, ` +
        `so this pull request is being closed automatically.\n\n` +
        `A maintainer adds that label once an issue is triaged and ready to be ` +
        `worked on. Please wait for the label before opening a pull ` +
        `request.${DOCS_FOOTER}`
      );
    case "issue-closed":
      return (
        `👋 The issue linked to this pull request is closed, so it's being ` +
        `closed automatically.\n\n` +
        `Please link an open issue that carries the \`${GATE_LABEL}\` ` +
        `label.${DOCS_FOOTER}`
      );
    default:
      return "";
  }
}

/**
 * Pure decision function for the contribution gate. Given the PR author context
 * and its linked issues, returns whether the PR is allowed and why.
 */
export function evaluateGate(input: GateInput): GateResult {
  if (input.isBot) {
    return { pass: true, reason: "bot" };
  }
  if (isInternalAuthor(input.authorAssociation, input.authorPermission)) {
    return { pass: true, reason: "internal" };
  }

  // Only issues in THIS repository count. A cross-repository closing keyword
  // (e.g. `Closes attacker/repo#1`) links an issue the contributor controls,
  // so it must never satisfy the gate.
  const repo = input.repository.toLowerCase();
  const repoIssues = input.linkedIssues.filter(
    (issue) => issue.repository.toLowerCase() === repo,
  );

  if (repoIssues.length === 0) {
    return {
      pass: false,
      reason: "no-linked-issue",
      message: buildMessage("no-linked-issue"),
    };
  }

  const qualifies = repoIssues.some(
    (issue) => issue.state === "OPEN" && issue.labels.includes(GATE_LABEL),
  );
  if (qualifies) {
    return { pass: true, reason: "ok" };
  }

  const hasOpenIssue = repoIssues.some((issue) => issue.state === "OPEN");
  const reason: GateReason = hasOpenIssue ? "missing-label" : "issue-closed";
  return { pass: false, reason, message: buildMessage(reason) };
}

/** Minimal open-PR shape the gate needs to decide exemption. */
export interface OpenPr {
  number: number;
  authorLogin: string;
  authorAssociation: string;
  isBot: boolean;
}

/** Injected GitHub I/O so the sweep can be unit-tested without the network. */
export interface GateIo {
  /** List every open pull request in the repository. */
  listOpenPrs: () => Promise<OpenPr[]>;
  fetchPermission: (login: string) => Promise<AuthorPermission | undefined>;
  /** Fetch the issues a PR closes (via `closingIssuesReferences`). */
  fetchLinkedIssues: (prNumber: number) => Promise<LinkedIssue[]>;
  /** Comment with `message` then close the PR. Called only for failing PRs. */
  closePr: (prNumber: number, message: string) => Promise<void>;
}

export interface SweepEntry {
  number: number;
  result: GateResult;
}

/**
 * Evaluate the gate against every open PR, closing the ones that fail. Pure
 * orchestration over the injected `io`; returns each PR's decision so the
 * caller can log a summary.
 */
export async function evaluateAllOpenPrs(
  io: GateIo,
  repository: string,
): Promise<SweepEntry[]> {
  const openPrs = await io.listOpenPrs();
  const entries: SweepEntry[] = [];
  for (const pr of openPrs) {
    const authorPermission =
      pr.isBot || INTERNAL_ASSOCIATIONS.has(pr.authorAssociation)
        ? undefined
        : await io.fetchPermission(pr.authorLogin);
    const linkedIssues =
      pr.isBot || isInternalAuthor(pr.authorAssociation, authorPermission)
        ? []
        : await io.fetchLinkedIssues(pr.number);
    const result = evaluateGate({
      repository,
      authorAssociation: pr.authorAssociation,
      authorPermission,
      isBot: pr.isBot,
      linkedIssues,
    });
    if (!result.pass && result.message) {
      await io.closePr(pr.number, result.message);
    }
    entries.push({ number: pr.number, result });
  }
  return entries;
}

// --- GitHub I/O (only runs when executed directly) ---

interface GraphQLIssueNode {
  number: number;
  state: "OPEN" | "CLOSED";
  repository: { nameWithOwner: string };
  labels: { nodes: Array<{ name: string }> };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function githubFetch(
  url: string,
  token: string,
  init: Omit<RequestInit, "headers"> = {},
  allowStatuses: readonly number[] = [],
): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
  });
  if (!response.ok && !allowStatuses.includes(response.status)) {
    const body = await response.text();
    throw new Error(
      `GitHub request failed (${response.status}) for ${url}: ${body}`,
    );
  }
  return response;
}

async function fetchLinkedIssues(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<LinkedIssue[]> {
  const query = `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          closingIssuesReferences(first: 20) {
            nodes {
              number
              state
              repository { nameWithOwner }
              labels(first: 50) { nodes { name } }
            }
          }
        }
      }
    }`;
  const response = await githubFetch("https://api.github.com/graphql", token, {
    method: "POST",
    body: JSON.stringify({
      query,
      variables: { owner, repo, number: prNumber },
    }),
  });
  const payload = (await response.json()) as {
    errors?: Array<{ message: string }>;
    data?: {
      repository?: {
        pullRequest?: {
          closingIssuesReferences?: { nodes?: GraphQLIssueNode[] };
        };
      };
    };
  };
  if (payload.errors?.length) {
    throw new Error(
      `GraphQL errors: ${payload.errors.map((e) => e.message).join("; ")}`,
    );
  }
  const nodes =
    payload.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
  return nodes.map((node) => ({
    repository: node.repository.nameWithOwner,
    number: node.number,
    state: node.state,
    labels: node.labels.nodes.map((label) => label.name),
  }));
}

interface RestPullRequest {
  number: number;
  author_association: string;
  user: { login: string; type: string } | null;
}

async function fetchOpenPullRequests(
  token: string,
  owner: string,
  repo: string,
): Promise<OpenPr[]> {
  const prs: OpenPr[] = [];
  for (let page = 1; ; page++) {
    const url =
      `https://api.github.com/repos/${owner}/${repo}/pulls` +
      `?state=open&per_page=100&page=${page}`;
    const response = await githubFetch(url, token);
    const batch = (await response.json()) as RestPullRequest[];
    for (const pr of batch) {
      prs.push({
        number: pr.number,
        authorLogin: pr.user?.login ?? "",
        authorAssociation: pr.author_association,
        isBot: pr.user?.type === "Bot",
      });
    }
    if (batch.length < 100) {
      break;
    }
  }
  return prs;
}

/** Resolve effective access when private org membership hides the association. */
export async function fetchAuthorPermission(
  token: string,
  owner: string,
  repo: string,
  login: string,
): Promise<AuthorPermission | undefined> {
  if (!login) {
    return undefined;
  }
  const url =
    `https://api.github.com/repos/${owner}/${repo}/collaborators/` +
    `${encodeURIComponent(login)}/permission`;
  const response = await githubFetch(url, token, {}, [404]);
  if (response.status === 404) {
    return undefined;
  }
  const { permission } = (await response.json()) as { permission?: unknown };
  if (
    permission !== "admin" &&
    permission !== "write" &&
    permission !== "read" &&
    permission !== "none"
  ) {
    throw new Error("GitHub permission response is missing a valid permission");
  }
  return permission;
}

/**
 * Build the "comment then close" action for a repo. In dry-run mode it logs the
 * intended action instead of mutating the PR.
 */
function makeCloser(
  token: string,
  base: string,
  dryRun: boolean,
): (prNumber: number, message: string) => Promise<void> {
  return async (prNumber, message) => {
    if (dryRun) {
      console.log(`[dry-run] would comment on and close PR #${prNumber}`);
      return;
    }
    await githubFetch(`${base}/issues/${prNumber}/comments`, token, {
      method: "POST",
      body: JSON.stringify({ body: message }),
    });
    await githubFetch(`${base}/issues/${prNumber}`, token, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
    });
  };
}

/** Sweep every open PR, closing the ones that fail the gate. */
async function runSweep(
  token: string,
  owner: string,
  repo: string,
  repository: string,
  dryRun: boolean,
): Promise<void> {
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const io: GateIo = {
    listOpenPrs: () => fetchOpenPullRequests(token, owner, repo),
    fetchPermission: (login) =>
      fetchAuthorPermission(token, owner, repo, login),
    fetchLinkedIssues: (prNumber) =>
      fetchLinkedIssues(token, owner, repo, prNumber),
    closePr: makeCloser(token, base, dryRun),
  };

  const entries = await evaluateAllOpenPrs(io, repository);
  const failing = entries.filter((entry) => !entry.result.pass);
  console.log(
    `Contribution gate sweep: ${entries.length} open PR(s) evaluated, ` +
      `${failing.length} ${dryRun ? "would be " : ""}closed.`,
  );
  for (const entry of entries) {
    console.log(
      `  PR #${entry.number}: pass=${entry.result.pass} reason=${entry.result.reason}`,
    );
  }
}

async function main(): Promise<void> {
  const token = requireEnv("GITHUB_TOKEN");
  const repository = requireEnv("GITHUB_REPOSITORY");
  const [owner, repo] = repository.split("/");
  const dryRun = /^(1|true)$/i.test(process.env.DRY_RUN ?? "");
  await runSweep(token, owner!, repo!, repository, dryRun);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
