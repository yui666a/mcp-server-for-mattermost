import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, expect, test } from 'vitest';

const SRC = resolve(import.meta.dirname, '../../src');

// Not parsing in this worker: vm.SourceTextModule exists only under --experimental-vm-modules, and giving that flag to the vitest workers would change every test file.
const PARSE = `
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { SourceTextModule } from 'node:vm';
const files = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(files.map((file) => {
  try {
    return new SourceTextModule(stripTypeScriptTypes(readFileSync(file, 'utf8'))).moduleRequests.map((r) => r.specifier);
  } catch (e) {
    throw new Error(file + ': ' + e);
  }
})));
`;

// Not skipping `import { type A }` as `import type` is: verbatimModuleSyntax keeps it as `import {}`, which still loads the module.
// Not counting import(): unless awaited at top level, its target evaluates after the importer finishes, so it cannot read the importer's uninitialized bindings.
function importGraph(root: string): Map<string, string[]> {
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(root, f));
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', PARSE], { input: JSON.stringify(files), encoding: 'utf8', timeout: 10_000 });
  const fail = (why: unknown) => new Error(`reading the imports under ${root} failed: ${why}\n${child.stderr}`);
  if (child.error || child.status !== 0) throw fail(child.error ?? `exit ${child.status ?? child.signal}`);
  let specifiers: string[][];
  try {
    specifiers = JSON.parse(child.stdout);
  } catch (e) {
    throw fail(e);
  }
  if (specifiers.length !== files.length) throw fail(`${specifiers.length} results for ${files.length} files`);
  return new Map(files.map((f, i) => [f, specifiers[i].filter((s) => s.startsWith('.')).map((s) => resolve(dirname(f), s))]));
}

function cyclesOf(graph: Map<string, string[]>, root: string): string[] {
  const cycles: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (f: string, path: string[]) => {
    if (state.get(f) === 'done') return;
    if (state.get(f) === 'visiting') {
      cycles.push([...path.slice(path.indexOf(f)), f].map((p) => p.slice(root.length + 1)).join(' -> '));
      return;
    }
    state.set(f, 'visiting');
    for (const next of graph.get(f) ?? []) visit(next, [...path, f]);
    state.set(f, 'done');
  };
  for (const f of graph.keys()) visit(f, []);
  return cycles;
}

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'imports-'));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), source);
  }
  return dir;
}

test('src has no import cycle among the imports that load a module', () => {
  const graph = importGraph(SRC);
  expect(graph.size).toBeGreaterThan(0);
  expect([...graph.values()].flat().filter((to) => !graph.has(to))).toEqual([]);
  expect(cyclesOf(graph, SRC)).toEqual([]);
});

test('only static imports and re-exports that load a module become edges', () => {
  const forms: [name: string, source: string, loads: boolean][] = [
    ['default.ts', "import x from './t.ts';", true],
    ['namespace.ts', "import * as ns from './t.ts';", true],
    ['named.ts', "import { a } from './t.ts';", true],
    ['default-and-type.ts', "import x, { type A } from './t.ts';", true],
    ['inline-type.ts', "import { type A } from './t.ts';", true],
    ['side-effect.ts', "import './t.ts';", true],
    ['multiline.ts', "import {\n  a,\n} from './t.ts';", true],
    ['export-star.ts', "export * from './t.ts';", true],
    ['export-star-as.ts', "export * as ns from './t.ts';", true],
    ['export-named.ts', "export { a } from './t.ts';", true],
    ['export-inline-type.ts', "export { type A } from './t.ts';", true],
    ['type-default.ts', "import type x from './t.ts';", false],
    ['type-namespace.ts', "import type * as ns from './t.ts';", false],
    ['export-type.ts', "export type { A } from './t.ts';", false],
    ['export-type-star.ts', "export type * from './t.ts';", false],
    ['export-type-star-as.ts', "export type * as ns from './t.ts';", false],
    ['dynamic.ts', "const m = await import('./t.ts');", false],
    ['comment.ts', "// import './t.ts';", false],
    ['template.ts', "const s = `\nimport './t.ts';\n`;", false],
    ['package.ts', "import { readFileSync } from 'node:fs';", false],
    ['sub/up.ts', "import '../t.ts';", true],
  ];
  const dir = fixture({ 't.ts': 'export const a = 1; export type A = number; export default 1;', ...Object.fromEntries(forms.map(([name, source]) => [name, source])) });
  const target = join(dir, 't.ts');
  const expected = new Map([[target, [] as string[]], ...forms.map(([name, , loads]): [string, string[]] => [join(dir, name), loads ? [target] : []])]);
  expect(importGraph(dir)).toEqual(expected);
});

test('a cycle through imports that load a module is found, and one through import type is not', () => {
  const runtime = fixture({ 'a.ts': "import { b } from './b.ts'; export const a = 1;", 'b.ts': "import { a } from './a.ts'; export const b = 1;" });
  expect(cyclesOf(importGraph(runtime), runtime)).toEqual(['a.ts -> b.ts -> a.ts']);
  const typeOnly = fixture({ 'a.ts': "import { b } from './b.ts'; export type A = number;", 'b.ts': "import type { A } from './a.ts'; export const b = 1;" });
  expect(cyclesOf(importGraph(typeOnly), typeOnly)).toEqual([]);
});

test('a file that cannot be parsed fails the graph instead of dropping its edges', () => {
  const dir = fixture({ 'broken.ts': 'import {' });
  expect(() => importGraph(dir)).toThrow(join(dir, 'broken.ts'));
});
