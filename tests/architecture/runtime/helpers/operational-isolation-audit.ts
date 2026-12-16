import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import {
  hasExactExportedRunnerCompositionCall, hasExactNamedImport, hasModifier,
  hasTopLevelValueDeclaration, normalize, propertyName,
} from "./runtime-binding-syntax.js";

export const SUPPORTED_MODULE_FAMILIES = [
  "filesystem",
  "network-route",
  "process-execution",
  "module-loader",
  "browser-profile",
] as const;

export type RuntimeModuleFamily = typeof SUPPORTED_MODULE_FAMILIES[number];

export interface RuntimeSideContract {
  readonly sourceRoot: string;
  readonly entrypoint: string;
  readonly commands: Readonly<Record<string, string>>;
  readonly stateRoot: string;
  readonly archiveDatabaseFile?: string;
  readonly artifactRoot: string;
  readonly backendPort: number;
  readonly lockPort?: number;
  readonly frontendPort: number;
  readonly processLockRoot: string;
  readonly browserProfileRoot: string;
  readonly browserSessionNamespace: string;
  readonly runtimeConfig?: {
    readonly module: string;
    readonly factory: string;
    readonly factoryModule: string;
    readonly factoryExport: string;
    readonly exportName: string;
  };
  readonly compositionRoots?: readonly {
    readonly path: string;
    readonly factory: string;
    readonly factoryModule: string;
    readonly factoryExport: string;
    readonly bindingPath: string;
    readonly runnerExport: string;
  }[];
}

export interface OperationalIsolationContract {
  readonly schemaVersion: 4;
  readonly legacy: RuntimeSideContract;
  readonly rebuild: RuntimeSideContract;
}

export interface OperationalIsolationViolation {
  readonly bridgeClass: "runtime-binding";
  readonly file: string;
  readonly detail: string;
}

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, kind);
}

function addViolation(
  output: OperationalIsolationViolation[],
  repoRoot: string,
  file: string,
  detail: string,
): void {
  output.push({ bridgeClass: "runtime-binding", file: normalize(relative(repoRoot, file)), detail });
}

function literalValue(node: ts.Expression): string | number | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  return undefined;
}

type RuntimeConfig = NonNullable<RuntimeSideContract["runtimeConfig"]>;

function singleExportedConst(statement: ts.Statement) {
  if (!ts.isVariableStatement(statement)
    || (statement.declarationList.flags & ts.NodeFlags.Const) === 0
    || !hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    || statement.declarationList.declarations.length !== 1) return undefined;
  return statement.declarationList.declarations[0];
}

function configArgument(statement: ts.Statement, source: ts.SourceFile, config: RuntimeConfig) {
  const declaration = singleExportedConst(statement);
  if (!declaration || !ts.isIdentifier(declaration.name) || declaration.name.text !== config.exportName
    || !declaration.initializer || !ts.isCallExpression(declaration.initializer)
    || !ts.isIdentifier(declaration.initializer.expression)
    || declaration.initializer.expression.text !== config.factory
    || declaration.initializer.arguments.length !== 3
    || declaration.initializer.arguments[2]?.getText(source) !== "runtimeBranch"
    || declaration.initializer.arguments[1]?.getText(source) !== "runtimeProfile") return undefined;
  const argument = declaration.initializer.arguments[0];
  return argument && ts.isObjectLiteralExpression(argument) ? argument : undefined;
}

function matchesResources(source: ts.SourceFile, config: RuntimeConfig, side: RuntimeSideContract): boolean {
  let bound: Record<string, string | number> | undefined;
  let boundShapeExact = false;
  let boundPropertyCount = 0;
  for (const statement of source.statements) {
    const argument = configArgument(statement, source, config);
    if (!argument) continue;
    bound = {};
    boundPropertyCount = argument.properties.length;
    boundShapeExact = argument.properties.every((property) =>
      ts.isPropertyAssignment(property)
      && propertyName(property) !== undefined
      && literalValue(property.initializer) !== undefined);
    for (const property of argument.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = propertyName(property);
      const value = literalValue(property.initializer);
      if (name && value !== undefined) bound[name] = value;
    }
  }
  const expected = {
    stateRoot: side.stateRoot,
    ...(side.archiveDatabaseFile === undefined ? {} : { archiveDatabaseFile: side.archiveDatabaseFile }),
    artifactRoot: side.artifactRoot,
    backendPort: side.backendPort,
    ...(side.lockPort === undefined ? {} : { lockPort: side.lockPort }),
    frontendPort: side.frontendPort,
    processLockRoot: side.processLockRoot,
    browserProfileRoot: side.browserProfileRoot,
    browserSessionNamespace: side.browserSessionNamespace,
  };
  const boundKeys = Object.keys(bound ?? {}).sort();
  const expectedKeys = Object.keys(expected).sort();
  return boundShapeExact
    && boundPropertyCount === expectedKeys.length
    && JSON.stringify(boundKeys) === JSON.stringify(expectedKeys)
    && expectedKeys.every((key) => bound?.[key] === expected[key as keyof typeof expected]);
}

