import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { addPathReferences, pathReferenceLiterals } from "./path-references.js";

const tsconfigSchema = z.object({ compilerOptions: z.record(z.string(), z.unknown()).optional() });
const sourcePattern = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const declarationPattern = /\.d\.[cm]?ts$/u;
type FileTree = ReadonlyMap<string, string>;
type Importers = ReadonlyMap<string, readonly string[]>;

function runtimeImport(node: ts.ImportDeclaration) {
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  return !clause?.isTypeOnly && (clause?.name || !bindings || !ts.isNamedImports(bindings)
    || bindings.elements.length === 0 || bindings.elements.some(element => !element.isTypeOnly));
}

function runtimeExport(node: ts.ExportDeclaration) {
  const clause = node.exportClause;
  return !node.isTypeOnly && (!clause || !ts.isNamedExports(clause)
    || clause.elements.length === 0 || clause.elements.some(element => !element.isTypeOnly));
}

function runtimeSpecifiers(path: string, content: string): string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest);
  const specifiers = new Set<string>();
  const add = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.add(node.text);
  };
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (runtimeImport(node)) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (runtimeExport(node)) add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly
      && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...specifiers];
}

export class ImportGraph {
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private readonly parsedBlobs = new Map<string, { imports: readonly string[]; references: readonly string[] }>();
  readonly git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd: this.root, input, maxBuffer: 128 * 1024 * 1024 });
  readonly commit = (ref: string) =>
    this.git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).toString().trim();

  tree(sha: string): FileTree {
    const files = new Map<string, string>();
    for (const entry of this.git(["ls-tree", "-r", "-z", sha]).toString().split("\0")) {
      const tab = entry.indexOf("\t");
      if (entry.startsWith("100") && tab >= 0) files.set(entry.slice(tab + 1), entry.slice(12, tab));
    }
    return files;
  }

  private readNewSpecifiers(files: FileTree): void {
    const pending = new Map<string, { path: string; blob: string }>();
    for (const [path, blob] of files) {
      if (!sourcePattern.test(path) || declarationPattern.test(path)) continue;
      const key = blob + posix.extname(path);
      if (!this.parsedBlobs.has(key)) pending.set(key, { path, blob });
    }
    if (pending.size === 0) return;
    const data = this.git(["cat-file", "--batch"], [...pending.values()].map(({ blob }) => blob + "\n").join(""));
    let start = 0;
    for (const [key, { path, blob }] of pending) {
      const newline = data.indexOf(10, start);
      const header = data.toString("utf8", start, newline).match(/^(\S+) blob (\d+)$/u);
      const end = newline + 1 + Number(header?.[2]);
      if (header?.[1] !== blob || data[end] !== 10) throw new Error(`Invalid Git blob response for ${path}`);
      const text = data.toString("utf8", newline + 1, end);
      this.parsedBlobs.set(key, { imports: runtimeSpecifiers(path, text), references: pathReferenceLiterals(text) });
      start = end + 1;
    }
  }

  private resolutionOptions(sha: string, files: FileTree): ts.CompilerOptions {
    const options: ts.CompilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true };
    if (files.has("tsconfig.json")) {
      const parsed = ts.parseConfigFileTextToJson("tsconfig.json", this.git(["show", `${sha}:tsconfig.json`]).toString());
      if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));
      const { compilerOptions } = tsconfigSchema.parse(parsed.config);
      const converted = ts.convertCompilerOptionsFromJson(compilerOptions ?? {}, "/");
      if (converted.errors.length > 0) {
        throw new Error(converted.errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
      }
      Object.assign(options, converted.options);
    }
    return options;
  }

  reverseImports(sha: string, files: FileTree): Importers {
    this.readNewSpecifiers(files);
    const options = this.resolutionOptions(sha, files);
    const host = {
      fileExists: (file: string) => files.has(file.slice(1)),
      getCurrentDirectory: () => "/",
      readFile: (file: string) => files.has(file.slice(1)) ? this.git(["show", `${sha}:${file.slice(1)}`]).toString() : undefined,
    };
    const cache = ts.createModuleResolutionCache("/", file => file, options);
    const result = new Map<string, string[]>();
    const references = new Map<string, readonly string[]>();
    for (const [file, blob] of files) {
      if (!sourcePattern.test(file) || declarationPattern.test(file)) continue;
      const parsed = this.parsedBlobs.get(blob + posix.extname(file));
      if (!parsed) throw new Error(`Missing parsed source: ${file}`);
      references.set(file, parsed.references);
      for (const specifier of parsed.imports) {
        const resolved = ts.resolveModuleName(specifier, "/" + file, options, host, cache).resolvedModule?.resolvedFileName.slice(1);
        const exact = specifier.startsWith(".") ? posix.join(posix.dirname(file), specifier) : "";
        const dependency = resolved && !declarationPattern.test(resolved) ? resolved : exact;
        if (!files.has(dependency)) continue;
        const current = result.get(dependency);
        if (current) current.push(file);
        else result.set(dependency, [file]);
      }
    }
    addPathReferences(result, files, file => references.get(file));
    return result;
  }
}
