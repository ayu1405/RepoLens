import ts from 'typescript';
import type { DependencyGraph, GraphNode } from './types';

export type SourceFile = { path: string; content: string };
type ModuleReference = { specifier: string; mode: ts.ResolutionMode };

function readImports(source: ts.SourceFile): ModuleReference[] {
  const imports: ModuleReference[] = [];
  function add(node: ts.Node | undefined, mode: ts.ResolutionMode): void {
    if (node && ts.isStringLiteralLike(node)) imports.push({ specifier: node.text, mode });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, ts.ModuleKind.ESNext);
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression, ts.ModuleKind.CommonJS);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, ts.ModuleKind.ESNext);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        add(node.arguments[0], ts.ModuleKind.ESNext);
      } else if (ts.isIdentifier(callee) && callee.text === 'require' && node.arguments.length === 1) {
        add(node.arguments[0], ts.ModuleKind.CommonJS);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return imports;
}

/** Extracts literal module references without matching comments or ordinary strings. */
export function parseImportSpecifiers(content: string, path = 'source.tsx'): string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest);
  return [...new Set(readImports(source).map(({ specifier }) => specifier))];
}

function dirname(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function absolute(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment && segment !== '.') segments.push(segment);
  }
  return '/' + segments.join('/');
}

/** Lists relative extends candidates for the repository metadata downloader. */
export function extendedConfigPaths(file: SourceFile): string[] {
  const config = ts.parseConfigFileTextToJson(file.path, file.content).config;
  const references: unknown[] = Array.isArray(config?.extends) ? config.extends : [config?.extends];
  return references.flatMap((ref) => {
    if (typeof ref !== 'string' || !ref.startsWith('.')) return [];
    const base = absolute(`${dirname(file.path)}/${ref}`).slice(1);
    return [base, `${base}.json`, `${base}/tsconfig.json`];
  });
}

export function createModuleResolver(sourcePaths: string[], metadata: SourceFile[] = []) {
  const sources = new Set(sourcePaths.map(absolute));
  const texts = new Map(metadata.map(({ path, content }) => [absolute(path), content]));
  const directories = new Set(['/']);
  const packages = new Map<string, string | null>();

  for (const path of [...sources, ...texts.keys()]) {
    for (let dir = dirname(path); dir && !directories.has(dir); dir = dirname(dir)) directories.add(dir);
  }
  for (const [path, content] of texts) {
    if (!path.endsWith('/package.json')) continue;
    const name: unknown = ts.parseConfigFileTextToJson(path, content).config?.name;
    if (typeof name !== 'string' || !name) continue;
    packages.set(name, packages.has(name) ? null : dirname(path));
  }

  function workspacePath(path: string): string {
    const match = /\/node_modules\/((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(path);
    const directory = match && packages.get(match[1]);
    return directory != null && match ? directory + (match[2] ?? '') : path;
  }

  // A virtual node_modules lets the compiler apply package exports and conditions
  // to workspace packages without installing the repository's dependencies.
  const host: ts.ModuleResolutionHost & ts.ParseConfigHost = {
    fileExists: (path) => sources.has(workspacePath(path)) || texts.has(workspacePath(path)),
    readFile: (path) => texts.get(workspacePath(path)),
    directoryExists: (path) => directories.has(workspacePath(path)) ||
      /\/node_modules(?:\/@[^/]+)?$/.test(path),
    realpath: workspacePath,
    getCurrentDirectory: () => '/',
    useCaseSensitiveFileNames: true,
    readDirectory: () => [],
  };
  const defaults: ts.CompilerOptions = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
  };
  const configurations = new Map<string, ts.CompilerOptions>();
  const resolutionCaches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();

  function optionsFor(directory: string): ts.CompilerOptions {
    const cached = configurations.get(directory);
    if (cached) return cached;
    const configPath = ['tsconfig.json', 'jsconfig.json'].map((name) => `${directory}/${name}`).find((path) => texts.has(path));
    const options = configPath
      ? {
        ...defaults,
        ...ts.parseJsonConfigFileContent(
          ts.readConfigFile(configPath, host.readFile).config ?? {}, host, directory || '/', undefined, configPath,
        ).options,
      }
      : directory ? optionsFor(dirname(directory)) : defaults;
    configurations.set(directory, options);
    return options;
  }

  return (fromPath: string, specifier: string, mode: ts.ResolutionMode = ts.ModuleKind.ESNext): string | null => {
    const from = absolute(fromPath);
    const options = optionsFor(dirname(from));
    let cache = resolutionCaches.get(options);
    if (!cache) {
      cache = ts.createModuleResolutionCache('/', (path) => path, options);
      resolutionCaches.set(options, cache);
    }
    const result = ts.resolveModuleName(specifier, from, options, host, cache, undefined, mode);
    const resolved = result.resolvedModule?.resolvedFileName;
    if (!resolved) return null;
    const local = workspacePath(resolved);
    return sources.has(local) ? local.slice(1) : null;
  };
}

export function summarizeFile(content: string): Pick<GraphNode, 'summary' | 'exports'> {
  const exports = new Set<string>();
  for (const match of content.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:class|function|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    exports.add(match[1]);
  }
  for (const match of content.matchAll(/\bexport\s*{([^}]+)}/g)) {
    for (const part of match[1].split(',')) exports.add(part.trim().split(/\s+as\s+/i).pop() ?? '');
  }
  const names = [...exports].filter(Boolean).slice(0, 8);
  const declarations = [...content.matchAll(/\b(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)]
    .map((match) => match[1]).slice(0, 5);
  const comment = content.match(/^\s*(?:\/\/\s*([^\n]+)|\/\*\*?\s*([\s\S]*?)\*\/)/)?.slice(1).find(Boolean)
    ?.replace(/\s*\*\s*/g, ' ').trim().slice(0, 300);
  const parts = [
    comment,
    names.length ? `Exports: ${names.join(', ')}.` : '',
    declarations.length ? `Defines: ${declarations.join(', ')}.` : '',
  ].filter(Boolean);
  return { exports: names, summary: parts.join(' ').slice(0, 500) || 'Source module.' };
}

export function buildDependencyGraph(files: SourceFile[], metadata: SourceFile[] = []): DependencyGraph {
  const resolveImport = createModuleResolver(files.map((file) => file.path), metadata);
  const graph: DependencyGraph = Object.create(null);
  for (const { path, content } of files) {
    const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest);
    const imports = readImports(source)
      .map(({ specifier, mode }) => resolveImport(path, specifier, mode))
      .filter((resolved): resolved is string => resolved !== null);
    const { summary, exports } = summarizeFile(content);
    graph[path] = { path, imports: [...new Set(imports)], dependents: [], summary, exports };
  }
  for (const node of Object.values(graph)) {
    for (const imported of node.imports) graph[imported].dependents.push(node.path);
  }
  return graph;
}