function checkCompositionRoots(
  repoRoot: string, side: RuntimeSideContract, config: RuntimeConfig, output: OperationalIsolationViolation[],
): void {
  const configFile = resolve(repoRoot, config.module);
  for (const composition of side.compositionRoots ?? []) {
    const file = resolve(repoRoot, composition.path);
    if (!existsSync(file)) {
      addViolation(output, repoRoot, file, "composition root is missing");
      continue;
    }
    const rootSource = parse(file);
    const compositionFactoryFile = resolve(repoRoot, composition.factoryModule);
    const importsBinding = hasExactNamedImport(
      rootSource,
      configFile,
      config.exportName,
      config.exportName,
    );
    const importsFactoryBinding = hasExactNamedImport(
      rootSource,
      compositionFactoryFile,
      composition.factoryExport,
      composition.factory,
    );
    const isUnshadowed = !hasTopLevelValueDeclaration(rootSource, config.exportName)
      && !hasTopLevelValueDeclaration(rootSource, composition.factory);
    const consumesBinding = hasExactExportedRunnerCompositionCall(
      rootSource,
      composition,
      config.exportName,
      resolve(repoRoot, "src/backend/storage/admission/admission.ts"),
    );
    if (!existsSync(compositionFactoryFile) || !importsBinding || !importsFactoryBinding
      || !isUnshadowed || !consumesBinding) {
      addViolation(output, repoRoot, file, `composition root must export ${composition.runnerExport} with one direct factory call using unshadowed exact imports at the declared binding path`);
    }
  }
}

function executableRuntimeBinding(
  repoRoot: string,
  side: RuntimeSideContract,
): OperationalIsolationViolation[] {
  const output: OperationalIsolationViolation[] = [];
  const config = side.runtimeConfig;
  if (!config) {
    addViolation(output, repoRoot, repoRoot, "active rebuild contract has no runtimeConfig binding");
    return output;
  }
  const configFile = resolve(repoRoot, config.module);
  if (!existsSync(configFile)) {
    addViolation(output, repoRoot, configFile, "runtime config module is missing");
    return output;
  }
  const configFactoryFile = resolve(repoRoot, config.factoryModule);
  if (!existsSync(configFactoryFile)) {
    addViolation(output, repoRoot, configFactoryFile, "runtime config factory module is missing");
  }
  const source = parse(configFile);
  const importsFactory = hasExactNamedImport(
    source,
    configFactoryFile,
    config.factoryExport,
    config.factory,
  );
  const importsBinding = hasExactNamedImport(source, resolve(repoRoot, "src/backend/app/config/launch-workspace.ts"), "runtimeBranch", "runtimeBranch")
    && !hasTopLevelValueDeclaration(source, "runtimeBranch");
  const profileAccessor = "readRuntimeProfile";
  const selectsProfile = hasExactNamedImport(source, resolve(repoRoot, "src/models/config/secrets.ts"), profileAccessor, profileAccessor)
    && !hasTopLevelValueDeclaration(source, profileAccessor)
    && source.statements.some(statement => ts.isVariableStatement(statement)
      && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      && statement.declarationList.declarations.some(declaration =>
        ts.isIdentifier(declaration.name) && declaration.name.text === "runtimeProfile"
        && declaration.initializer !== undefined && ts.isCallExpression(declaration.initializer)
        && ts.isIdentifier(declaration.initializer.expression) && declaration.initializer.expression.text === profileAccessor
        && declaration.initializer.arguments.length === 0));
  const factoryIsShadowed = hasTopLevelValueDeclaration(source, config.factory);
  if (!importsBinding || !selectsProfile || !importsFactory || factoryIsShadowed || !matchesResources(source, config, side)) {
    addViolation(output, repoRoot, configFile, `runtime config must import ${config.factory} and export one direct const call with the exact isolated values`);
  }

  checkCompositionRoots(repoRoot, side, config, output);
  return output;
}

function validateCommands(
  repoRoot: string,
  side: RuntimeSideContract,
  scripts: Readonly<Record<string, string>>,
): OperationalIsolationViolation[] {
  const output: OperationalIsolationViolation[] = [];
  for (const [name, expected] of Object.entries(side.commands)) {
    if (scripts[name] !== expected) {
      addViolation(output, repoRoot, resolve(repoRoot, "package.json"), `${name} must equal ${expected}`);
    }
  }
  return output;
}

export const DISTINCT_RESOURCE_KEYS = [

  "artifactRoot",
  "processLockRoot",

  "browserSessionNamespace",
] as const;

function validateDistinctResources(
  repoRoot: string,
  contract: OperationalIsolationContract,
): OperationalIsolationViolation[] {
  const output: OperationalIsolationViolation[] = [];
  const contractFile = resolve(repoRoot, "config/runtime-isolation.json");
  for (const key of DISTINCT_RESOURCE_KEYS) {
    if (contract.legacy[key] === contract.rebuild[key]) {
      addViolation(output, repoRoot, contractFile, `${key} must differ between the two runtimes`);
    }
  }
  if (contract.legacy.backendPort === contract.rebuild.backendPort) {
    addViolation(output, repoRoot, contractFile, "backendPort must differ between the two runtimes");
  }
  if (contract.legacy.frontendPort === contract.rebuild.frontendPort) {
    addViolation(output, repoRoot, contractFile, "frontendPort must differ between the two runtimes");
  }
  if (contract.rebuild.lockPort === undefined || [contract.rebuild.backendPort, contract.rebuild.frontendPort,
    contract.legacy.backendPort, contract.legacy.frontendPort].includes(contract.rebuild.lockPort)) {
    addViolation(output, repoRoot, contractFile, "lockPort must be a dedicated port distinct from both runtimes' HTTP ports");
  }

  return output;
}

export function auditOperationalIsolation(
  repoRoot: string,
  contract: OperationalIsolationContract,
  rebuildScripts: Readonly<Record<string, string>>,
  legacyScripts: Readonly<Record<string, string>>,
): OperationalIsolationViolation[] {
  return [
    ...validateDistinctResources(repoRoot, contract),
    ...validateCommands(repoRoot, contract.rebuild, rebuildScripts),
    ...validateCommands(repoRoot, contract.legacy, legacyScripts),
    ...executableRuntimeBinding(repoRoot, contract.rebuild),
  ];
}
