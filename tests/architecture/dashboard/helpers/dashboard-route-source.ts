import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../support/helpers/guard-files.js";

const API = resolve(REPO_ROOT, "src/backend/transports/http/routes/api.ts");
const PROFILE_API = resolve(REPO_ROOT, "src/backend/app/composition/dashboard/profile-session-routes.ts");
const HTTP_SERVER = resolve(dirname(API), "../http-server.ts");
const INGRESS = resolve(dirname(API), "operator-mutation-ingress.ts");
const STATIC_BUNDLE = resolve(dirname(API), "../static-bundle.ts");
const METHODS = new Set(["get", "head", "options", "post", "put", "patch", "delete", "use"]);
const CALLBACKS = new Set(["onError", "notFound"]);

export interface DashboardRouteRegistration {
  readonly method: string;
  readonly path: string;
  readonly firstGuard: string | undefined;
}

function unwrap(node: ts.Node): ts.Node {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isSatisfiesExpression(node)) return unwrap(node.expression);
  return node;
}

function parseModule(file: string, source: string) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  const checker = ts.createProgram([file], options, {
    ...host, getSourceFile: candidate => resolve(candidate) === file ? parsed : undefined,
  }).getTypeChecker();

  function binding(expression: ts.Node): ts.Declaration | undefined {
    const node = unwrap(expression);
    if (!ts.isIdentifier(node)) return undefined;
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    const declaration = symbol?.declarations?.[0];
    if (declaration !== undefined && ts.isVariableDeclaration(declaration)
      && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
      && declaration.initializer !== undefined) {
      return binding(declaration.initializer) ?? declaration;
    }
    return declaration;
  }

  function imported(node: ts.Node) {
    const declaration = binding(node);
    if (declaration === undefined || !ts.isImportSpecifier(declaration)) return undefined;
    const module = declaration.parent.parent.parent.moduleSpecifier;
    if (!ts.isStringLiteral(module)) return undefined;
    return { module: module.text, name: (declaration.propertyName ?? declaration.name).text };
  }

  return { parsed, binding, imported };
}

type RouteModule = ReturnType<typeof parseModule>;
type RouteScan = (file: string, name: string, appParameter?: number) => void;
type RouteContext = {
  file: string;
  name: string;
  module: RouteModule;
  body: ts.Block;
  app: ts.Declaration;
  scan: RouteScan;
  violations: string[];
  register: (route: DashboardRouteRegistration, handler: ts.Expression | undefined) => void;
};

function relativeFile(file: string, specifier: string): string {
  return resolve(dirname(file), specifier.replace(/\.js$/u, ".ts"));
}

function unclassified({ file, module, violations }: RouteContext, node: ts.Node, shape = "registration"): void {
  const { line } = module.parsed.getLineAndCharacterOfPosition(node.getStart());
  violations.push(`${file}:${String(line + 1)} has an unclassified Hono ${shape}: ${node.getText().split("\n", 1)[0]}`);
}

function isStatic({ module, file }: RouteContext, method: string, path: ts.Expression | undefined, handler: ts.Expression | undefined) {
  const factory = handler !== undefined && ts.isCallExpression(handler) ? module.imported(handler.expression) : undefined;
  return method === "use" && path !== undefined && ts.isStringLiteral(path) && path.text === "*"
    && factory?.name === "staticBundleHandler" && relativeFile(file, factory.module) === STATIC_BUNDLE;
}

function registerCall(context: RouteContext, method: string, call: ts.CallExpression): void {
  const { body, file, module, register } = context;
  const ordered = ts.isExpressionStatement(call.parent) && call.parent.parent === body;
  const path = call.arguments[0];
  const handler = call.arguments[1];
  const imported = handler === undefined ? undefined : module.imported(handler);
  const firstGuard = imported !== undefined && relativeFile(file, imported.module) === INGRESS ? imported.name : undefined;
  if (!ordered && isStatic(context, method, path, handler)) return;
  if (!ordered || path === undefined || !ts.isStringLiteral(path)) return unclassified(context, call);
  const registration = { method, path: path.text,
    firstGuard: method === "use" || call.arguments.length > 2 ? firstGuard : undefined };
  register(registration, call.arguments.at(-1));
}

function inspectMember(context: RouteContext, node: ts.PropertyAccessExpression | ts.ElementAccessExpression): void {
  const method = ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined;
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.expression !== node || method === undefined) {
    unclassified(context, node);
  } else if (METHODS.has(method)) {
    registerCall(context, method, call);
  } else if (!CALLBACKS.has(method)) {
    unclassified(context, call);
  }
}

function inspectRegistrar(context: RouteContext, node: ts.CallExpression, classified: Set<ts.Node>): void {
  const { app, body, module, scan, file } = context;
  const appArgs = node.arguments.flatMap((argument, index) => module.binding(argument) === app ? [{ argument, index }] : []);
  const [first] = appArgs;
  if (first !== undefined) {
    for (const { argument } of appArgs) classified.add(unwrap(argument));
    const imported = module.imported(node.expression);
    const ordered = ts.isExpressionStatement(node.parent) && node.parent.parent === body;
    if (appArgs.length !== 1 || !ordered || imported === undefined || !imported.module.startsWith(".")) unclassified(context, node);
    else scan(relativeFile(file, imported.module), imported.name, first.index);
  }
}

