import ts from "typescript";

function fixedSlots(name: ts.BindingName): number {
  if (!ts.isArrayBindingPattern(name)) return 0;
  const last = name.elements.at(-1);
  if (!last || ts.isOmittedExpression(last) || !last.dotDotDotToken) return name.elements.length;
  return name.elements.length - 1 + fixedSlots(last.name);
}

export function exceedsRestLimit(node: ts.SignatureDeclaration, checker: ts.TypeChecker): boolean {
  const rest = node.parameters.at(-1);
  if (!rest?.dotDotDotToken || (!rest.type && !ts.isArrayBindingPattern(rest.name))) return false;
  const prefix = node.parameters.length - 1 - Number(node.parameters[0].name.getText() === "this");
  if (prefix + fixedSlots(rest.name) > 4) return true;
  const type = rest.type ? checker.getTypeFromTypeNode(rest.type) : checker.getTypeAtLocation(rest);
  const exceedsLimit = (variant: ts.Type): boolean => {
    if (variant.isUnion()) return variant.types.some(exceedsLimit);
    if ((variant.flags & ts.TypeFlags.TypeParameter) !== 0) {
      const constraint = checker.getBaseConstraintOfType(variant);
      return constraint !== undefined && exceedsLimit(constraint);
    }
    if (!checker.isTupleType(variant)) return false;
    const length = variant.getProperty("length");
    if (!length) throw new Error(`Missing tuple length for ${rest.getText()}.`);
    const sizes = checker.getTypeOfSymbolAtLocation(length, rest);
    return (sizes.isUnion() ? sizes.types : [sizes]).some(size => size.isNumberLiteral() && prefix + size.value > 4);
  };
  return exceedsLimit(type);
}
