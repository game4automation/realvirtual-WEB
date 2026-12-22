import ts from 'typescript';
import { dirname, resolve } from 'node:path';

const MUTATIONS = /^(?:writeFile|appendFile|rm|rmdir|unlink|rename|mkdir|copyFile|cp|truncate|createWriteStream)(?:Sync)?$/;
const protectedPath = (value: string) => {
  const path = value.replace(/\\/g, '/');
  return /(?:realvirtual-WebViewer-Private~|realvirtual-web-pro)\/projects(?:\/|$)/i.test(path)
    || /(?:^|\/)Assets\/(?:realvirtual-WebViewer-Private~|realvirtual-web-pro)\/projects(?:\/|$)/i.test(path);
};

/** Bounded lint: local path expressions and aliases only, not a whole-program safety proof.
 * The runtime backend separately catches helper calls, computed paths and browser commands.
 */
export function projectWriteLint(source: string, filename: string): string[] {
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const values = new Map<string, ts.Expression>();
  // A name declared more than once (another test's local of the same name) has no single value: unknown.
  const ambiguous = new Set<string>();
  const aliases = new Map<string, string>();
  function collect(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (values.has(node.name.text)) ambiguous.add(node.name.text);
      values.set(node.name.text, node.initializer);
    }
    if (ts.isImportSpecifier(node)) aliases.set(node.name.text, node.propertyName?.text ?? node.name.text);
    ts.forEachChild(node, collect);
  }
  collect(tree);
  function evaluate(node: ts.Node | undefined, seen = new Set<string>()): string {
    if (!node) return '';
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text) || ambiguous.has(node.text)) return '';
      return evaluate(values.get(node.text), new Set([...seen, node.text]));
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isAwaitExpression(node)) return evaluate(node.expression, seen);
    if (ts.isPropertyAccessExpression(node) && ['href', 'pathname'].includes(node.name.text)) return evaluate(node.expression, seen);
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => evaluate(span.expression, seen) + span.literal.text).join('');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return evaluate(node.left, seen) + evaluate(node.right, seen);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(tree);
      const args = node.arguments ?? [];
      if (['join', 'resolve'].includes(name)) return args.map(arg => evaluate(arg, seen)).join('/');
      if (name === 'URL') {
        const value = evaluate(args[0], seen);
        return args[1]?.getText(tree) === 'import.meta.url' ? resolve(dirname(filename), value) : value;
      }
      if (['fileURLToPath', 'realpathSync'].includes(name)) return evaluate(args[0], seen);
    }
    return '';
  }
  const problems: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const raw = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(tree);
      const name = aliases.get(raw) ?? raw;
      if (MUTATIONS.test(name)) {
        // copy source is read-only; rename mutates both source and destination.
        const indexes = /^(?:copyFile|cp)(?:Sync)?$/.test(name) ? [1] : /^rename/.test(name) ? [0, 1] : [0];
        if (indexes.some(index => {
          const value = evaluate(node.arguments[index]);
          // Relative Node paths normally start at the repo; URL paths above start at the file.
          const privateRepo = filename.replace(/\\/g, '/').split('/tests/')[0];
          return protectedPath(value) || (!!value && protectedPath(resolve(privateRepo, value)));
        })) {
          const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
          problems.push(`${filename}:${line}: ${name} targets Private projects/; use a temporary copy`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return problems;
}