function inspectBinding(context: RouteContext, node: ts.Node, classified: Set<ts.Node>): void {
  const { file, name, module, body, app } = context;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && (node.parent.flags & ts.NodeFlags.Const) !== 0
    && node.initializer !== undefined && module.binding(node.initializer) === app) {
    classified.add(unwrap(node.initializer));
  } else if (ts.isReturnStatement(node) && file === API && name === "createDashboardApp"
    && node === body.statements.at(-1) && node.expression !== undefined && module.binding(node.expression) === app) {
    classified.add(unwrap(node.expression));
  }
}

function inspectUse(context: RouteContext, node: ts.ShorthandPropertyAssignment, classified: Set<ts.Node>): void {
  const { file, name, module, app } = context;
  if (file === PROFILE_API && name === "composeDashboardApplication"
    && module.binding(node.name) === app && ts.isCallExpression(node.parent.parent)) {
    const call = node.parent.parent;
    const listener = module.imported(call.expression);
    if (call.arguments[0] === node.parent && listener?.name === "startDashboardHttpServer"
      && relativeFile(file, listener.module) === HTTP_SERVER) classified.add(node.name);
  }
}

function inspectIdentifier(context: RouteContext, node: ts.Identifier, classified: Set<ts.Node>): void {
  const { module, app } = context;
  if (!classified.has(node) && module.binding(node) === app
    && !((ts.isVariableDeclaration(node.parent) || ts.isParameter(node.parent)) && node.parent.name === node)) {
    unclassified(context, node, "binding use");
  }
}

function routeVisitor(context: RouteContext) {
  const { module, app } = context;
  const classified = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && module.binding(node.expression) === app) {
      classified.add(unwrap(node.expression));
      inspectMember(context, node);
    } else if (ts.isCallExpression(node)) {
      inspectRegistrar(context, node, classified);
    } else if (ts.isVariableDeclaration(node) || ts.isReturnStatement(node)) {
      inspectBinding(context, node, classified);
    } else if (ts.isIdentifier(node)) {
      inspectIdentifier(context, node, classified);
    } else if (ts.isShorthandPropertyAssignment(node)) {
      inspectUse(context, node, classified);
    }
    ts.forEachChild(node, visit);
  };
  return visit;
}

function registrarBinding(module: RouteModule, name: string, key: string, appParameter?: number) {
  const registrar = module.parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (registrar === undefined || !ts.isFunctionDeclaration(registrar) || registrar.body === undefined) {
    throw new Error(`dashboard route registrar is missing: ${key}`);
  }
  const body = registrar.body;
  const roots = appParameter === undefined
    ? body.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations]).filter(declaration => {
      const initializer = declaration.initializer;
      if (initializer === undefined || !ts.isNewExpression(initializer)) return false;
      const target = module.imported(initializer.expression);
      return target?.module === "hono" && target.name === "Hono";
    })
    : registrar.parameters.slice(appParameter, appParameter + 1);
  const [app] = roots;
  if (app === undefined || roots.length !== 1 || !ts.isIdentifier(app.name)
    || (ts.isParameter(app) && app.dotDotDotToken !== undefined)) {
    throw new Error(`expected one Hono binding: ${key}`);
  }

  return { registrar, body, app };
}

export function dashboardRouteRegistrations(
  entry = API,
  functionName = "createDashboardApp",
  read: (file: string) => string = file => readFileSync(file, "utf8"),
  inspect?: (route: DashboardRouteRegistration, handler: ts.Expression | undefined) => void,
): { registrations: DashboardRouteRegistration[]; violations: string[] } {
  const active = new Set<string>();
  const modules = new Map<string, ReturnType<typeof parseModule>>();
  const registrations: DashboardRouteRegistration[] = [];
  const violations: string[] = [];

  function scan(file: string, name: string, appParameter?: number): void {
    const key = `${file}:${name}`;
    if (active.has(key)) throw new Error(`cyclic dashboard route registration: ${key}`);
    const module = modules.get(file) ?? parseModule(file, read(file));
    modules.set(file, module);
    const { registrar, body, app } = registrarBinding(module, name, key, appParameter);
    const visit = routeVisitor({
      file, name, module, body, app, scan, violations,
      register(route, handler) {
        registrations.push(route);
        inspect?.(route, handler);
      },
    });
    active.add(key);
    try {
      for (const parameter of registrar.parameters) visit(parameter);
      visit(body);
    } finally {
      active.delete(key);
    }
  }

  scan(entry, functionName);
  return { registrations, violations };
}

export function publicProfileRouteRegistrations() {
  return dashboardRouteRegistrations(PROFILE_API, "composeDashboardApplication");
}
