// Run from the repository root. Physical lines include comments and blank lines.
// Production boundary: only the package composition root may statically import
// ./plugins/image/index.ts. Image code may only use types from gateway/tool-host.ts
// across the gateway/ and session/ boundary. Tests are counted separately and exempt.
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
const imageDir = join('src', 'plugins', 'image') + sep;
const imageExport = JSON.parse(readFileSync('package.json', 'utf8')).name + '/image';
const toolHost = join('src', 'gateway', 'tool-host.ts');
const serviceDirs = ['gateway', 'session'].map(name => join('src', name) + sep);
const violations = [];

function resolveSource(file, specifier) {
  if (specifier !== imageExport && !specifier?.startsWith('.')) return;
  const path = specifier === imageExport
    ? join(imageDir, 'index.ts')
    : join(dirname(file), specifier).replace(/\.js$/, '.ts');
  return [path, path + '.ts', join(path, 'index.ts')].find(candidate => sources.has(candidate));
}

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
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
  const fromImage = file.startsWith(imageDir);
  function check(node, specifier, typeOnly) {
    const target = resolveSource(file, specifier);
    if (!target) return;
    const composition = file === join('src', 'index.ts') && ts.isImportDeclaration(node) && specifier === './plugins/image/index.ts';
    if ((!fromImage && target.startsWith(imageDir) && !composition)
      || (fromImage && serviceDirs.some(dir => target.startsWith(dir)) && !(typeOnly && target === toolHost))) {
      violations.push(`${file}:${line(node.getStart())} -> ${target}`);
    }
    // The cycle report still counts only static runtime edges.
    if (!typeOnly && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) dependencies.add(target);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings ?? node.exportClause;
      const typeOnly = node.isTypeOnly || node.importClause?.isTypeOnly
        || (!node.importClause?.name && bindings?.elements?.length && bindings.elements.every(e => e.isTypeOnly));
      check(node, node.moduleSpecifier?.text, typeOnly);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      check(node, node.arguments[0]?.text, false);
    } else if (ts.isImportTypeNode(node)) {
      check(node, node.argument.literal?.text, true);
    }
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

function report(label, group) {
  console.log(label, group.length, 'files,', group.reduce((sum, file) => sum + sizes.get(file), 0), 'lines');
}
report('Source', [...sources]);
report('Tests', [...tests]);
report('QQ core source', [...sources].filter(file => !file.startsWith(imageDir)));
report('Image plugin source', [...sources].filter(file => file.startsWith(imageDir)));
console.table([...modules.values()].sort((a, b) => b.source - a.source));
console.log('Source files over 1000 lines');
console.table([...sources].map(file => ({ file, lines: sizes.get(file) })).filter(row => row.lines > 1000).sort((a, b) => b.lines - a.lines));
console.log('Functions over 200 lines', longFunctions.length, '(top 15 shown)');
console.table(longFunctions.sort((a, b) => b.size - a.size).slice(0, 15));
console.log('Static runtime dependency cycles', cycles.length);
for (const group of cycles) console.log(group.join(', '));
console.log('Image plugin boundary violations', violations.length);
if (violations.length) {
  for (const violation of violations) console.error(violation);
  process.exitCode = 1;
}
