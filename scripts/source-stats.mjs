// Run from the repository root. Physical lines include comments and blank lines.
import { readFileSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import ts from 'typescript';

const files = ts.sys.readDirectory('src', ['.ts']).map(normalize).sort();
const tests = new Set(files.filter(file => /\.(test|spec)\.ts$/.test(file)));
const sources = new Set(files.filter(file => !tests.has(file)));
const sizes = new Map();
const modules = new Map();
const graph = new Map();
const longFunctions = [];

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const lines = text ? text.split(/\n(?!$)/).length : 0;
  sizes.set(file, lines);
  const parts = file.split(sep);
  const name = parts.length > 2 ? parts[1] : 'core';
  if (!modules.has(name)) modules.set(name, { name, source: 0, tests: 0 });
  modules.get(name)[tests.has(file) ? 'tests' : 'source'] += lines;
  if (tests.has(file)) continue;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const dependencies = new Set();
  graph.set(file, dependencies);
  // Only static local imports and re-exports with a runtime binding count.
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const specifier = node.moduleSpecifier?.text;
    if (!specifier?.startsWith('.') || node.isTypeOnly || node.importClause?.isTypeOnly) continue;
    const bindings = node.importClause?.namedBindings ?? node.exportClause;
    if (!node.importClause?.name && bindings?.elements?.length && bindings.elements.every(e => e.isTypeOnly)) continue;
    const target = join(dirname(file), specifier);
    if (sources.has(target)) dependencies.add(target);
  }
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body) {
      const start = line(node.getStart());
      const size = line(node.end) - start + 1;
      if (size > 200) longFunctions.push({ file, start, size, name: node.name?.getText() ?? node.parent.name?.getText() ?? '(anonymous)' });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

// Files reachable in both directions belong to the same strongly connected component.
function reachable(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const target of graph.get(file)) reachable(target, seen);
  return seen;
}
const paths = new Map([...sources].map(file => [file, reachable(file)]));
const remaining = new Set(sources);
const cycles = [];
for (const file of remaining) {
  const group = [...paths.get(file)].filter(target => paths.get(target).has(file));
  for (const member of group) remaining.delete(member);
  if (group.length > 1 || graph.get(file).has(file)) cycles.push(group);
}

for (const [label, group] of [['Source', sources], ['Tests', tests]]) {
  console.log(label, group.size, 'files,', [...group].reduce((sum, file) => sum + sizes.get(file), 0), 'lines');
}
console.table([...modules.values()].sort((a, b) => b.source - a.source));
console.log('Source files over 1000 lines');
console.table([...sources].map(file => ({ file, lines: sizes.get(file) })).filter(row => row.lines > 1000).sort((a, b) => b.lines - a.lines));
console.log('Functions over 200 lines', longFunctions.length, '(top 15 shown)');
console.table(longFunctions.sort((a, b) => b.size - a.size).slice(0, 15));
console.log('Static runtime dependency cycles', cycles.length);
for (const group of cycles) console.log(group.join(', '));
