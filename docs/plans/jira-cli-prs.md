# GitHub PR Lookup for jira-cli

**Ticket:** (none yet — planning artifact)

**Feature summary:** Two-part addition to the jira-cli that queries the GitHub API for pull requests related to Jira issues, across the three TransActComm repositories.

---

## Motivation

Developers frequently need to check whether a Jira ticket has associated PRs in any of the three TransActComm repos (TravelTracker, Portage-backend, Portage-frontend). Currently this requires manually visiting GitHub and searching each repo. Adding `prs` and `--with-prs` to the CLI saves context-switching and makes the daily workflow faster.

---

## Architecture Decisions

### 1. Separate `GitHubClient` class (following `JiraClient` pattern)

A new class in its own file `github-client.ts` mirrors the `JiraClient` structure — constructor reads auth from env, uses axios (already a dependency), throws on errors. This keeps concerns separated and the pattern consistent.

### 2. GitHub REST API (not GraphQL)

The `/search/issues` REST endpoint is simpler, already supports cross-repo search, and avoids adding a GraphQL dependency. The trade-off: `head.ref` (branch name) is NOT available in `/search/issues` results — only in the dedicated pulls endpoint. For the MVP, we accept this and match + display what's available (title, number, state, author, repo). The branch name can be added in a follow-up if needed.

### 3. Title/body search only (not branch name)

GitHub's search/issues endpoint indexes PR titles and bodies. Searching `type:pr state:open repo:X TRIPS-NNNN` finds PRs where the key appears in the title or description. Branch-name-only matches are not caught by this approach — a known limitation documented below.

### 4. Per-repo iteration with `Promise.all`

The three target repos are searched concurrently via `Promise.all`. This is faster than a single OR query and makes the repo list easy to configure.

### 5. `--with-prs` as a post-processing step

After the search results are fetched from Jira, issue keys are extracted and sent to GitHub in a single batched search query (`TRIPS-1267 OR TRIPS-1268 OR ...`). Results are grouped by key and appended to the output.

---

## API Contracts

### GitHub search issues (REST)

```
GET https://api.github.com/search/issues
Authorization: Bearer <GH_TOKEN>
Accept: application/vnd.github+json

Query params:
  q: type:pr state:open repo:TransActComm/TravelTracker TRIPS-1267
  per_page: 100
```

Response shape (relevant fields only):

```json
{
  "total_count": 2,
  "items": [
    {
      "number": 123,
      "title": "Add approval workflow for TRIPS-1267",
      "state": "open",
      "pull_request": { "merged_at": null, "url": "..." },
      "repository_url": "https://api.github.com/repos/TransActComm/Portage-backend",
      "user": { "login": "jdoe" },
      "created_at": "2026-06-20T10:00:00Z",
      "html_url": "https://github.com/TransActComm/Portage-backend/pull/123"
    }
  ]
}
```

### Output format: `prs` command

```
Searching TransActComm repos for PRs matching TRIPS-1267...

TransActComm/Portage-backend
  #123  Add approval workflow for TRIPS-1267  (jdoe — open)

TransActComm/Portage-frontend
  #456  Implement TRIPS-1267 UI changes  (jdoe — merged)

2 PR(s) found across 2 repos
```

If no PRs found:
```
No PRs found matching TRIPS-1267 across TransActComm repos.
```

### Output format: `search --with-prs`

Augments existing search output with appended lines:

```
3 issue(s):
  TRIPS-1267  Add approval workflow
    → TransActComm/Portage-backend  #123  (jdoe — open)
  TRIPS-1268  Fix login bug
    → No PRs found
  TRIPS-1269  Update config schema
    → TransActComm/Portage-frontend  #456  (jdoe — merged)
    → TransActComm/TravelTracker  #89  (asmith — open)
```

---

## File Structure

### New files

| File | Purpose |
|---|---|
| `src/github-client.ts` | `GitHubClient` class — constructor, `searchPrs(key)`, `findPrsForIssueKeys(keys)`, types |

### Modified files

| File | What changes |
|---|---|
| `src/cli.ts` | Add `prs` command case; add `--with-prs` flag parsing to `search` case; update `USAGE` constant |
| `src/index.ts` | Re-export `GitHubClient` class and `PrInfo`/`PrSearchResult` types |
| `.env.example` | Add `GH_TOKEN` documentation |

### Unchanged / out of scope

- `src/config.ts` — no changes needed; `GitHubClient` reads `GH_TOKEN` directly from `process.env`
- `src/jira-client.ts` — no changes
- `src/slim.ts` — no changes
- `package.json` — no new dependencies (axios already installed)
- `TravelTracker/`, `Portage-backend/`, `Portage-frontend/` — no changes

---

## Implementation Steps

### Step 1: Create `src/github-client.ts`

**Structure (matches JiraClient pattern):**

