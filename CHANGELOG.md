# Changelog

## [0.2.0] — 2026-06-23

### Added

- **GitHub PR lookup** — new `GitHubClient` class searches all TransActComm repos
  (`TravelTracker`, `Portage-backend`, `Portage-frontend`) for open PRs matching a
  Jira issue key in the title or body.
  - `searchPrs(issueKey)` — search across all repos, deduplicated and sorted.
  - `findPrsForIssueKeys(keys)` — batched search for up to 20 keys, grouped by key.
- **`prs <ISSUE-KEY>` CLI command** — search and display PRs matching an issue key.
- **`--with-prs` flag on `search`** — append associated PR info to each search result.
- **`describeGitHubError(err)`** — utility to format GitHub API errors into readable
  messages.
- **Exported types**: `PrInfo`, `PrSearchResult`.
- **Test suite** — vitest config, 18 GitHubClient tests, 9 error-helpers tests.
- **`.env.example`** — added `GH_TOKEN` documentation.

### Changed

- **`tsconfig.json`** — excluded test files from compilation.
- **`package.json`** — added `test` and `test:watch` scripts.
