import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { HardcoverClient } from '../src/hardcover-client.js';
import { SyncManager } from '../src/sync-manager.js';
import { RetryManager } from '../src/utils/retry-manager.js';

const QUERY = 'query { me { id } }';
const ok = data => ({ status: 200, statusText: 'OK', headers: {}, data });
const tooMany = (headers = {}) => ({
  status: 429,
  statusText: 'Too Many Requests',
  headers,
  data: { error: 'Too Many Requests' },
});

function createClient(responses, concurrency = 1) {
  const client = new HardcoverClient('test-token', concurrency);
  const waits = [];
  const state = { requests: 0 };
  client.rateLimiter.waitIfNeeded = async () => {};
  client.retryManager = new RetryManager('Hardcover');
  client.retryManager.sleep = async ms => {
    waits.push(ms);
  };
  client.client.post = async () => {
    const response = responses[Math.min(state.requests, responses.length - 1)];
    state.requests++;
    return response;
  };
  return { client, waits, state };
}

describe('Hardcover rate limiting', () => {
  let client;

  afterEach(() => {
    client?.cleanup();
    client = null;
  });

  it('sends one request at a time even when configured for more', async () => {
    ({ client } = createClient([], 2));
    let active = 0;
    let peak = 0;
    client.client.post = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return ok({ data: { me: [] } });
    };

    await Promise.all([1, 2, 3].map(() => client._executeQuery(QUERY)));

    assert.equal(peak, 1);
  });

  it('waits for Retry-After, then succeeds without recording a failure', async () => {
    let waits, state;
    ({ client, waits, state } = createClient([
      tooMany({ 'retry-after': '3' }),
      ok({ data: { me: [{ id: 1 }] } }),
    ]));

    assert.deepEqual(await client._executeQuery(QUERY), { me: [{ id: 1 }] });
    assert.equal(state.requests, 2);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 3000 && waits[0] <= 3250, `waited ${waits[0]}ms`);
    assert.deepEqual(client.takeRequestFailures(), []);
  });

  it('uses the rate-limit reset time when Retry-After is missing', async () => {
    let waits;
    const reset = Math.floor(Date.now() / 1000) + 10;
    ({ client, waits } = createClient([
      tooMany({ 'x-ratelimit-reset': String(reset) }),
      ok({ data: { me: [] } }),
    ]));

    await client._executeQuery(QUERY);

    assert.equal(waits.length, 1);
    assert.ok(waits[0] > 8000 && waits[0] <= 10250, `waited ${waits[0]}ms`);
  });

  it('backs off exponentially without headers, then gives up and records it', async () => {
    let waits, state;
    ({ client, waits, state } = createClient([tooMany()]));

    await assert.rejects(client._executeQuery(QUERY), /status 429/);

    assert.equal(state.requests, 5);
    assert.equal(waits.length, 4);
    [2000, 4000, 8000, 16000].forEach((ceiling, index) => {
      assert.ok(
        waits[index] >= ceiling / 2 && waits[index] <= ceiling,
        `retry ${index + 1} waited ${waits[index]}ms, ceiling ${ceiling}ms`,
      );
    });
    const failures = client.takeRequestFailures();
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /429/);
    assert.deepEqual(client.takeRequestFailures(), []);
  });

  it('keeps backing off when a short Retry-After is not enough', async () => {
    let waits;
    ({ client, waits } = createClient([tooMany({ 'retry-after': '1' })]));

    await assert.rejects(client._executeQuery(QUERY), /status 429/);

    [1000, 2000, 4000, 8000].forEach((floor, index) => {
      assert.ok(
        waits[index] >= floor && waits[index] <= floor + 250,
        `retry ${index + 1} waited ${waits[index]}ms, expected ${floor}ms`,
      );
    });
  });

  it('fails at once when Hardcover asks for a wait beyond the cap', async () => {
    let waits, state;
    ({ client, waits, state } = createClient([
      tooMany({ 'retry-after': '78043' }),
    ]));

    await assert.rejects(client._executeQuery(QUERY), /status 429/);

    assert.equal(state.requests, 1);
    assert.deepEqual(waits, []);
    assert.equal(client.takeRequestFailures().length, 1);
  });
});

describe('Sync summary after failed Hardcover requests', () => {
  function createManager({ getUserBooks, books = [{ id: 'abs-1' }] }) {
    const { client } = createClient([tooMany({ 'retry-after': '78043' })]);
    if (getUserBooks) client.getUserBooks = getUserBooks;
    const manager = Object.create(SyncManager.prototype);
    Object.assign(manager, {
      userId: 'test-user',
      globalConfig: { parallel: false },
      hardcover: client,
      audiobookshelf: { getReadingProgress: async () => books },
      cache: {
        incrementSyncCount: async () => ({ total_syncs: 2 }),
        getLibraryStats: async () => null,
      },
      bookMatcher: { setUserLibrary: () => {} },
      _processExpiredSessions: async () => {},
      _prioritizeBooksForSync: async list => list,
      _syncBooksSequential: async () => {
        await client.getBookCurrentProgress(1);
      },
    });
    return manager;
  }

  it('counts a swallowed lookup failure as an error', async () => {
    const manager = createManager({ getUserBooks: async () => [{ id: 1 }] });
    try {
      const result = await manager.syncProgress();
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], /429/);
    } finally {
      manager.hardcover.cleanup();
    }
  });

  it('counts a failure once when it also stops the sync', async () => {
    const manager = createManager({});
    try {
      const result = await manager.syncProgress();
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], /429/);
    } finally {
      manager.hardcover.cleanup();
    }
  });

  it('counts failures from expired sessions when there are no books', async () => {
    const manager = createManager({ books: [] });
    manager._processExpiredSessions = async () => {
      await manager.hardcover.getBookCurrentProgress(1);
    };
    try {
      const result = await manager.syncProgress();
      assert.equal(result.errors.length, 1);
    } finally {
      manager.hardcover.cleanup();
    }
  });
});
