import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { ApiError, hashToken, openStore } from './store.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);
const uuidPattern = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const uuid = new RegExp(`^${uuidPattern}$`, 'i');
const adminPollRoute = new RegExp(`^/api/admin/polls/(${uuidPattern})(?:/(invites|close))?$`);
const voterPollRoute = new RegExp(`^/api/polls/(${uuidPattern})(/votes)?$`);
const maxBodyBytes = 16 * 1024;

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  const contentType = String(request.headers['content-type']).split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ApiError(415, 'JSON_REQUIRED', 'Send an application/json request body.');
  }

  if (Number(request.headers['content-length']) > maxBodyBytes) {
    request.resume();
    throw new ApiError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw new ApiError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    }
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Send a valid JSON object.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'INVALID_JSON', 'Send a valid JSON object.');
  }
  return body;
}

function validatePoll(body) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 120) {
    throw new ApiError(400, 'INVALID_POLL', 'Enter a poll title of 1 to 120 characters.');
  }

  const description = typeof body.description === 'string' ? body.description.trim() : body.description;
  if (description !== undefined && (typeof description !== 'string' || description.length > 1000)) {
    throw new ApiError(400, 'INVALID_POLL', 'Keep the description within 1,000 characters.');
  }

  if (!Array.isArray(body.options) || body.options.length < 2 || body.options.length > 10) {
    throw new ApiError(400, 'INVALID_POLL', 'Provide 2 to 10 ballot options.');
  }
  const options = body.options.map(option => typeof option === 'string' ? option.trim() : '');
  if (options.some(option => !option || option.length > 80)) {
    throw new ApiError(400, 'INVALID_POLL', 'Each ballot option needs 1 to 80 characters.');
  }
  if ([title, description ?? '', ...options].some(text => text.includes('\0'))) {
    throw new ApiError(400, 'INVALID_POLL', 'Use text without null characters in the poll.');
  }
  if (new Set(options.map(option => option.normalize('NFC').toLowerCase())).size !== options.length) {
    throw new ApiError(400, 'INVALID_POLL', 'Use a different label for each option.');
  }

  return { title, description: description ?? '', options };
}

function bearer(request) {
  return /^Bearer ([!-~]{1,256})$/i.exec(request.headers.authorization || '')?.[1];
}

function requireAdmin(request, adminHash) {
  const token = bearer(request);
  if (!token || !timingSafeEqual(hashToken(token), adminHash)) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Enter a valid organizer access key.');
  }
}

function inviteHash(request) {
  const token = bearer(request);
  if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) {
    throw new ApiError(401, 'INVALID_INVITE', 'A valid invite link is required for this poll.');
  }
  return hashToken(token);
}

export function createApp({ dbPath = 'data/quorum.sqlite', adminKey, database, resultCache } = {}) {
  if (typeof adminKey !== 'string' || adminKey.length < 24 || adminKey.length > 256 || /[^!-~]/.test(adminKey)) {
    throw new Error('Set ADMIN_KEY to 24–256 printable ASCII characters with no spaces.');
  }
  const adminHash = hashToken(adminKey);
  const store = database ?? openStore(dbPath);
  const separateResults = typeof store.readClosedResults === 'function';

  async function getVoterPoll(id, tokenHash) {
    const poll = await store.voterPoll(id, tokenHash, { includeResults: !separateResults });
    if (!separateResults || poll.status !== 'closed') return poll;

    // The primary has already checked access and confirmed this exact close timestamp.
    const cached = await resultCache?.get(id, poll.closedAt);
    if (cached) return { ...poll, results: cached };
    const results = await store.readClosedResults(id, poll.closedAt);
    await resultCache?.set(id, poll.closedAt, results);
    return { ...poll, results };
  }

  async function route(request, response) {
    const { method } = request;
    const path = new URL(request.url, 'http://localhost').pathname;
    if ((method === 'GET' || method === 'HEAD') && assets.has(path)) {
      const [name, mimeType] = assets.get(path);
      let asset;
      try {
        asset = await readFile(new URL(`../public/${name}`, import.meta.url));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new ApiError(404, 'NOT_FOUND', 'This page could not be found.');
      }
      response.writeHead(200, { 'Content-Type': mimeType, 'Content-Length': asset.length });
      response.end(method === 'HEAD' ? undefined : asset);
      return;
    }
    if (method === 'GET' && path === '/api/health') {
      try {
        await store.health?.();
      } catch {
        throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'The database is temporarily unavailable.');
      }
      return sendJson(response, 200, { status: 'ok' });
    }

    if (path === '/api/admin/polls') {
      requireAdmin(request, adminHash);
      if (method === 'GET') return sendJson(response, 200, { polls: await store.listPolls() });
      if (method === 'POST') {
        const poll = await store.createPoll(validatePoll(await readJson(request)));
        return sendJson(response, 201, { poll });
      }
    }

    const adminMatch = adminPollRoute.exec(path);
    if (adminMatch) {
      requireAdmin(request, adminHash);
      const [, id, action] = adminMatch;
      if (method === 'GET' && !action) return sendJson(response, 200, { poll: await store.adminPoll(id) });
      if (method === 'POST' && action === 'invites') {
        const { count } = await readJson(request);
        if (!Number.isInteger(count) || count < 1 || count > 100) {
          throw new ApiError(400, 'INVALID_COUNT', 'Generate between 1 and 100 invites at a time.');
        }
        return sendJson(response, 201, { invites: await store.issueInvites(id, count) });
      }
      if (method === 'POST' && action === 'close') {
        await readJson(request);
        return sendJson(response, 200, { poll: await store.closePoll(id) });
      }
    }

    const voterMatch = voterPollRoute.exec(path);
    if (voterMatch) {
      const [, id, action] = voterMatch;
      const tokenHash = inviteHash(request);
      if (method === 'GET' && !action) return sendJson(response, 200, { poll: await getVoterPoll(id, tokenHash) });
      if (method === 'POST' && action === '/votes') {
        const { optionId } = await readJson(request);
        if (typeof optionId !== 'string' || !uuid.test(optionId)) {
          throw new ApiError(400, 'INVALID_OPTION', 'Choose an option from this poll.');
        }
        await store.castVote(id, optionId.toLowerCase(), tokenHash);
        return sendJson(response, 201, { accepted: true });
      }
    }

    throw new ApiError(404, 'NOT_FOUND', 'This page could not be found.');
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', [
      "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'",
      "connect-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '));

    void route(request, response).catch(error => {
      if (response.destroyed) return;
      if (error instanceof ApiError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
      } else if (error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5) {
        sendJson(response, 503, { error: { code: 'DATABASE_BUSY', message: 'Please try again in a moment.' } });
      } else {
        console.error(error);
        sendJson(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } });
      }
    });
  });
  server.once('close', () => {
    resultCache?.close();
    Promise.resolve(store.close()).catch(error => console.error('Could not close the database:', error.message));
  });
  return server;
}
