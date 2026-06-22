import axios, { AxiosInstance, isAxiosError } from 'axios';

const MAX_RETRIES = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PrInfo {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  /** "owner/name" — e.g. "TransActComm/Portage-backend" */
  repo: string;
  author: string;
  createdAt: string;
  htmlUrl: string;
  reviewStatus: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'COMMENTED';
}

export type PrSearchResult = PrInfo;

const GH_REPOS = [
  'TransActComm/TravelTracker',
  'TransActComm/Portage-backend',
  'TransActComm/Portage-frontend',
] as const;

/**
 * Minimal client over the GitHub REST API for finding PRs related to Jira issues.
 * Auth is Bearer token from GH_TOKEN env var.
 */
export class GitHubClient {
  private readonly http: AxiosInstance;

  constructor() {
    const token = process.env.GH_TOKEN?.trim();
    if (!token) {
      throw new Error(
        'GH_TOKEN env var is required. Create one at https://github.com/settings/tokens and add it to .env',
      );
    }

    this.http = axios.create({
      baseURL: 'https://api.github.com',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
      },
      timeout: 30_000,
      paramsSerializer: (params: Record<string, unknown>) => {
        return Object.entries(params)
          .map(([key, val]) => `${key}=${encodeURIComponent(String(val)).replace(/%2F/g, '/')}`)
          .join('&');
      },
    });
    this.installRetry();
  }

  /**
   * Retry transient failures: 429 (rate limit — honor Retry-After) and 5xx / timeouts,
   * with exponential backoff. Matches JiraClient retry pattern exactly.
   */
  private installRetry(): void {
    this.http.interceptors.response.use(undefined, async (error) => {
      const config: any = error.config;
      const status: number | undefined = error.response?.status;
      const retryable =
        status === 429 || (status !== undefined && status >= 500 && status < 600) || error.code === 'ECONNABORTED';
      if (!config || !retryable) throw error;

      config.__retryCount = (config.__retryCount ?? 0) + 1;
      if (config.__retryCount > MAX_RETRIES) throw error;

      const retryAfter = Number(error.response?.headers?.['retry-after']);
      const delayMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(500 * 2 ** (config.__retryCount - 1), 8000);
      await sleep(delayMs);
      return this.http(config);
    });
  }

  /**
   * Search all three TransActComm repos for open PRs whose title or body
   * references the given issue key. Returns results sorted by repo then PR number.
   */
  async searchPrs(issueKey: string): Promise<PrSearchResult[]> {
    const settled = await Promise.allSettled(
      GH_REPOS.map(async (repo) => {
        try {
          const res = await this.http.get<{ total_count: number; items: any[] }>('/search/issues', {
            params: { q: `type:pr state:open repo:${repo} ${issueKey}`, per_page: 100 },
          });
          return this.parseItems(res.data.items);
        } catch (err) {
          console.error(`Warning: search failed for ${repo}`);
          return [];
        }
      }),
    );

    const flat = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const deduped = this.deduplicate(flat).sort((a, b) => {
      if (a.repo < b.repo) return -1;
      if (a.repo > b.repo) return 1;
      return a.number - b.number;
    });

    // Fetch review status for each PR in parallel
    const statuses = await Promise.allSettled(
      deduped.map(async (pr) => {
        const reviewStatus = await this.getReviewStatus(pr.repo, pr.number);
        return { htmlUrl: pr.htmlUrl, reviewStatus };
      }),
    );

    const statusMap = new Map<string, PrInfo['reviewStatus']>();
    for (const result of statuses) {
      if (result.status === 'fulfilled') {
        statusMap.set(result.value.htmlUrl, result.value.reviewStatus);
      }
    }

    return deduped.map((pr) => ({
      ...pr,
      reviewStatus: statusMap.get(pr.htmlUrl) ?? 'REVIEW_REQUIRED',
    }));
  }

  /**
   * Batched PR search for multiple issue keys (max 20). Splits keys into chunks
   * of max 4 to stay under GitHub's 5-operator limit per query, runs multiple
   * queries in parallel, deduplicates results, then groups by matching key.
   *
   * Keys beyond 20 are logged as a warning and skipped.
   */
  async findPrsForIssueKeys(keys: string[]): Promise<Map<string, PrSearchResult[]>> {
    const allKeys = keys.slice(0, 20);
    if (keys.length > 20) {
      console.error(`Warning: --with-prs supports up to 20 keys; ${keys.length - 20} key(s) skipped.`);
    }

    if (allKeys.length === 0) return new Map();

    // Split into chunks of 4 to stay under GitHub's 5-operator limit
    const CHUNK_SIZE = 4;
    const chunks: string[][] = [];
    for (let i = 0; i < allKeys.length; i += CHUNK_SIZE) {
      chunks.push(allKeys.slice(i, i + CHUNK_SIZE));
    }

    const settled = await Promise.allSettled(
      chunks.map(async (chunk) => {
        const query = `(${chunk.join(' OR ')}) type:pr state:open org:TransActComm`;
        const { data } = await this.http.get<{ total_count: number; items: any[] }>('/search/issues', {
          params: { q: query, per_page: 100 },
        });
        return { items: data.items, keys: chunk };
      }),
    );

    const allItems: any[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        allItems.push(...result.value.items);
      }
    }

    // Deduplicate by htmlUrl (same PR could match multiple chunks)
    const seen = new Set<string>();
    const uniqueItems: any[] = [];
    for (const item of allItems) {
      if (!seen.has(item.html_url)) {
        seen.add(item.html_url);
        uniqueItems.push(item);
      }
    }

    const grouped = new Map<string, PrSearchResult[]>();
    for (const item of uniqueItems) {
      const titleUpper = (item.title ?? '').toUpperCase();
      const bodyUpper = (item.body ?? '').toUpperCase();
      for (const key of allKeys) {
        if (titleUpper.includes(key.toUpperCase()) || bodyUpper.includes(key.toUpperCase())) {
          const pr = this.parseItems([item])[0];
          const existing = grouped.get(key) ?? [];
          existing.push(pr);
          grouped.set(key, existing);
        }
      }
    }

    for (const [, prs] of grouped) {
      prs.sort((a, b) => {
        if (a.repo < b.repo) return -1;
        if (a.repo > b.repo) return 1;
        return a.number - b.number;
      });
    }

    // Fetch review status for each unique PR in parallel
    const uniquePrMap = new Map<string, { repo: string; number: number }>();
    for (const [, prs] of grouped) {
      for (const pr of prs) {
        if (!uniquePrMap.has(pr.htmlUrl)) {
          uniquePrMap.set(pr.htmlUrl, { repo: pr.repo, number: pr.number });
        }
      }
    }

    const statuses = await Promise.allSettled(
      [...uniquePrMap.entries()].map(async ([htmlUrl, { repo, number }]) => {
        const reviewStatus = await this.getReviewStatus(repo, number);
        return { htmlUrl, reviewStatus };
      }),
    );

    const statusMap = new Map<string, PrInfo['reviewStatus']>();
    for (const result of statuses) {
      if (result.status === 'fulfilled') {
        statusMap.set(result.value.htmlUrl, result.value.reviewStatus);
      }
    }

    for (const [, prs] of grouped) {
      for (const pr of prs) {
        pr.reviewStatus = statusMap.get(pr.htmlUrl) ?? 'REVIEW_REQUIRED';
      }
    }

    return grouped;
  }

  private parseItems(items: any[]): PrSearchResult[] {
    return items.map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state === 'closed' && item.pull_request?.merged_at ? 'merged' : item.state,
      repo: this.extractRepo(item.repository_url),
      author: item.user?.login ?? 'unknown',
      createdAt: item.created_at,
      htmlUrl: item.html_url,
      reviewStatus: 'REVIEW_REQUIRED',
    }));
  }

  /** Extract "owner/name" from a GitHub API repository URL. */
  private extractRepo(url: string): string {
    return url.replace('https://api.github.com/repos/', '');
  }

  /** Fetch review status for a single PR via the GitHub Reviews API. */
  private async getReviewStatus(repo: string, prNumber: number): Promise<PrInfo['reviewStatus']> {
    const { data } = await this.http.get<any[]>(`/repos/${repo}/pulls/${prNumber}/reviews`);
    // Determine status: APPROVED beats everything, CHANGES_REQUESTED beats COMMENTED
    let hasChangesRequested = false;
    let hasCommented = false;
    for (const review of data) {
      if (review.state === 'APPROVED') return 'APPROVED';
      if (review.state === 'CHANGES_REQUESTED') hasChangesRequested = true;
      if (review.state === 'COMMENTED') hasCommented = true;
    }
    if (hasChangesRequested) return 'CHANGES_REQUESTED';
    if (hasCommented) return 'COMMENTED';
    return 'REVIEW_REQUIRED';
  }

  /** Deduplicate by html_url (same PR can't appear in two repos). */
  private deduplicate(items: PrSearchResult[]): PrSearchResult[] {
    const seen = new Set<string>();
    return items.filter((item) => {
      if (seen.has(item.htmlUrl)) return false;
      seen.add(item.htmlUrl);
      return true;
    });
  }
}

/** Turn a GitHub axios error into a concise readable message. */
export function describeGitHubError(err: unknown): string {
  if (isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data as { message?: string; errors?: Array<{ message: string }> } | undefined;
    let detail = data?.message || err.message;
    if (data?.errors && data.errors.length > 0) {
      const extra = data.errors.map((e) => e.message).join('; ');
      detail += `: ${extra}`;
    }
    return `GitHub API error${status ? ` (${status})` : ''}: ${detail}`;
  }
  return err instanceof Error ? err.message : String(err);
}
