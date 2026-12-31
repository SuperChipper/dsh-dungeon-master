// Run from the repository root. Physical lines include comments and blank lines.
// Tests are reported separately. Plugins are counted once, including the D&D engine.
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
const dndDir = join('src', 'plugins', 'dnd') + sep;
const engineDir = join('src', 'dnd') + sep;
const dndEntry = join(dndDir, 'index.ts');
const engineEntry = join(engineDir, 'engine.ts');
const root = join('src', 'index.ts');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const entryPoints = new Map([[pkg.name + '/image', join(imageDir, 'index.ts')],
  [pkg.name + '/dnd', dndEntry], [pkg.name + '/dnd/engine', engineEntry]]);
const engineSupport = new Set(['types.ts', 'shared/atomic-fs.ts', 'shared/sharp.ts'].map(p => join('src', p)));
const toolHost = join('src', 'gateway', 'tool-host.ts');
const serviceDirs = ['gateway', 'session'].map(name => join('src', name) + sep);
const violations = [];
let normalized = 0, nodes = 0;
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

function resolveSource(file, specifier) {
  if (entryPoints.has(specifier)) return entryPoints.get(specifier);
  if (!specifier?.startsWith('.')) return;
  const path = join(dirname(file), specifier).replace(/\.js$/, '.ts');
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
  const fromEngine = file.startsWith(engineDir);
  const fromDnd = file.startsWith(dndDir);
  normalized += printer.printFile(source).split('\n').filter(line => line.trim()).length;
  function check(node, specifier, typeOnly) {
    const target = resolveSource(file, specifier);
    const edge = () => violations.push(`${file}:${line(node.getStart())} -> ${target ?? specifier}`);
    if (fromEngine && !specifier?.startsWith('node:') && !target?.startsWith(engineDir) && !engineSupport.has(target)) edge();
    if (!target) return;
    const composition = file === root && ts.isImportDeclaration(node) && specifier === './plugins/image/index.ts';
    if ((!fromImage && target.startsWith(imageDir) && !composition)
      || (fromImage && serviceDirs.some(dir => target.startsWith(dir)) && !(typeOnly && target === toolHost))) edge();
    if (!fromDnd && !fromEngine) {
      if (target.startsWith(engineDir) && !(typeOnly && target === engineEntry)) edge();
      if (target.startsWith(dndDir)) {
        const lazy = ts.isCallExpression(node) && (file === root || file === join('src', 'commands', 'dnd.ts'));
        if (target !== dndEntry || !(typeOnly || lazy)) edge();
      }
    }
    // The cycle report still counts only static runtime edges.
    if (!typeOnly && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) dependencies.add(target);
  }
  function visit(node) {
    nodes++;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings ?? node.exportClause;
      const typeOnly = node.isTypeOnly || node.importClause?.isTypeOnly
        || (!node.importClause?.name && bindings?.elements?.length && bindings.elements.every(e => e.isTypeOnly));
      if (node.moduleSpecifier) check(node, node.moduleSpecifier.text, typeOnly);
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
console.log('Production with TS printer, no comments or blank lines', normalized, 'lines;', nodes, 'AST nodes');
report('QQ core source', [...sources].filter(file => ![imageDir, engineDir, dndDir].some(dir => file.startsWith(dir))));
report('Image plugin source', [...sources].filter(file => file.startsWith(imageDir)));
report('D&D engine source', [...sources].filter(file => file.startsWith(engineDir)));
report('D&D plugin source', [...sources].filter(file => file.startsWith(dndDir)));
console.table([...modules.values()].sort((a, b) => b.source - a.source));
console.log('Source files over 1000 lines');
console.table([...sources].map(file => ({ file, lines: sizes.get(file) })).filter(row => row.lines > 1000).sort((a, b) => b.lines - a.lines));
console.log('Functions over 200 lines', longFunctions.length, '(top 15 shown)');
console.table(longFunctions.sort((a, b) => b.size - a.size).slice(0, 15));
console.log('Static runtime dependency cycles', cycles.length);
for (const group of cycles) console.log(group.join(', '));
console.log('Plugin boundary violations', violations.length);
if (violations.length) {
  for (const violation of violations) console.error(violation);
  process.exitCode = 1;
}
