import { appendFile } from "node:fs/promises";
import {
  buildInvestigatorPrompt,
  claimMarkerForDate,
  DEFAULT_OWNER_LOGINS,
  describeAuthorAssociation,
  FRICTION_LABEL,
  hasTrustedOutcomeComment,
  isEligible,
  MAX_ISSUES_IN_PROMPT,
  parseAllowedAssociations,
  trustedIssueComments,
} from "./lib.mjs";

const GITHUB_API = "https://api.github.com";
const CURSOR_API = "https://api.cursor.com/v1/agents";
// Composer draws from the (much larger) Grok Build Models usage pool, so a daily
// investigator does not eat the third-party model quota of a Pro plan.
export const DEFAULT_MODEL = "composer-latest";

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const rest = argv.slice(2).filter((arg) => arg.length > 0);
  const command = rest[0] === "sweep" ? "sweep" : "scan";
  const dryRun = command === "scan" || rest.includes("--dry-run");
  const force = rest.includes("--force");

  return { command, dryRun, force };
}

/**
 * @param {string} repo
 * @param {string} token
 * @param {string} path
 */
async function githubJson(repo, token, path) {
  const url = `${GITHUB_API}/repos/${repo}${path}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub ${response.status} ${path}: ${body}`);
  }

  return await response.json();
}

/**
 * @param {string} repo
 * @param {string} token
 */
async function listOpenFrictionIssues(repo, token) {
  /** @type {unknown[]} */
  const issues = await githubJson(
    repo,
    token,
    `/issues?labels=${FRICTION_LABEL}&state=open&per_page=100`
  );

  if (!Array.isArray(issues)) {
    throw new Error("GitHub issues response was not an array");
  }

  return issues;
}

/** Default lookback for closed-issue outcome checks (two daily runs). */
export const DEFAULT_OUTCOME_LOOKBACK_MS = 48 * 60 * 60 * 1000;

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function resolveOutcomeLookbackMs(env) {
  const raw = env.FRICTION_LOG_OUTCOME_LOOKBACK_HOURS;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_OUTCOME_LOOKBACK_MS;
  }

  const hours = Number(raw);

  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(
      "FRICTION_LOG_OUTCOME_LOOKBACK_HOURS must be a non-negative number"
    );
  }

  return hours * 60 * 60 * 1000;
}

/**
 * @param {string} repo
 * @param {string} token
 * @param {Date} since
 */
async function listClosedFrictionIssuesSince(repo, token, since) {
  /** @type {unknown[]} */
  const issues = await githubJson(
    repo,
    token,
    `/issues?labels=${FRICTION_LABEL}&state=closed&since=${since.toISOString()}&per_page=100`
  );

  if (!Array.isArray(issues)) {
    throw new Error("GitHub issues response was not an array");
  }

  return issues.filter(
    (issue) =>
      typeof issue === "object" &&
      issue !== null &&
      "number" in issue &&
      !("pull_request" in issue && issue.pull_request)
  );
}

/**
 * Closed friction issues touched since `since` that lack a trusted outcome
 * comment (only claim/skip markers from automation or owners).
 *
 * @param {string} repo
 * @param {string} token
 * @param {Date} since
 * @param {string[]} ownerLogins
 * @returns {Promise<number[]>}
 */
export async function findMissingOutcomeComments(
  repo,
  token,
  since,
  ownerLogins
) {
  const closedIssues = await listClosedFrictionIssuesSince(repo, token, since);
  const checked = await Promise.all(
    closedIssues.map(async (issue) => {
      const comments = await listComments(repo, token, Number(issue.number));
      return {
        issueNumber: Number(issue.number),
        missing: !hasTrustedOutcomeComment(comments, ownerLogins),
      };
    })
  );

  return checked.filter(({ missing }) => missing).map(({ issueNumber }) => issueNumber);
}

/** GitHub issue comments are returned oldest-first; one page misses markers past 100. */
export const COMMENTS_PAGE_SIZE = 100;

/**
 * @param {(page: number) => Promise<unknown[]>} fetchPage
 * @param {number} [pageSize]
 */
export async function fetchAllPages(fetchPage, pageSize = COMMENTS_PAGE_SIZE) {
  /** @type {unknown[]} */
  const all = [];
  let page = 1;

  while (true) {
    const batch = await fetchPage(page);

    if (!Array.isArray(batch)) {
      throw new Error("GitHub paginated response was not an array");
    }

    all.push(...batch);

    if (batch.length < pageSize) {
      break;
    }

    page += 1;
  }

  return all;
}

/**
 * @param {string} repo
 * @param {string} token
 * @param {number} issueNumber
 */
