import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { HardcoverClient } from '../src/hardcover-client.js';

const FINISHED = '2026-07-05';
const STARTED = '2026-07-04';

describe('Reading sessions when a book is completed', () => {
  let client;
  afterEach(() => client?.cleanup());

  // Models Hardcover: leaving Want to Read (1) adds a session of its own.
  function createBackend({ statusId = 1, reads = [], fail } = {}) {
    client = new HardcoverClient('test-token');
    const state = { statusId, reads: structuredClone(reads), statuses: [] };
    let nextId = 100;
    let lookups = 0;

    client._executeQuery = async (query, variables) => {
      if (query.includes('query getBookProgress')) {
        lookups++;
        if (fail === `lookup ${lookups}`) throw new Error('Lookup failed');
        return structuredClone({
          user_book_reads: state.reads.slice(-1),
          user_books: [{ id: 9, status_id: state.statusId }],
        });
      }
      if (query.includes('mutation updateBookStatus')) {
        if (fail === 'status') {
          return { update_user_book: { error: 'Rejected', user_book: null } };
        }
        if (state.statusId === 1) {
          const read = { id: nextId++, started_at: null, finished_at: null };
          if (variables.statusId === 3) read.finished_at = '2026-12-17';
          state.reads.push(read);
        }
        state.statusId = variables.statusId;
        state.statuses.push(variables.statusId);
        return {
          update_user_book: { user_book: { id: 9, status_id: state.statusId } },
        };
      }
      if (query.includes('mutation InsertUserBookRead')) {
        const read = {
          id: nextId++,
          started_at: variables.startedAt,
          finished_at: null,
          progress_seconds: variables.seconds,
          edition_id: variables.editionId,
        };
        state.reads.push(read);
        return { insert_user_book_read: { user_book_read: { ...read } } };
      }
      if (query.includes('mutation markBookCompleted')) {
        const read = state.reads.find(item => item.id === variables.id);
        Object.assign(read, {
          progress_seconds: variables.seconds,
          edition_id: variables.editionId,
          finished_at: variables.finishedAt,
          started_at: variables.startedAt,
        });
        return { update_user_book_read: { user_book_read: { ...read } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    };
    return state;
  }

  const complete = () =>
    client.markBookCompleted(9, 3, 3600, true, FINISHED, STARTED);

  it('leaves one session with the real dates for a Want to Read book', async () => {
    const state = createBackend();

    assert.ok(await complete());

    assert.equal(state.reads.length, 1);
    assert.equal(state.reads[0].started_at, STARTED);
    assert.equal(state.reads[0].finished_at, FINISHED);
    assert.equal(state.reads[0].progress_seconds, 3600);
    assert.deepEqual(state.statuses, [2, 3]);
  });

  it('keeps an earlier session when a Want to Read book is completed', async () => {
    const earlier = {
      id: 1,
      started_at: '2020-01-01',
      finished_at: '2020-02-01',
    };
    const state = createBackend({ reads: [earlier] });

    assert.ok(await complete());

    assert.equal(state.reads.length, 2);
    assert.deepEqual(state.reads[0], earlier);
    assert.equal(state.reads[1].finished_at, FINISHED);
  });

  it('finishes the current session of a book already being read', async () => {
    const state = createBackend({
      statusId: 2,
      reads: [{ id: 1, started_at: STARTED, finished_at: null }],
    });

    assert.ok(await complete());

    assert.equal(state.reads.length, 1);
    assert.equal(state.reads[0].id, 1);
    assert.equal(state.reads[0].finished_at, FINISHED);
    assert.deepEqual(state.statuses, [3]);
  });

  for (const fail of ['lookup 1', 'lookup 2', 'status']) {
    it(`adds no session of its own when ${fail} fails`, async () => {
      const state = createBackend({ fail });

      assert.equal(await complete(), false);

      assert.ok(state.reads.every(read => read.progress_seconds === undefined));
      assert.notEqual(state.statusId, 3);
    });
  }
});
