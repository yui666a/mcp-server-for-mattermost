import { afterEach, describe, expect, test } from 'vitest';
import { en } from '../../src/i18n/en.ts';
import { ja } from '../../src/i18n/ja.ts';
import { msg, setLocale } from '../../src/i18n/index.ts';

afterEach(() => setLocale('en'));

test('msg returns the English table by default and the Japanese one after setLocale(ja)', () => {
  expect(msg()).toBe(en);
  setLocale('ja');
  expect(msg()).toBe(ja);
});

// Every text a value can give: a function is called with 'x' for each argument, and again with each one false, for the forms a flag switches. ARGS holds the calls of those that take other values.
const ARGS: Record<string, unknown[][]> = {
  'format.list': [[['x']]],
  'resolve.sameNameExists': [[['x']], [['x', 'y']]],
  'read.threadsFailedNote': [['x', 'x'], ['x', '']],
  'read.memberRow': [['x', ['y']]],
  'markRead.stopped': [['x', []], ['x', ['y']]],
};
function texts(table: object, prefix = ''): [key: string, text: string][] {
  return Object.entries(table).flatMap(([k, v]): [string, string][] => {
    const key = `${prefix}${k}`;
    if (typeof v === 'string') return [[key, v]];
    if (typeof v !== 'function') return texts(v, `${key}.`);
    const xs = Array<unknown>(v.length).fill('x');
    const calls = ARGS[key] ?? [xs, ...xs.map((_, i) => xs.with(i, false))];
    return calls.map((args) => [key, v(...args)]);
  });
}
const keysOf = (table: object, has: (text: string) => boolean) => [...new Set(texts(table).filter(([, t]) => has(t)).map(([k]) => k))].sort();

describe('sentences joined with no separator', () => {
  const JOINED = [
    'channels.askAdminUpdate',
    'common.askAdmin', 'common.retry', 'common.retrySoon',
    'members.joinFirst', 'members.joinPublicOnly',
    'markRead.clearRetry', 'markRead.mentionNotCleared',
    'read.commaFullWidth', 'read.readAgainLatest', 'read.readAgainSince',
    'resolve.sameNameExists',
    'schedule.filesHint', 'schedule.unchangeable',
    'threads.followNotShown', 'threads.unfollowChannel', 'threads.unfollowDirect',
  ];
  const AFTER_A_WORD = ['markRead.displayName', 'read.presenceDndEnd', 'read.presenceManual', 'status.noEnd', 'threads.withDirect'];

  test('in English, only the ones that follow another sentence or word start with a space, in every form', () => {
    expect(keysOf(en, (t) => t.startsWith(' '))).toEqual([...JOINED, ...AFTER_A_WORD].sort());
    expect(keysOf(en, (t) => !t.startsWith(' ')).filter((k) => [...JOINED, ...AFTER_A_WORD].includes(k))).toEqual([]);
  });

  test('in English, none ends with a space, except a label its value follows', () => {
    expect(keysOf(en, (t) => t.endsWith(' '))).toEqual(['format.reactionsHead']);
  });

  test('in Japanese, none of them starts with a space', () => {
    expect(keysOf(ja, (t) => t.startsWith(' ')).filter((k) => JOINED.includes(k))).toEqual([]);
  });
});

test.each([
  ['a wait', (n: number) => en.common.rateLimited(n),
    'Too many calls. Retry after 1 second.', 'Too many calls. Retry after 2 seconds.'],
  ['an attached file', (n: number) => en.format.fileLine('f', 'text/plain', n, '', 'a.txt'),
    'file_id: f, type: text/plain, 1 byte, name: a.txt', 'file_id: f, type: text/plain, 2 bytes, name: a.txt'],
  ['an uploaded file', (n: number) => en.upload.fileLine('f', 'a.txt', n), 'file_id: f (a.txt, 1 byte)', 'file_id: f (a.txt, 2 bytes)'],
  ['a size', (n: number) => en.send.bytes(n), '1 byte', '2 bytes'],
  ['a file cut at its beginning', (n: number) => en.read.fileFirstChars(n, n, true),
    'Only the first 1 character was returned (the whole file is at least 1 byte).', 'Only the first 2 characters were returned (the whole file is at least 2 bytes).'],
  ['the reactions left out', (n: number) => en.format.reactionsRest(3, n), ', 3 more emoji (1 reaction)', ', 3 more emoji (2 reactions)'],
  ['the channels left out', (n: number) => en.read.myChannelsRest(n),
    '(1 more channel was updated and did not fit on this page. Start again from the first page without a cursor.)', '(2 more channels were updated and did not fit on this page. Start again from the first page without a cursor.)'],
  ['the unread channels and threads left out', (n: number) => en.read.unreadRest(n),
    '(1 more channel or thread was updated and did not fit on this page. Start again from the first page without a cursor.)', '(2 more channels and threads were updated and did not fit on this page. Start again from the first page without a cursor.)'],
  ['the followed threads left out', (n: number) => en.threads.rest(n),
    '(1 more thread had replies after the previous page and did not fit on this page. Start again from the first page without a cursor.)', '(2 more threads had replies after the previous page and did not fit on this page. Start again from the first page without a cursor.)'],
  ['the files removed from a post', (n: number) => en.scheduler.dropped(n, n, 'f'),
    'Of the 1 attached file, Mattermost removed 1 (f), so it is not on the post.', 'Of the 2 attached files, Mattermost removed 2 (f), so they are not on the post.'],
  ['the files removed from a post without saying which', (n: number) => en.scheduler.droppedHidden(n, n),
    'Of the 1 attached file, Mattermost removed 1, so it is not on the post (you lack permission to download the files, so which ones were removed is unknown).',
    'Of the 2 attached files, Mattermost removed 2, so they are not on the post (you lack permission to download the files, so which ones were removed is unknown).'],
  ['the files removed from a post just sent', (n: number) => en.send.postedDropped(2, n, false),
    'Posted. However, Mattermost removed 1 of the 2 attached file(s), so it is not on the post.', 'Posted. However, Mattermost removed 2 of the 2 attached file(s), so they are not on the post.'],
  ['the followed threads that cannot be listed', (n: number) => en.threads.notListed('team-a', n, 3),
    '(For team-a, 1 of total: 3 cannot be listed. It is a follow of a thread whose root post was removed by the data retention policy (unfollow_thread cannot remove it either), or a follow added while fetching.)',
    '(For team-a, 2 of total: 3 cannot be listed. They are follows of threads whose root post was removed by the data retention policy (unfollow_thread cannot remove them either), or follows added while fetching.)'],
])('in English, the text for %s agrees in number with 1 and with more', (_, say, one, two) => {
  expect(say(1)).toBe(one);
  expect(say(2)).toBe(two);
});

test('the description of update_scheduled_message says what copying from the output loses', () => {
  expect(en.descriptions.updateScheduled).toContain('What the read tools return leaves out characters that are not displayed and kanji variant selectors');
  expect(ja.descriptions.updateScheduled).toContain('読み取りの出力は、絵文字や綴りに要るもののほかは、表示されない文字と漢字の異体字の指定を含まないので、書き写すとそれらは消えます。');
});