async function listComments(repo, token, issueNumber) {
  return fetchAllPages((page) =>
    githubJson(
      repo,
      token,
      `/issues/${issueNumber}/comments?per_page=${COMMENTS_PAGE_SIZE}&page=${page}`
    )
  );
}

/**
 * @param {string} prompt
 * @param {string} repo
 * @param {string} apiKey
 * @param {string} startingRef
 * @param {string | null} model
 */
async function spawnCursorAgent(prompt, repo, apiKey, startingRef, model) {
  const response = await fetch(CURSOR_API, {
    body: JSON.stringify(
      buildAgentRequest({ model, prompt, repo, startingRef })
    ),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });

  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Grok Build ${response.status}: ${body}`);
  }

  return JSON.parse(body);
}

/**
 * Model id sent as `model.id`. `FRICTION_LOG_MODEL=default` (or `none`) omits
 * the field so Grok Build falls back to the user / team default model.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null}
 */
export function resolveModel(env) {
  const raw = (env.FRICTION_LOG_MODEL ?? "").trim();

  if (raw === "") {
    return DEFAULT_MODEL;
  }

  if (raw === "default" || raw === "none") {
    return null;
  }

  return raw;
}

/**
 * @param {{ prompt: string, repo: string, startingRef: string, model: string | null }} input
 */
export function buildAgentRequest(input) {
  /** @type {Record<string, unknown>} */
  const request = {
    name: "Friction log investigator",
    prompt: { text: input.prompt },
    repos: [
      {
        startingRef: input.startingRef,
        url: `https://github.com/${input.repo}`,
      },
    ],
  };

  if (input.model) {
    request.model = { id: input.model };
  }

  return request;
}

/**
 * @param {unknown} payload
 * @returns {string | null}
 */
export function extractAgentUrl(payload) {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("agent" in payload)
  ) {
    return null;
  }

  const { agent } = payload;

  if (typeof agent !== "object" || agent === null) {
    return null;
  }

  if ("url" in agent && typeof agent.url === "string") {
    return agent.url;
  }

  if ("id" in agent && typeof agent.id === "string") {
    return `https://cursor.com/agents/${agent.id}`;
  }

  return null;
}

/**
 * @param {string} repo
 * @param {string} token
 * @param {number} issueNumber
 * @param {string} body
 */
async function postIssueComment(repo, token, issueNumber, body) {
  const url = `${GITHUB_API}/repos/${repo}/issues/${issueNumber}/comments`;
  const response = await fetch(url, {
    body: JSON.stringify({ body }),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    method: "POST",
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `GitHub ${response.status} POST /issues/${issueNumber}/comments: ${text}`
    );
  }

  return await response.json();
}

/**
 * @param {Record<string, string | boolean | number | null>} result
 */
async function finishSweep(result) {
  console.log(JSON.stringify(result, null, 2));
  await writeGithubOutput(result);
  return result;
}

/**
 * @param {Record<string, string | boolean | number | null>} result
 */
