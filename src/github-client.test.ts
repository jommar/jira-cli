import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { GitHubClient, PrSearchResult } from './github-client.js';

// Mock only axios.create — keep real AxiosError and isAxiosError for other tests
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('axios', async () => {
  const real = await vi.importActual<typeof import('axios')>('axios');
  return {
    default: {
      create: createMock,
      AxiosError: real.AxiosError,
      isAxiosError: real.isAxiosError,
    },
  };
});

interface MockAxiosInstance {
  get: Mock;
  post: Mock;
  put: Mock;
  interceptors: {
    response: {
      use: Mock;
    };
  };
  defaults: { headers: { common: Record<string, string> } };
}

function mockAxiosInstance(): MockAxiosInstance {
  const interceptors = { response: { use: vi.fn() } };
  const instance: MockAxiosInstance = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    interceptors,
    defaults: { headers: { common: {} } },
  };
  createMock.mockReturnValue(instance);
  return instance;
}

describe('GitHubClient', () => {
  let http: MockAxiosInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    // Set a dummy token so constructor doesn't throw
    process.env.GH_TOKEN = 'ghp_testtoken123';
    http = mockAxiosInstance();
  });

  describe('constructor', () => {
    it('throws when GH_TOKEN is not set', () => {
      delete process.env.GH_TOKEN;
      expect(() => new GitHubClient()).toThrow('GH_TOKEN env var is required');
    });

    it('throws when GH_TOKEN is empty or whitespace', () => {
      process.env.GH_TOKEN = '   ';
      expect(() => new GitHubClient()).toThrow('GH_TOKEN env var is required');
    });

    it('creates axios instance with correct config', () => {
      new GitHubClient();
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          baseURL: 'https://api.github.com',
          headers: expect.objectContaining({
            Authorization: 'Bearer ghp_testtoken123',
            Accept: 'application/vnd.github+json',
          }),
          timeout: 30_000,
        }),
      );
    });

    it('registers a response interceptor for retry', () => {
      new GitHubClient();
      expect(http.interceptors.response.use).toHaveBeenCalledWith(undefined, expect.any(Function));
    });
  });

  describe('searchPrs', () => {
    it('returns sorted, deduplicated PRs across all repos', async () => {
      http.get
        // Repo 1 — TravelTracker: one result
        .mockResolvedValueOnce({
          data: {
            total_count: 1,
            items: [
              {
                number: 101,
                title: 'Add login fix TRIPS-42',
                state: 'open',
                pull_request: {},
                repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker',
                user: { login: 'alice' },
                created_at: '2025-01-01T00:00:00Z',
                html_url: 'https://github.com/TransActComm/TravelTracker/pull/101',
              },
            ],
          },
        })
        // Repo 2 — Portage-backend: one result
        .mockResolvedValueOnce({
          data: {
            total_count: 1,
            items: [
              {
                number: 42,
                title: 'Fix trips TRIPS-42',
                state: 'closed',
                pull_request: { merged_at: '2025-01-02T00:00:00Z' },
                repository_url: 'https://api.github.com/repos/TransActComm/Portage-backend',
                user: { login: 'bob' },
                created_at: '2025-01-01T00:00:00Z',
                html_url: 'https://github.com/TransActComm/Portage-backend/pull/42',
              },
            ],
          },
        })
        // Repo 3 — Portage-frontend: no results
        .mockResolvedValueOnce({
          data: { total_count: 0, items: [] },
        });

      // Mock review status for the two unique PRs
      http.get
        .mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] })
        .mockResolvedValueOnce({ data: [{ state: 'CHANGES_REQUESTED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-42');

      // Sorted by repo then number
      expect(results).toHaveLength(2);
      expect(results[0].repo).toBe('TransActComm/Portage-backend');
      expect(results[0].number).toBe(42);
      expect(results[0].state).toBe('merged');
      expect(results[0].reviewStatus).toBe('APPROVED');
      expect(results[1].repo).toBe('TransActComm/TravelTracker');
      expect(results[1].number).toBe(101);
      expect(results[1].state).toBe('open');
      expect(results[1].reviewStatus).toBe('CHANGES_REQUESTED');

      // 3 search calls + 2 review calls
      expect(http.get).toHaveBeenCalledTimes(5);
      expect(http.get).toHaveBeenCalledWith('/search/issues', {
        params: expect.objectContaining({
          q: expect.stringContaining('repo:TransActComm/TravelTracker'),
        }),
      });
    });

    it('deduplicates PRs with identical html_url', async () => {
      const prItem = {
        number: 42,
        title: 'Fix trips TRIPS-42',
        state: 'open',
        pull_request: {},
        repository_url: 'https://api.github.com/repos/TransActComm/Portage-backend',
        user: { login: 'bob' },
        created_at: '2025-01-01T00:00:00Z',
        html_url: 'https://github.com/TransActComm/Portage-backend/pull/42',
      };
      // Two repos return the same PR (shouldn't happen normally but guard against it)
      http.get
        .mockResolvedValueOnce({ data: { total_count: 1, items: [prItem] } })
        .mockResolvedValueOnce({ data: { total_count: 1, items: [prItem] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      http.get.mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-42');
      expect(results).toHaveLength(1);
      expect(results[0].reviewStatus).toBe('APPROVED');
    });

    it('handles single-repo failure and continues with other repos', async () => {
      http.get
        // Repo 1 — TravelTracker: one result
        .mockResolvedValueOnce({
          data: {
            total_count: 1,
            items: [
              {
                number: 101,
                title: 'Add login fix TRIPS-42',
                state: 'open',
                pull_request: {},
                repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker',
                user: { login: 'alice' },
                created_at: '2025-01-01T00:00:00Z',
                html_url: 'https://github.com/TransActComm/TravelTracker/pull/101',
              },
            ],
          },
        })
        // Repo 2 — Portage-backend: fails
        .mockRejectedValueOnce(new Error('Timeout'))
        // Repo 3 — Portage-frontend: no results
        .mockResolvedValueOnce({
          data: { total_count: 0, items: [] },
        });

      // Mock review status for the surviving PR
      http.get.mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] });

      const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-42');

      expect(results).toHaveLength(1);
      expect(results[0].repo).toBe('TransActComm/TravelTracker');
      expect(results[0].reviewStatus).toBe('APPROVED');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Warning: search failed for'));
      warnSpy.mockRestore();
    });

    it('returns empty array when no PRs match', async () => {
      http.get
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-9999');
      expect(results).toEqual([]);
    });
  });

  describe('findPrsForIssueKeys', () => {
    it('returns empty map for empty keys array', async () => {
      const client = new GitHubClient();
      const result = await client.findPrsForIssueKeys([]);
      expect(result.size).toBe(0);
      expect(http.get).not.toHaveBeenCalled();
    });

    it('searches org-wide and groups results by matching key in title', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          total_count: 2,
          items: [
            {
              number: 42,
              title: '[TRIPS-1267] Migration Enhancements',
              state: 'open',
              pull_request: {},
              repository_url: 'https://api.github.com/repos/TransActComm/Portage-backend',
              user: { login: 'bob' },
              created_at: '2025-01-01T00:00:00Z',
              html_url: 'https://github.com/TransActComm/Portage-backend/pull/42',
            },
            {
              number: 43,
              title: 'Fix cross-FY for TRIPS-1262',
              state: 'open',
              pull_request: {},
              repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker',
              user: { login: 'alice' },
              created_at: '2025-01-02T00:00:00Z',
              html_url: 'https://github.com/TransActComm/TravelTracker/pull/43',
            },
          ],
        },
      });

      // Mock review status for the two PRs
      http.get
        .mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] })
        .mockResolvedValueOnce({ data: [{ state: 'COMMENTED' }] });

      const client = new GitHubClient();
      const result = await client.findPrsForIssueKeys(['TRIPS-1267', 'TRIPS-1262', 'TRIPS-9999']);

      expect(http.get).toHaveBeenCalledTimes(3);
      expect(http.get).toHaveBeenCalledWith('/search/issues', {
        params: expect.objectContaining({
          q: expect.stringContaining('(TRIPS-1267 OR TRIPS-1262 OR TRIPS-9999)'),
        }),
      });

      expect(result.has('TRIPS-1267')).toBe(true);
      expect(result.get('TRIPS-1267')).toHaveLength(1);
      expect(result.get('TRIPS-1267')![0].number).toBe(42);
      expect(result.get('TRIPS-1267')![0].reviewStatus).toBe('APPROVED');

      expect(result.has('TRIPS-1262')).toBe(true);
      expect(result.get('TRIPS-1262')).toHaveLength(1);
      expect(result.get('TRIPS-1262')![0].number).toBe(43);
      expect(result.get('TRIPS-1262')![0].reviewStatus).toBe('COMMENTED');

      // No PR matched TRIPS-9999
      expect(result.has('TRIPS-9999')).toBe(false);
    });

    it('truncates keys beyond 20 and logs a warning', async () => {
      const manyKeys = Array.from({ length: 25 }, (_, i) => `TRIPS-${i}`);
      http.get.mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new GitHubClient();
      const result = await client.findPrsForIssueKeys(manyKeys);

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('5 key(s) skipped'));
      // With 20 keys split into chunks of 4, we expect 5 parallel queries
      expect(http.get).toHaveBeenCalledTimes(5);
      const allQueries = http.get.mock.calls.map((call: any) => call[1].params.q as string).join(' ');
      expect(allQueries).toContain('TRIPS-0');
      expect(allQueries).toContain('TRIPS-19');
      expect(allQueries).not.toContain('TRIPS-20');
      expect(result.size).toBe(0);
      warnSpy.mockRestore();
    });

    it('matches issue keys case-insensitively', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          total_count: 1,
          items: [
            {
              number: 100,
              title: '[trips-1267] Lowercase key in title',
              state: 'open',
              pull_request: {},
              repository_url: 'https://api.github.com/repos/TransActComm/Portage-backend',
              user: { login: 'test' },
              created_at: '2025-01-01T00:00:00Z',
              html_url: 'https://github.com/TransActComm/Portage-backend/pull/100',
            },
          ],
        },
      });

      http.get.mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] });

      const client = new GitHubClient();
      const result = await client.findPrsForIssueKeys(['TRIPS-1267']);
      expect(result.get('TRIPS-1267')).toHaveLength(1);
      expect(result.get('TRIPS-1267')![0].reviewStatus).toBe('APPROVED');
    });

    it('matches issue keys in PR body when title does not contain the key', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          total_count: 1,
          items: [
            {
              number: 200,
              title: 'Some unrelated feature work',
              body: 'Related to TRIPS-5678, see also...',
              state: 'open',
              pull_request: {},
              repository_url: 'https://api.github.com/repos/TransActComm/Portage-backend',
              user: { login: 'dev' },
              created_at: '2025-01-01T00:00:00Z',
              html_url: 'https://github.com/TransActComm/Portage-backend/pull/200',
            },
          ],
        },
      });

      http.get.mockResolvedValueOnce({ data: [{ state: 'REVIEW_REQUIRED' }] });

      const client = new GitHubClient();
      const result = await client.findPrsForIssueKeys(['TRIPS-5678']);
      expect(result.get('TRIPS-5678')).toHaveLength(1);
      expect(result.get('TRIPS-5678')![0].number).toBe(200);
      expect(result.get('TRIPS-5678')![0].reviewStatus).toBe('REVIEW_REQUIRED');
    });
  });

  describe('construct PR state mapping', () => {
    it('maps open state correctly', async () => {
      http.get
        .mockResolvedValueOnce({ data: { total_count: 1, items: [{ number: 1, title: 'PR', state: 'open', pull_request: {}, repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker', user: { login: 'a' }, created_at: '', html_url: '' }] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      http.get.mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-1');
      expect(results[0].state).toBe('open');
      expect(results[0].reviewStatus).toBe('APPROVED');
    });

    it('maps closed without merge to "closed"', async () => {
      http.get
        .mockResolvedValueOnce({ data: { total_count: 1, items: [{ number: 1, title: 'PR', state: 'closed', pull_request: {}, repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker', user: { login: 'a' }, created_at: '', html_url: '' }] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      http.get.mockResolvedValueOnce({ data: [{ state: 'CHANGES_REQUESTED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-1');
      expect(results[0].state).toBe('closed');
      expect(results[0].reviewStatus).toBe('CHANGES_REQUESTED');
    });

    it('maps closed with merge to "merged"', async () => {
      http.get
        .mockResolvedValueOnce({ data: { total_count: 1, items: [{ number: 1, title: 'PR', state: 'closed', pull_request: { merged_at: '2025-01-01T00:00:00Z' }, repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker', user: { login: 'a' }, created_at: '', html_url: '' }] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      http.get.mockResolvedValueOnce({ data: [{ state: 'APPROVED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-1');
      expect(results[0].state).toBe('merged');
      expect(results[0].reviewStatus).toBe('APPROVED');
    });

    it('handles missing user gracefully', async () => {
      http.get
        .mockResolvedValueOnce({ data: { total_count: 1, items: [{ number: 1, title: 'PR', state: 'open', pull_request: {}, repository_url: 'https://api.github.com/repos/TransActComm/TravelTracker', user: null, created_at: '', html_url: '' }] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } })
        .mockResolvedValueOnce({ data: { total_count: 0, items: [] } });

      http.get.mockResolvedValueOnce({ data: [{ state: 'COMMENTED' }] });

      const client = new GitHubClient();
      const results = await client.searchPrs('TRIPS-1');
      expect(results[0].author).toBe('unknown');
      expect(results[0].reviewStatus).toBe('COMMENTED');
    });
  });

  describe('PrSearchResult type shape — contract validation', () => {
    it('all fields present in a valid result', () => {
      const pr: PrSearchResult = {
        number: 42,
        title: 'Fix thing',
        state: 'open',
        repo: 'owner/name',
        author: 'dev',
        createdAt: '2025-01-01T00:00:00Z',
        htmlUrl: 'https://github.com/owner/name/pull/42',
        reviewStatus: 'APPROVED',
      };
      expect(pr.number).toBeTypeOf('number');
      expect(pr.title).toBeTypeOf('string');
      expect(['open', 'closed', 'merged']).toContain(pr.state);
      expect(pr.repo).toMatch(/^.+\/.+$/);
      expect(pr.author).toBeTypeOf('string');
      expect(pr.createdAt).toBeTypeOf('string');
      expect(pr.htmlUrl).toMatch(/^https:\/\/github\.com\//);
      expect(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'COMMENTED']).toContain(pr.reviewStatus);
    });
  });
});
