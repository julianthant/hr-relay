import ts from "typescript";

export function sourceNodes(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [];
  function visit(node: ts.Node): void {
    nodes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return nodes;
}

export function nearestSourceNode<T extends ts.Node>(node: ts.Node | undefined, isMatch: (node: ts.Node) => node is T): T | undefined {
  while (node !== undefined && !isMatch(node)) node = node.parent;
  return node;
}

export function importsName(source: ts.SourceFile, moduleName: string, name: string): boolean {
  return source.statements.some(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== moduleName) return false;
    const bindings = node.importClause?.namedBindings;
    return bindings !== undefined && ts.isNamedImports(bindings)
      && bindings.elements.some(binding => binding.name.text === name && binding.propertyName === undefined);
  });
}

export function compactSource(node: ts.Node): string {
  return node.getText().replace(/\s+/gu, "");
}

export function isProofExpression(node: ts.Node): boolean {
  return ts.isBinaryExpression(node) || ts.isPrefixUnaryExpression(node) || ts.isConditionalExpression(node);
}
