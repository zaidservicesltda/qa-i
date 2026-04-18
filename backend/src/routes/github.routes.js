/**
 * @module routes/github
 * @description GitHub API proxy — authenticates with PAT and fetches real PR data.
 *
 * WHY a proxy instead of calling GitHub directly from frontend:
 * - The PAT token stays server-side (never exposed to browser)
 * - We can add rate limiting and caching
 * - CORS isn't an issue (same-origin request to our backend)
 *
 * ENDPOINTS:
 * POST /api/github/connect    — Validate token + list repos
 * GET  /api/github/repos      — List user repos
 * GET  /api/github/prs        — List open PRs for a repo
 * GET  /api/github/diff/:pr   — Get diff for a specific PR
 *
 * SECURITY:
 * - Token stored in encrypted session cookie (same as credential flow)
 * - Token validated against GitHub API before storing
 * - Only read endpoints used (no write operations)
 * - Rate limited: 30/min
 */

import { encryptCredentials, decryptCredentials, COOKIE_OPTIONS } from '../lib/crypto.js';
import { logSecurityEvent } from '../lib/logger.js';
import crypto from 'node:crypto';

const GITHUB_API = 'https://api.github.com';

// Helper: call GitHub API with token
async function githubFetch(path, token, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const resp = await fetch(`${GITHUB_API}${path}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'Q-AI/1.0',
        ...options.headers,
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`GitHub API ${resp.status}: ${body.slice(0, 200)}`);
    }

    return resp.json();
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

// Helper: get diff as text
async function githubFetchDiff(owner, repo, prNumber, token) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const resp = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/pulls/${prNumber}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.v3.diff',
        'User-Agent': 'Q-AI/1.0',
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!resp.ok) throw new Error(`GitHub diff ${resp.status}`);
    return resp.text();
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}

export async function githubRoutes(fastify) {

  // ═══ CONNECT — Validate token, get user info, store encrypted ═══
  fastify.post('/connect', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['token'],
        additionalProperties: false,
        properties: {
          token: { type: 'string', minLength: 10, maxLength: 255 },
        },
      },
    },
  }, async (request, reply) => {
    const { token } = request.body;

    // Validate token by calling GitHub /user
    try {
      const user = await githubFetch('/user', token);

      // Generate session
      let sessionId = request.cookies['qai_session'];
      if (!sessionId) {
        sessionId = crypto.randomUUID();
        reply.setCookie('qai_session', sessionId, {
          httpOnly: true, secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict', maxAge: 7200, path: '/',
        });
      }

      // Encrypt and store token in cookie
      const encrypted = encryptCredentials(
        { github_token: token },
        sessionId,
        process.env.SESSION_SECRET
      );

      reply.setCookie('qai_github', encrypted, {
        ...COOKIE_OPTIONS,
        path: '/api/github',
        maxAge: 7200, // 2 hours for GitHub
      });

      logSecurityEvent('GITHUB_CONNECTED', {
        sessionId,
        user: user.login,
        ip: request.ip,
      });

      return {
        connected: true,
        user: {
          login: user.login,
          name: user.name,
          avatar: user.avatar_url,
        },
      };
    } catch (err) {
      request.log.warn({ msg: 'GitHub connect failed', err: err.message });
      return reply.code(401).send({
        error: 'Token inválido ou sem permissões. Verifique e tente novamente.',
      });
    }
  });

  // ═══ LIST REPOS ═══
  fastify.get('/repos', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const token = getToken(request);
    if (!token) return reply.code(401).send({ error: 'Não autenticado. Conecte ao GitHub primeiro.' });

    try {
      const repos = await githubFetch('/user/repos?sort=updated&per_page=30&type=all', token);
      return {
        repos: repos.map(r => ({
          id: r.id,
          name: r.name,
          full_name: r.full_name,
          private: r.private,
          description: r.description,
          language: r.language,
          updated_at: r.updated_at,
          open_issues_count: r.open_issues_count,
          default_branch: r.default_branch,
        })),
      };
    } catch (err) {
      request.log.error({ msg: 'List repos failed', err: err.message });
      return reply.code(500).send({ error: 'Falha ao listar repositórios.' });
    }
  });

  // ═══ LIST PRs ═══
  fastify.get('/prs', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      querystring: {
        type: 'object',
        required: ['owner', 'repo'],
        properties: {
          owner: { type: 'string', maxLength: 100 },
          repo: { type: 'string', maxLength: 100 },
        },
      },
    },
  }, async (request, reply) => {
    const token = getToken(request);
    if (!token) return reply.code(401).send({ error: 'Não autenticado.' });

    const { owner, repo } = request.query;

    try {
      const prs = await githubFetch(`/repos/${owner}/${repo}/pulls?state=open&per_page=20&sort=updated`, token);
      return {
        prs: prs.map(pr => ({
          id: pr.id,
          number: pr.number,
          title: pr.title,
          author: pr.user?.login,
          branch: pr.head?.ref,
          baseBranch: pr.base?.ref,
          state: pr.state,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          additions: pr.additions,
          deletions: pr.deletions,
          changed_files: pr.changed_files,
          labels: pr.labels?.map(l => l.name) || [],
        })),
      };
    } catch (err) {
      request.log.error({ msg: 'List PRs failed', err: err.message });
      return reply.code(500).send({ error: 'Falha ao listar PRs.' });
    }
  });

  // ═══ GET PR DIFF ═══
  fastify.get('/diff', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      querystring: {
        type: 'object',
        required: ['owner', 'repo', 'pr'],
        properties: {
          owner: { type: 'string', maxLength: 100 },
          repo: { type: 'string', maxLength: 100 },
          pr: { type: 'integer', minimum: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const token = getToken(request);
    if (!token) return reply.code(401).send({ error: 'Não autenticado.' });

    const { owner, repo, pr } = request.query;

    try {
      // Get PR details + diff
      const [prData, diff] = await Promise.all([
        githubFetch(`/repos/${owner}/${repo}/pulls/${pr}`, token),
        githubFetchDiff(owner, repo, pr, token),
      ]);

      return {
        pr: {
          number: prData.number,
          title: prData.title,
          author: prData.user?.login,
          branch: prData.head?.ref,
          additions: prData.additions,
          deletions: prData.deletions,
          changed_files: prData.changed_files,
          files: prData.changed_files,
        },
        // Truncate diff to 50k chars for safety
        diff: diff.slice(0, 50000),
      };
    } catch (err) {
      request.log.error({ msg: 'Get diff failed', err: err.message });
      return reply.code(500).send({ error: 'Falha ao buscar diff.' });
    }
  });

  // ═══ DISCONNECT ═══
  fastify.post('/disconnect', async (request, reply) => {
    reply.clearCookie('qai_github', { path: '/api/github' });
    const sessionId = request.cookies['qai_session'];
    if (sessionId) logSecurityEvent('GITHUB_DISCONNECTED', { sessionId });
    return { disconnected: true };
  });

  // Helper: extract token from encrypted cookie
  function getToken(request) {
    const sessionId = request.cookies['qai_session'];
    const encrypted = request.cookies['qai_github'];
    if (!sessionId || !encrypted) return null;

    try {
      const data = decryptCredentials(encrypted, sessionId, process.env.SESSION_SECRET);
      return data.github_token;
    } catch {
      return null;
    }
  }
}
