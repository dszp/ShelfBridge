import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { HardcoverClient } from '../src/hardcover-client.js';
import { SyncManager } from '../src/sync-manager.js';

const print = { id: 1, pages: 400, reading_format: { format: 'Read' } };
const audio = (id, hours, asin = null) => ({
  id,
  asin,
  audio_seconds: hours * 3600,
  reading_format: { format: 'Listened' },
});
const absAudiobook = (hours = 10, asin = 'B000000001') => ({
  id: 'abs-1',
  progress_percentage: 40,
  mediaType: 'book',
  media: {
    duration: hours * 3600,
    audioFiles: [{}],
    metadata: { asin },
  },
});

function select(absBook, editions, { preferred = print, status = 2 } = {}) {
  const manager = Object.create(SyncManager.prototype);
  const userBook = { id: 9, status_id: status, book: { editions } };
  return manager._selectProgressCapableEdition(
    absBook,
    userBook,
    preferred,
    'Test Book',
  ).id;
}

describe('Audiobook edition preference', () => {
  it('replaces a matched print edition with the audiobook of the same ASIN', () => {
    const editions = [print, audio(2, 10), audio(3, 12, 'B000000001')];
    assert.equal(select(absAudiobook(), editions), 3);
  });

  it('uses the closest running time when no ASIN matches', () => {
    const editions = [print, audio(2, 10.4), audio(3, 10.1), audio(4, 15)];
    assert.equal(select(absAudiobook(), editions), 3);
  });

  it('keeps the match when no audiobook has a similar running time', () => {
    assert.equal(select(absAudiobook(), [print, audio(2, 6)]), 1);
  });

  it('keeps an audiobook that was already matched', () => {
    const matched = audio(2, 12);
    const editions = [print, matched, audio(3, 10, 'B000000001')];
    assert.equal(select(absAudiobook(), editions, { preferred: matched }), 2);
  });

  it('keeps the match for ebooks', () => {
    const ebook = {
      id: 'abs-2',
      mediaType: 'book',
      media: { ebookFile: {}, metadata: { asin: 'B000000001' } },
    };
    assert.equal(select(ebook, [print, audio(3, 10, 'B000000001')]), 1);
  });

  it('keeps the match for a book already finished on Hardcover', () => {
    const editions = [print, audio(3, 10, 'B000000001')];
    assert.equal(select(absAudiobook(), editions, { status: 3 }), 1);
  });
});

describe('Shelf edition after a sync', () => {
  async function sync({
    shelf = { id: 1, reading_format: { format: 'Read' } },
    status = 2,
    outcome = { status: 'synced' },
    dryRun = false,
    selected = audio(3, 10, 'B000000001'),
  } = {}) {
    const updateUserBookEdition = mock.fn(async () => true);
    const manager = Object.create(SyncManager.prototype);
    Object.assign(manager, {
      userId: 'test-user',
      dryRun,
      globalConfig: { prevent_progress_regression: false },
      cache: { getSyncTracking: async () => ({ total_syncs: 5 }) },
      hardcover: { updateUserBookEdition },
      _selectEditionWithCache: async () => selected,
      _handleProgressStatus: async () => outcome,
    });
    const userBook = {
      id: 9,
      status_id: status,
      edition: shelf,
      book: { editions: [print, selected] },
    };
    const result = await manager._syncExistingBook(
      absAudiobook(),
      { userBook, edition: selected },
      'asin',
      'B000000001',
      'Test Book',
      'Author',
    );
    return { result, calls: updateUserBookEdition.mock.calls, userBook };
  }

  it('moves a print shelf entry to the synced audiobook', async () => {
    const { result, calls, userBook } = await sync();
    assert.equal(result.status, 'synced');
    assert.deepEqual(
      calls.map(call => call.arguments),
      [[9, 3]],
    );
    assert.equal(userBook.edition.id, 3);
  });

  const unchanged = {
    'the shelf already has an audiobook': { shelf: audio(2, 12) },
    'the book was already finished': { status: 3 },
    'the progress update failed': { outcome: { status: 'error' } },
    'it is a dry run': { dryRun: true },
    'the synced edition is not an audiobook': { selected: print },
    'the shelf edition is unknown': { shelf: undefined, noShelf: true },
  };
  for (const [reason, options] of Object.entries(unchanged)) {
    it(`leaves the shelf alone when ${reason}`, async () => {
      const { calls } = await sync(options.noShelf ? { shelf: null } : options);
      assert.equal(calls.length, 0);
    });
  }
});

describe('HardcoverClient.updateUserBookEdition', () => {
  let client;
  afterEach(() => client?.cleanup());

  it('changes only the edition and confirms the stored value', async () => {
    client = new HardcoverClient('test-token');
    client._executeQuery = mock.fn(async () => ({
      update_user_book: { error: null, user_book: { id: 9, edition_id: 3 } },
    }));

    assert.equal(await client.updateUserBookEdition(9, 3), true);
    const [query, variables] = client._executeQuery.mock.calls[0].arguments;
    assert.match(query, /object: \{ edition_id: \$editionId \}/);
    assert.deepEqual(variables, { userBookId: 9, editionId: 3 });
  });

  it('records a rejected change as a failure', async () => {
    client = new HardcoverClient('test-token');
    client._executeQuery = async () => ({
      update_user_book: { error: 'Not allowed', user_book: null },
    });

    assert.equal(await client.updateUserBookEdition(9, 3), false);
    const failures = client.takeRequestFailures();
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /Not allowed/);
  });
});
