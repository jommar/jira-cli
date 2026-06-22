# jira-cli

Minimal Jira REST API client/service (Node + TypeScript) for `pathwise.atlassian.net`.

## Setup

```bash
cd jira-cli
npm install
```

Configure `.env` (Atlassian Cloud uses Basic auth — `email:api-token`; GitHub uses a personal access token):

```
JIRA_BASE_URL=https://pathwise.atlassian.net
JIRA_EMAIL=you@pathwisek12.com
JIRA_TOKEN=<atlassian-api-token>
GH_TOKEN=your-github-token
```

- **Jira**: Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
- **GitHub**: Create a personal access token (classic, with `repo` scope) at <https://github.com/settings/tokens>.
`.env` is gitignored — never commit it.

## Verify credentials

```bash
npm run whoami
```

Prints your display name / accountId if auth works.

## CLI

```bash
npm run cli -- get TRIPS-1267              # slim shape (default) — ~95% smaller than raw
npm run cli -- get TRIPS-1267 --raw        # full Jira payload
npm run cli -- search "project = TRIPS AND status = 'In Progress'" 10
npm run cli -- search "project = TRIPS" --all   # follow pagination, all matches
npm run cli -- search "project = TRIPS" --with-prs   # also fetch associated GitHub PRs
npm run cli -- comment TRIPS-1267 "Deployed to UAT"
npm run cli -- prs TRIPS-1267              # search GitHub for PRs matching the issue
npm run cli -- assign TRIPS-1267           # assign to you (or: <accountId> | none)
npm run cli -- linktypes                   # list link type names
npm run cli -- link TRIPS-1267 Blocks TRIPS-1290
npm run cli -- transitions TRIPS-1267
npm run cli -- transition TRIPS-1267 31 "Moving to In Progress"
```

## Slim responses (token-saving)

Raw Jira issues are large (50+ fields, ADF JSON, avatar/links). For dev/agent work the
client can return a compact shape — typically a **~95% size reduction** (e.g. 14.5 KB → 0.75 KB):

- `getIssueSlim(key)` / `searchSlim(jql)` request only `DEV_FIELDS` (server-side projection)
  and flatten via `toSlimIssue`.
- `SlimIssue`: `key, summary, status, type, assignee, reporter, priority, labels, created,
  updated, parent, subtasks, description, comments[], attachments[]`.
- `comments[]` is `{ author, created, body }`; `description` and comment bodies are ADF
  converted to plain text (`adfToText`).
- `attachments[]` is `{ id, filename, author, created, size, mimeType, content, thumbnail }`.
- Need everything? Use the raw `getIssue`/`search` methods (or `get --raw`).

## Library

```ts
import { JiraClient, GitHubClient, describeGitHubError } from './src/index.js';

const jira = new JiraClient();
const issue = await jira.getIssue('TRIPS-1267');
const { issues } = await jira.search('project = TRIPS ORDER BY created DESC', { maxResults: 20 });
await jira.createIssue({ projectKey: 'TRIPS', issueType: 'Task', summary: 'New task', description: 'Details' });

const gh = new GitHubClient();
const prs = await gh.searchPrs('TRIPS-1267');
console.log(`${prs.length} PR(s) found`);
```

## API surface (`JiraClient`)

| Method | Description |
| --- | --- |
| `whoami()` | Current user (credential check) |
| `getIssue(key, fields?)` | Fetch one issue (raw) |
| `getIssueSlim(key)` | Fetch one issue, compact dev shape (auto-fetches all comments if truncated) |
| `getComments(key)` | All comments on an issue (paginated) |
| `search(jql, opts?)` | JQL search, one page (POST `/search/jql`, cursor paging) |
| `searchSlim(jql, opts?)` | One-page JQL search, compact dev shape |
| `searchAll(jql, opts?)` | JQL search across all pages (follows `nextPageToken`; `max` cap) |
| `searchAllSlim(jql, opts?)` | All-pages JQL search, compact dev shape |
| `createIssue(input)` | Create an issue |
| `updateIssue(key, fields)` | Update fields |
| `addComment(key, body)` | Add a comment (plain text → ADF) |
| `assignIssue(key, accountId)` | Assign to an accountId (or `null` to unassign) |
| `assignToMe(key)` | Assign to the authenticated user |
| `listIssueLinkTypes()` | Available link types (name + inward/outward) |
| `linkIssues(input)` | Link two issues (e.g. Blocks/Relates), optional comment |
| `listTransitions(key)` | Available status transitions |
| `transitionIssue(key, id, opts?)` | Move to a new status (optional comment/fields) |

## API surface (`GitHubClient`)

| Method | Description |
| --- | --- |
| `searchPrs(issueKey)` | Search all TransActComm repos for open PRs matching the issue key (title or body) |
| `findPrsForIssueKeys(keys)` | Batched PR search for multiple issue keys (max 20); returns a `Map<key, PrInfo[]>` |

### Exported types

| Type | Description |
| --- | --- |
| `PrInfo` / `PrSearchResult` | `{ number, title, state, repo, author, createdAt, htmlUrl }` |
| `describeGitHubError(err)` | Format a GitHub API error into a readable message |

## Tests

```bash
npm run test              # run all tests (vitest)
npm run test:watch        # watch mode
```

Covers `GitHubClient`, `describeGitHubError`, and error helpers — 27 tests.

## Robustness

- **Retries** transient failures (HTTP 429 with `Retry-After`, and 5xx / timeouts) with
  exponential backoff (up to 3 attempts). Non-retryable errors (e.g. 404/400) fail fast.
- **Pagination is handled** — `searchAll`/`searchAllSlim` follow `nextPageToken`, and
  `getIssueSlim` auto-fetches the full comment thread when the embedded field is truncated.