```typescript
export interface PrInfo {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  repo: string;       // "owner/name"
  author: string;
  createdAt: string;
  htmlUrl: string;
}

export type PrSearchResult = PrInfo;

export class GitHubClient {
  private readonly http: AxiosInstance;
  private readonly repos: string[];

  constructor();
  // - Reads GH_TOKEN from process.env (throws if missing, matching describeError pattern)
  // - Creates axios instance with baseURL: https://api.github.com
  // - Sets Authorization: Bearer ${token}
  // - Sets Accept: application/vnd.github+json
  // - Installs retry interceptor (same retry logic as JiraClient)

  async searchPrs(issueKey: string): Promise<PrSearchResult[]>;
  // 1. Runs Promise.all across the three repos, each calling:
  //    GET /search/issues?q=type:pr+state:open+repo:TransActComm/<REPO>+<key>
  // 2. Parses items into PrSearchResult[] (extract repo name from repository_url)
  // 3. Deduplicates by html_url
  // 4. Returns flat array sorted by repo name then PR number

  async findPrsForIssueKeys(keys: string[]): Promise<Map<string, PrSearchResult[]>>;
  // 1. Batches up to 20 keys into a single query: "TRIPS-1267 OR TRIPS-1268 OR ... type:pr state:open org:TransActComm"
  // 2. Groups results by the key they matched (extract key from each result — check title against key patterns)
  // 3. Keys beyond 20 are logged as a warning and skipped
  // 4. Returns Map<issueKey, PrSearchResult[]>
}
```

**Key design points:**

- Constructor throws immediately if `GH_TOKEN` is missing (fail fast).
- Retry interceptor matches JiraClient's exactly (429/5xx with exponential backoff).
- `searchPrs` runs three concurrent requests — one per repo.
- The `searchPrs` method is self-contained for the `prs` command.
- `findPrsForIssueKeys` is an optimized path for `--with-prs` that uses a single search with all keys OR'd together.

**Matching logic in `findPrsForIssueKeys`:** Each search result's title is checked against each key to determine which key(s) it matches. A PR title like "Fix TRIPS-1267 and TRIPS-1268" would appear under both keys. Matching uses `title.includes(key)` (case-insensitive).

### Step 2: Modify `src/cli.ts`

**Add `prs` command case** (inside the existing `switch`):

```
case 'prs': {
  const [key] = args;
  if (!key) throw new Error('Usage: prs <ISSUE-KEY>');
  const gh = new GitHubClient();
  const results = await gh.searchPrs(key.toUpperCase());
  // Group results by repo and print with the format shown above
}
```

**Add `--with-prs` flag to `search` case:**

```
case 'search': {
  const withPrs = args.includes('--with-prs');
  const all = args.includes('--all');
  const [jql, max] = args.filter((a) => a !== '--all' && a !== '--with-prs');
  // ... existing search logic ...
  // After printing search results, if withPrs:
  //   1. Collect all issue keys from results
  //   2. Call gh.findPrsForIssueKeys(keys)
  //   3. Append PR info lines to each issue's output
}
```

**Update `USAGE` constant:**

Add documentation for `prs` command:
```
  prs <ISSUE-KEY>
      Search TransActComm GitHub repos (TravelTracker, Portage-backend,
      Portage-frontend) for open PRs matching the issue key in title or body.
```

Update `search` documentation:
```
  search "<JQL>" [maxResults] [--all] [--with-prs]
      ...
      --with-prs also fetches associated GitHub PRs for each result.
```

**Important:** Do NOT reorder or reformat existing switch cases. Insert new cases alphabetically or at the end after the `link` case. Maintain the existing error handling pattern (`throw new Error(...)`).

### Step 3: Modify `src/index.ts`

Add exports:

```typescript
export { GitHubClient } from './github-client.js';
export type { PrInfo, PrSearchResult } from './github-client.js';
```

### Step 4: Update `.env.example`

Add below the existing JIRA entries:

```
# GitHub personal access token (with 'repo' scope) for PR lookup
# Create at https://github.com/settings/tokens
GH_TOKEN=your-github-token
```

---

## Error Handling

- **Missing `GH_TOKEN`:** `GitHubClient` constructor throws with a clear message: `"GH_TOKEN env var is required. Create one at https://github.com/settings/tokens and add it to .env"`
- **GitHub API errors:** Reuse the same `describeError`-style pattern but scoped to GitHub. The catch block in `cli.ts` already handles all errors uniformly.
- **Rate limiting:** The retry interceptor handles 429s. If GitHub rate limits are exhausted, the error message will indicate so.
- **Network failures:** Same retry as JiraClient for `ECONNABORTED` and 5xx.
- **No results:** Graceful message: `"No PRs found matching TRIPS-1267 across TransActComm repos."`

---

## Known Limitations (out of scope for this feature)

1. **Branch name matching:** The GitHub search/issues endpoint does not index PR branch names. PRs where the issue key appears only in the branch name (not title or body) will not be found. A future enhancement could use the GraphQL API or the Git refs endpoint to cover this case.
2. **Merged PRs not returned by default:** We search `state:open`. Closed/merged PRs are excluded. A `--all-states` flag could be added later.
3. **No branch name display:** As a consequence of using `/search/issues`, the `head.ref` (branch name) is not available in the response. If branch name display is needed, a follow-up could fetch each PR's details from the pulls endpoint or switch to GraphQL.

---

## Verification

After implementation:

```bash
# Typecheck
npm run typecheck

# Test the prs command (after adding GH_TOKEN to .env)
npm run cli -- prs TRIPS-1267

# Test --with-prs flag
npm run cli -- search "key = TRIPS-1267" --with-prs

# Test --with-prs combined with --all
npm run cli -- search "project = TRIPS" --all --with-prs
```