async function writeGithubOutput(result) {
  const outputPath = process.env.GITHUB_OUTPUT;

  if (!outputPath) {
    return;
  }

  const lines = Object.entries(result).map(([key, value]) => `${key}=${value}`);
  await appendFile(outputPath, `${lines.join("\n")}\n`);
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function resolveRepo(env) {
  const repo = env.FRICTION_LOG_REPO ?? env.GITHUB_REPOSITORY;

  if (!repo) {
    throw new Error("FRICTION_LOG_REPO or GITHUB_REPOSITORY is required");
  }

  return repo;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} repo
 * @returns {string[]}
 */
export function resolveOwnerLogins(env, repo) {
  const fromEnv = env.FRICTION_LOG_OWNER;
  const source = fromEnv || repo.split("/")[0] || DEFAULT_OWNER_LOGINS[0];

  return source
    .split(",")
    .map((login) => login.trim())
    .filter(Boolean);
}

export function resolveAllowedAssociations(env) {
  return parseAllowedAssociations(env.FRICTION_LOG_ALLOWED_ASSOCIATIONS);
}

/**
 * @param {{ dryRun: boolean, force: boolean, env?: NodeJS.ProcessEnv }} options
 */
export async function runSweep(options) {
  const env = options.env ?? process.env;
  const repo = resolveRepo(env);
  const ownerLogins = resolveOwnerLogins(env, repo);
  const allowedAssociations = resolveAllowedAssociations(env);
  const startingRef = env.FRICTION_LOG_REF || "main";
  const model = resolveModel(env);
  const paused = env.FRICTION_LOG_PAUSED === "true";
  const token = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  const cursorKey = env.CURSOR_API_KEY;

  if (!token) {
    throw new Error("GH_TOKEN or GITHUB_TOKEN is required");
  }

  const openIssues = await listOpenFrictionIssues(repo, token);
  const outcomeSince = new Date(
    Date.now() - resolveOutcomeLookbackMs(env)
  );
  const missingOutcome = await findMissingOutcomeComments(
    repo,
    token,
    outcomeSince,
    ownerLogins
  );
  const numberedIssues = openIssues.filter(
    (issue) => typeof issue === "object" && issue !== null && "number" in issue
  );
  const withComments = await Promise.all(
    numberedIssues.map(async (issue) => ({
      comments: await listComments(repo, token, Number(issue.number)),
      issue,
    }))
  );

  /** @type {Array<{ comments: unknown[], issue: (typeof numberedIssues)[number] }>} */
  const eligible = [];
  let skippedCount = 0;

  for (const { comments, issue } of withComments) {
    const verdict = isEligible(issue, comments, {
      allowedAssociations,
      force: options.force,
      ownerLogins,
    });

    if (verdict.eligible) {
      const omitted =
        comments.length -
        trustedIssueComments(comments, allowedAssociations).length;

      if (omitted > 0) {
        console.log(
          `Issue #${issue.number}: omitted ${omitted} comment(s) whose author association is not allowed`
        );
      }

      eligible.push({ comments, issue });
    } else if (verdict.reason === "author-association") {
      console.log(
        `Issue #${issue.number} ineligible: author association ${describeAuthorAssociation(
          "author_association" in issue ? issue.author_association : undefined
        )} is not allowed`
      );
    } else if (verdict.reason === "skipped") {
      skippedCount += 1;
    }
  }

  const eligibleIssues = eligible.map(({ issue }) => issue);
  const result = {
    agentUrl: null,
    dryRun: options.dryRun,
    eligibleCount: eligibleIssues.length,
    missingOutcome: missingOutcome.length > 0 ? missingOutcome.join(",") : null,
    model: model ?? "default",
    openCount: openIssues.length,
    paused,
    repo,
    skippedCount,
    spawned: false,
    unclaimed: null,
  };

  if (missingOutcome.length > 0) {
    console.warn(
      `Closed friction issue(s) missing an outcome comment: ${missingOutcome.join(", ")}`
    );
  }

  if (eligibleIssues.length === 0) {
    return finishSweep(result);
  }

  if (paused) {
    console.log("Paused via FRICTION_LOG_PAUSED. Not spawning.");
    return finishSweep(result);
  }

  // The prompt lists at most MAX_ISSUES_IN_PROMPT issues. Claiming more than
  // that would suppress issues the agent was never told to investigate.
  const investigated = eligible.slice(0, MAX_ISSUES_IN_PROMPT);
  const prompt = buildInvestigatorPrompt(
    investigated.map(({ comments, issue }) => ({
      body: typeof issue.body === "string" ? issue.body : "",
      comments,
      html_url: typeof issue.html_url === "string" ? issue.html_url : "",
      number: Number(issue.number),
      title: typeof issue.title === "string" ? issue.title : "",
    })),
    { allowedAssociations, repo }
  );

  if (options.dryRun) {
    console.log("Dry run. Prompt that would be sent:\n");
    console.log(prompt);
    return finishSweep(result);
  }

  if (!cursorKey) {
    console.log(
      "CURSOR_API_KEY is not set. Scan complete; not spawning an agent."
    );
    return finishSweep(result);
  }

  const spawned = await spawnCursorAgent(
    prompt,
    repo,
    cursorKey,
    startingRef,
    model
  );
  const agentUrl = extractAgentUrl(spawned);

  result.spawned = true;
  result.agentUrl = agentUrl;

  // The agent is already running. A failed claim write must not abort the
  // sweep: that would drop the final JSON and the GitHub output, and the run
  // would look like the spawn itself failed.
  const claimBody = claimMarkerForDate();
  const claims = await Promise.allSettled(
    investigated.map(({ issue }) =>
      postIssueComment(repo, token, Number(issue.number), claimBody)
    )
  );
  const unclaimed = investigated
    .filter((_, index) => claims[index].status === "rejected")
    .map(({ issue }) => Number(issue.number));

  if (unclaimed.length > 0) {
    result.unclaimed = unclaimed.join(",");
    console.warn(
      `Claim comment failed for issue(s) ${unclaimed.join(", ")}. A later run today may spawn a second investigator.`
    );
  }

  console.log(`Spawned investigator: ${agentUrl ?? JSON.stringify(spawned)}`);
  return finishSweep(result);
}
