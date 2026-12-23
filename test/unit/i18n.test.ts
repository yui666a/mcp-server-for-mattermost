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
    'common.askAdmin', 'common.retry', 'common.retrySoon',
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
