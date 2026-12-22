// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Source-backed registry loader, following category-coverage-scan's tree scan.
 * Scans ALL src, including *.body.ts and registrations inside activation functions.
 * Only schema expressions are evaluated: no viewer boot, feature activation or
 * private imports. The production loadSchemaFromSpec mapper and routing functions
 * are evaluated from their declarations, rather than copied into a second mapper.
 * Unknown declaration forms fail closed. This is test tooling, never a boot import.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import type { ComponentSchema } from '../../src/core/engine/rv-component-registry';
import type { InspectorEditorComponent, InspectorEditorFinding, InspectorEditorRegistration, InspectorReferenceTarget } from '../../src/core/hmi/inspector-editor-classifier';

type Bindings = Record<string, unknown>;
interface SourceModule { file: ts.SourceFile; bindings: Map<string, ts.Node>; cache: Map<string, unknown> }
export interface InspectorSpot { kind: string; location: string; source: string }

/** Explicit exclusions, expanded to individual field keys in each frozen fixture. */
function exclusionReason(type: string, field: string): string {
  if (field === 'Name') return 'Name is shown by the shared object header, not a component field row.';
  const reasons: Record<string, Record<string, string>> = {
    LayoutObject: { Locked: 'Shared object header owns locking.', Visible: 'Shared object header owns visibility.' },
    Splat: { InvertX: 'Component action owns X inversion.', InvertY: 'Component action owns Y inversion.', InvertZ: 'Component action owns Z inversion.' },
    NodeKnowledge: { UpdatedAt: 'Note renderer owns provenance date.', Author: 'Note renderer owns provenance author.',
      Confidence: 'Note renderer owns provenance confidence.', NodeIdAtWrite: 'Note renderer owns provenance node identity.' },
    Fmu: { FmuStartOverrides: 'FMU parameter renderer owns start overrides.' },
    IKTarget: { AxisCorrection: 'Removed Unity-only setting; web replay ignores it.' },
    ParametricComponent: {
      Runtime: 'Runtime is authored through definition/field commands only (plan-2429); invalid stored values are reported in Problems.',
      ApiVersion: 'Blueprint definition command owns the wire version.',
      Params: 'Blueprint definition command owns parameter declarations; Values renders the parameter mask.',
      Code: 'Blueprint definition command owns generator code.', CodeHash: 'Values renderer shows the generator hash.',
      PartsRoot: 'Blueprint definition command owns the source subtree.', GeneratedRoot: 'Blueprint definition command owns the generated subtree.',
      BakedInputHash: 'Values renderer shows the baked input hash.', DesignResource: 'Blueprint definition command owns the design resource.',
    },
    SceneSettings: { catalogUrls: 'Library owns catalogues.', gridSizeMm: 'Layout planner owns grid settings.', physicsEnabled: 'Physics settings owns the opt-in.' },
  };
  const reason = reasons[type]?.[field];
  if (!reason) throw new Error(`Hidden field without explicit exclusion reason: ${type}.${field}`);
  return reason;
}

export function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|d)\.tsx?$/.test(path) ? [path] : [];
  }).sort();
}

const property = (node: ts.ObjectLiteralExpression, name: string): ts.Expression => {
  const prop = node.properties.find(p => p.name?.getText().replace(/['"]/g, '') === name);
  if (prop && ts.isShorthandPropertyAssignment(prop)) return prop.name;
  if (!prop || !ts.isPropertyAssignment(prop)) throw new Error(`Missing ${name}: ${node.getText().slice(0, 100)}`);
  return prop.initializer;
};

/** Read a declared registry without executing the application's module side effects. */
export interface InspectorRegistryOptions {
  /** Runtime registration metadata supplied by a registry owner, also injectable in counterprobes. */
  registrations?: ReadonlyMap<string, InspectorEditorRegistration>;
  consumedFields?: Readonly<Record<string, readonly string[]>>;
  /** Exported registration seams inactive in this inventory's tier. Every seam
   * must be discovered and have no references in the scanned source tree. */
  inactiveRegistrars?: readonly string[];
}

export function loadInspectorRegistry(root: string, webRoot = root, options: InspectorRegistryOptions = {}): InspectorEditorComponent[] {
  const modules = new Map<string, SourceModule>();
  const schemas = new Map<string, ComponentSchema>();
  const factoryTypes = new Set<string>();
  const locations = new Map<string, string>();
  const renderers = new Map<string, { name: string; location: string; own: boolean; standardEditor?: string }>();
  const ownedTypes = new Set<string>();
  const defs = JSON.parse(readFileSync(join(webRoot, 'schema/v1/rv-odt.structure.json'), 'utf8')).$defs;
  const globals: Bindings = { Object, Array, Map, Set, Math, Number, String, Boolean, JSON, RegExp, Error, structuredClone,
    Infinity, NaN, undefined, ODT_DEFS: defs, registeredSchemas: schemas,
    _signalSlotFieldsCache: new Map(), EMPTY_SIGNAL_SLOT_FIELDS: [],
    getRegisteredSchema: (type: string) => schemas.get(type),
  };
  const at = (node: ts.Node): string => `${relative(root, node.getSourceFile().fileName).replace(/\\/g, '/')}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

  function moduleAt(path: string): SourceModule {
    path = resolve(path);
    const cached = modules.get(path);
    if (cached) return cached;
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true,
      path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const mod: SourceModule = { file, bindings: new Map(), cache: new Map() };
    modules.set(path, mod);
    // Top-level symbols only; function locals remain native lexical bindings.
    for (const statement of file.statements) {
      if (ts.isVariableStatement(statement)) for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) mod.bindings.set(decl.name.text, decl);
      }
      else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
        mod.bindings.set(statement.name.text, statement);
      } else if (ts.isImportDeclaration(statement) && statement.importClause) {
        const clause = statement.importClause;
        if (clause.name) mod.bindings.set(clause.name.text, clause);
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) mod.bindings.set(spec.name.text, spec);
        }
      }
    }
    return mod;
  }

  function importPath(specifier: string, from: SourceModule): string {
    // No @rv-private resolver: public scans can never traverse the private tree.
    const base = specifier.startsWith('@rv/') ? join(webRoot, 'src', specifier.slice(4))
      : specifier.startsWith('.') ? resolve(dirname(from.file.fileName), specifier) : '';
    const found = [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, join(base, 'index.ts')].find(p => p && existsSync(p) && !p.endsWith('/'));
    if (!found) throw new Error(`Unsupported schema import ${specifier} in ${from.file.fileName}`);
    return found;
  }

  function evaluate(text: string, mod: SourceModule, locals: Bindings = {}): any {
    const js = ts.transpileModule(`const __value = (${text});`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const scope = new Proxy({}, {
      has: (_target, name) => name !== '__value',
      get: (_target, name) => {
        if (name === Symbol.unscopables) return undefined;
        if (typeof name !== 'string') return undefined;
        if (name in locals) return locals[name];
        if (Object.hasOwn(globals, name)) return globals[name];
        return symbol(name, mod);
      },
    });
    return new Function('scope', `with (scope) { ${js}\nreturn __value; }`)(scope);
  }

  function symbol(name: string, mod: SourceModule): any {
    if (mod.cache.has(name)) return mod.cache.get(name);
    const node = mod.bindings.get(name);
    if (!node) throw new Error(`Unresolved schema symbol ${name} in ${mod.file.fileName}`);
    let value: unknown;
    if (ts.isVariableDeclaration(node) && node.initializer) value = evaluate(node.initializer.getText(), mod);
    else if (ts.isFunctionDeclaration(node)) value = evaluate(node.getText().replace(/^export\s+/, ''), mod);
    else if (ts.isClassDeclaration(node)) {
      value = new Proxy({}, { get: (_target, key) => {
        const member = node.members.find(m => m.name?.getText() === key && ts.isPropertyDeclaration(m));
        if (!member || !ts.isPropertyDeclaration(member) || !member.initializer) throw new Error(`No static ${String(key)} on ${name}`);
        return evaluate(member.initializer.getText(), mod);
      } });
    } else if (ts.isImportSpecifier(node) || ts.isImportClause(node)) {
      const decl = (ts.isImportSpecifier(node) ? node.parent.parent.parent : node.parent) as ts.ImportDeclaration;
      const specifier = (decl.moduleSpecifier as ts.StringLiteral).text;
      const imported = ts.isImportSpecifier(node) ? (node.propertyName ?? node.name).text : 'default';
      const path = importPath(specifier, mod);
      if (path.endsWith('.json')) value = JSON.parse(readFileSync(path, 'utf8'));
      else value = symbol(imported, moduleAt(path));
    } else throw new Error(`Unsupported schema binding ${name} at ${at(node)}`);
    mod.cache.set(name, value);
    return value;
  }

  const registryModule = moduleAt(join(webRoot, 'src/core/engine/rv-component-registry.ts'));
  // Use the real lookup and its module-local deferred-definition map, just as
  // loadSchemaFromSpec does. Unknown symbols still fail closed in symbol().
  globals.getRawOdtDef = symbol('getRawOdtDef', registryModule);
  globals.loadSchemaFromSpec = symbol('loadSchemaFromSpec', registryModule);
  globals.getFieldDescriptor = (type: string, field: string) => schemas.get(type)?.[field];
  const consumedModule = moduleAt(join(webRoot, 'src/core/engine/rv-extras-validator.ts'));
  const consumed = symbol('CONSUMED', consumedModule) as Record<string, string[]>;
  const consumedNode = consumedModule.bindings.get('CONSUMED')!;
  const infer = symbol('inferFieldType', moduleAt(join(webRoot, 'src/core/hmi/rv-inspector-helpers.ts')));
  const referenceModule = moduleAt(join(webRoot, 'src/core/hmi/rv-reference-field.ts'));
  const pickable = symbol('pickableReferenceFields', referenceModule);
  const slots = symbol('getSignalSlotFields', registryModule);
  const helpers = moduleAt(join(webRoot, 'src/core/hmi/rv-inspector-helpers.ts'));
  const isHidden = symbol('isFieldHidden', helpers);
  // Evaluate the real FieldRow selector (including future changes), not a copy.
  const rowModule = moduleAt(join(webRoot, 'src/core/hmi/rv-field-row.tsx'));
  let selector = '';
  const findSelector = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'fieldType' && node.initializer) selector = node.initializer.getText();
    ts.forEachChild(node, findSelector);
  };
  findSelector(rowModule.file);
  if (!selector) throw new Error('FieldRow editor selector not found');
  // Generic section composition is rendered by inspector-editor-dispatch.test.tsx.
  // Custom renderer bodies remain opaque; JSX/call occurrences prove nothing.

  // Metadata is only a claim: prove a direct returned standard editor composition.
  // Unknown wrappers and conditional editor routes stay in the review queue.
  function verifiedEditor(name: string, mod: SourceModule, declared: unknown): string | undefined {
    const fn = mod.bindings.get(name);
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || typeof declared !== 'string') return undefined;
    const returns = fn.body.statements.filter(ts.isReturnStatement);
    if (returns.length !== 1 || !returns[0]!.expression) return undefined;
    const expression = returns[0]!.expression!;
    if (!ts.isJsxElement(expression) && !ts.isJsxSelfClosingElement(expression)) return undefined;
    const expected = declared === 'multiline-string' ? 'MultilineStringEditor' : declared[0]!.toUpperCase() + declared.slice(1) + 'Editor';
    let found = false, wrong = false;
    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText();
        if (tag.endsWith('Editor')) {
          const binding = mod.bindings.get(tag);
          const imported = binding && ts.isImportSpecifier(binding)
            && (binding.propertyName ?? binding.name).text === expected
            && (binding.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text === './rv-field-editors';
          let direct = true;
          for (let parent = node === expression ? expression : node.parent; parent && parent !== expression; parent = parent.parent) {
            if (!ts.isJsxElement(parent)) direct = false;
          }
          if (tag === expected && imported && direct) found = true;
          else wrong = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(expression);
    return found && !wrong ? declared : undefined;
  }

  function rendererLocation(name: string, mod: SourceModule, fallback: ts.Node): string {
    let node = mod.bindings.get(name);
    // Local lazy renderer declarations supply a location only, never proof of composition.
    for (let scope: ts.Node | undefined = fallback.parent; !node && scope; scope = scope.parent) {
      if (ts.isBlock(scope)) for (const statement of scope.statements) {
        if (ts.isVariableStatement(statement)) node = statement.declarationList.declarations
          .find(decl => decl.name.getText() === name);
        if (node) break;
      }
    }
    if (node && ts.isImportSpecifier(node)) {
      const decl = node.parent.parent.parent;
      const specifier = (decl.moduleSpecifier as ts.StringLiteral).text;
      if (specifier.startsWith('.') || specifier.startsWith('@rv/')) {
        return rendererLocation((node.propertyName ?? node.name).text, moduleAt(importPath(specifier, mod)), node);
      }
    }
    if (node && ts.isVariableDeclaration(node) && node.initializer) {
      let imported: string | undefined;
      const visit = (child: ts.Node): void => {
        if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword
          && child.arguments[0] && ts.isStringLiteral(child.arguments[0])) imported = child.arguments[0].text;
        ts.forEachChild(child, visit);
      };
      visit(node.initializer);
      if (imported) return at(moduleAt(importPath(imported, mod)).file.statements[0]!);
    }
    return at(node ?? fallback);
  }

  function register(type: unknown, schema: unknown, node: ts.Node): void {
    if (typeof type !== 'string' || !schema || typeof schema !== 'object') throw new Error(`Invalid schema at ${at(node)}`);
    for (const [field, desc] of Object.entries(schema)) {
      if (!desc || typeof desc !== 'object' || !('type' in desc)) throw new Error(`Invalid descriptor ${type}.${field} at ${at(node)}`);
    }
    ownedTypes.add(type);
    schemas.set(type, schema as ComponentSchema);
    locations.set(type, at(node));
  }

  function objectOf(expr: ts.Expression, mod: SourceModule): ts.ObjectLiteralExpression {
    if (ts.isObjectLiteralExpression(expr)) return expr;
    if (ts.isIdentifier(expr)) {
      const decl = mod.bindings.get(expr.text);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return objectOf(decl.initializer, mod);
    }
    if (ts.isCallExpression(expr) && /define(MaterialFlow|LibraryComponent)/.test(expr.expression.getText())) return objectOf(expr.arguments[0]!, mod);
    throw new Error(`Unsupported registration object at ${at(expr)}`);
  }

  // Private schemas use the public renderer registrations too. Public mode
  // only visits its own tree and never probes the existence of a private tree.
  const files = [...new Set([...sourceFiles(join(webRoot, 'src')), ...sourceFiles(join(root, 'src'))])];
  const inactiveRegistrars = new Set(options.inactiveRegistrars ?? []);
  const foundInactiveRegistrars = new Set<string>();
  for (const path of files) {
    const mod = moduleAt(path);
    const own = resolve(path).startsWith(resolve(root) + '\\') || resolve(path).startsWith(resolve(root) + '/');
    const visit = (node: ts.Node, locals: Bindings = {}): void => {
      if (ts.isFunctionDeclaration(node) && node.name && inactiveRegistrars.has(node.name.text)) {
        if (!node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
          || foundInactiveRegistrars.has(node.name.text)) throw new Error(`Invalid inactive registrar at ${at(node)}`);
        foundInactiveRegistrars.add(node.name.text);
        return;
      }
      if (ts.isIdentifier(node) && inactiveRegistrars.has(node.text)) {
        throw new Error(`Inactive registrar ${node.text} is referenced at ${at(node)}`);
      }
      // Built-in consumers without a factory/schema registration. These are
      // explicit reader declarations, not evidence about editor composition.
      let consumedType: string | undefined;
      if (own && path.endsWith('rv-logic-engine.ts') && ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
        consumedType = node.expression.text;
      } else if (own && path.endsWith('rv-scene-loader.ts') && ts.isElementAccessExpression(node)
        && node.expression.getText() === 'rv' && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
        consumedType = node.argumentExpression.text;
      } else if (own && path.endsWith('rv-asset-reference.ts') && ts.isPropertyAccessExpression(node)
        && node.expression.getText() === 'rv') consumedType = node.name.text;
      else if (own && path.endsWith('rv-web-component-registry.ts') && ts.isCallExpression(node)
        && node.expression.getText() === 'ownValue' && node.arguments[1] && ts.isStringLiteral(node.arguments[1])) {
        consumedType = node.arguments[1].text;
      }
      if (consumedType && consumed[consumedType]) {
        ownedTypes.add(consumedType);
        if (!locations.has(consumedType)) locations.set(consumedType, at(node));
      }
      if (own && path.endsWith('rv-signal-construction.ts') && ts.isVariableDeclaration(node) && node.name.getText() === 'SIGNAL_TYPES') {
        for (const type of evaluate(node.initializer!.getText(), mod)) {
          ownedTypes.add(type);
          if (!locations.has(type)) locations.set(type, at(node));
        }
      }
      if (ts.isBlock(node)) {
        const scope: Bindings = Object.create(locals);
        for (const statement of node.statements) if (ts.isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.initializer) {
            Object.defineProperty(scope, decl.name.text, { get: () => evaluate(decl.initializer!.getText(), mod, scope) });
          }
        }
        locals = scope;
      }
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        // Only expand loops containing registrations. Other source stays inert.
        if (/registerComponentSchema|registerCapabilities|fieldRendererRegistry\.register\(/.test(node.statement.getText())) {
          const binding = node.initializer.declarations[0]!.name;
          const names: string[] = [];
          const collectNames = (name: ts.BindingName): void => {
            if (ts.isIdentifier(name)) names.push(name.text);
            else for (const element of name.elements) if (ts.isBindingElement(element)) collectNames(element.name);
          };
          collectNames(binding);
          const values = evaluate(node.expression.getText(), mod, locals);
          for (const value of values) {
            const scope = Object.assign(Object.create(locals), { __iteration: value });
            const bound = evaluate(`(() => { const ${binding.getText()} = __iteration; return { ${names.join(', ')} }; })()`, mod, scope);
            visit(node.statement, Object.assign(scope, bound));
          }
          return;
        }
      }
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText();
        if (own && name === 'registerTooltipComponent') {
          const type = evaluate(`${node.arguments[0]!.getText()}.type`, mod, locals);
          ownedTypes.add(type);
          if (!locations.has(type)) locations.set(type, at(node));
        }
        if (own && name === 'registerLogicStepBuilder') {
          const type = evaluate(node.arguments[0]!.getText(), mod, locals);
          ownedTypes.add(type);
          if (!locations.has(type)) locations.set(type, at(node));
        }
        // Generic wrapper implementations are covered at their call sites.
        const wrapper = /[/\\](define-library-component|registry)\.ts$/.test(path)
          && (node.arguments[0]?.getText() === 'def' || /def\.schema/.test(node.getText()));
        if (own && name === 'registerCapabilities' && !path.endsWith('rv-tooltip-component.ts') && !(path.endsWith('rv-component-registry.ts')
          && ['factory.type', 'componentType'].includes(node.arguments[0]?.getText() ?? ''))) {
          const type = evaluate(node.arguments[0]!.getText(), mod, locals);
          ownedTypes.add(type);
          if (!locations.has(type)) locations.set(type, at(node));
        }
        if (own && !wrapper && ['registerComponent', 'registerComponentSchema', 'defineLibraryComponent', 'defineMaterialFlow'].includes(name)) {
          try {
            if (name === 'registerComponentSchema') {
              register(evaluate(node.arguments[0]!.getText(), mod, locals), evaluate(node.arguments[1]!.getText(), mod, locals), node);
            } else {
              const obj = objectOf(node.arguments[0]!, mod);
              const type = evaluate(property(obj, 'type').getText(), mod, locals);
              const schema = evaluate(property(obj, 'schema').getText(), mod, locals);
              if (name === 'registerComponent') factoryTypes.add(type);
              if (!name.startsWith('define') || !factoryTypes.has(type)) register(type, schema, node);
              if (name === 'defineLibraryComponent') register(`${type}Behavior`, schema, node);
            }
          } catch (error) { throw new Error(`Schema discovery failed at ${at(node)}: ${String(error)}`); }
        }
        if (name === 'fieldRendererRegistry.register') {
          const obj = objectOf(node.arguments[0]!, mod);
          const type = evaluate(property(obj, 'componentType').getText(), mod, locals);
          const field = evaluate(property(obj, 'fieldName').getText(), mod, locals);
          const component = property(obj, 'component').getText();
          const declaredEditor = obj.properties.find(p => p.name?.getText() === 'standardEditor');
          const standardEditor = declaredEditor && ts.isPropertyAssignment(declaredEditor)
            ? evaluate(declaredEditor.initializer.getText(), mod, locals) : undefined;
          if (standardEditor !== undefined && typeof standardEditor !== 'string') throw new Error(`Invalid standard editor at ${at(node)}`);
          renderers.set(`${type}.${field}`, { name: component, location: rendererLocation(component, mod, node), own, standardEditor: verifiedEditor(component, mod, standardEditor) });
        }
      }
      ts.forEachChild(node, child => visit(child, locals));
    };
    visit(mod.file);
  }
  for (const name of inactiveRegistrars) {
    if (!foundInactiveRegistrars.has(name)) throw new Error(`Inactive registrar not discovered: ${name}`);
  }

  // Capabilities-only components (notably ParametricComponent) still have ODT
  // authored fields. Load their declarations without pretending a factory exists.
  for (const type of ownedTypes) {
    if (!schemas.has(type) && defs[type]?.properties) schemas.set(type, globals.loadSchemaFromSpec instanceof Function
      ? globals.loadSchemaFromSpec(type) : {});
  }

  // Canonical rawFields and the runtime parity validator's explicit CONSUMED list
  // are complementary: RobotIK.Axis is only in the latter. Keep every raw field
  // without a descriptor as a review, rather than silently dropping it.
  const canonical = JSON.parse(readFileSync(join(webRoot, 'schema/v1/rv-odt.json'), 'utf8')).$defs;
  const canonicalFile = ts.createSourceFile(join(webRoot, 'schema/v1/rv-odt.json'), readFileSync(join(webRoot, 'schema/v1/rv-odt.json'), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.JSON);
  const canonicalObject = (canonicalFile.statements[0] as ts.ExpressionStatement).expression as ts.ObjectLiteralExpression;
  const canonicalDefs = property(canonicalObject, '$defs') as ts.ObjectLiteralExpression;
  const rawFields = new Map<string, Record<string, { location: string; renderer?: string }>>();
  for (const type of ownedTypes) {
    const fields = new Set([...Object.keys(canonical[type]?.rawFields ?? {}), ...(consumed[type] ?? []),
      ...(options.consumedFields?.[type] ?? [])]);
    const raw: Record<string, { location: string; renderer?: string }> = {};
    for (const field of fields) if (!schemas.get(type)?.[field]) {
      const consumedObject = (consumedNode as ts.VariableDeclaration).initializer as ts.ObjectLiteralExpression;
      const source = consumed[type]?.includes(field) ? property(consumedObject, type)
        : options.consumedFields?.[type]?.includes(field) ? consumedNode
          : property(property(property(canonicalDefs, type) as ts.ObjectLiteralExpression, 'rawFields') as ts.ObjectLiteralExpression, field);
      const renderer = renderers.get(`${type}.${field}`);
      raw[field] = { location: renderer?.location ?? at(source), ...(renderer ? { renderer: renderer.name } : {}) };
    }
    rawFields.set(type, raw);
    if (!schemas.has(type)) schemas.set(type, {});
  }
  for (const [type, fields] of Object.entries(options.consumedFields ?? {})) {
    if (!ownedTypes.has(type)) throw new Error(`Consumed fields without discovered component: ${type}.${fields.join(',')}`);
  }

  // Every renderer must reconcile to a discovered schema, raw field or declared
  // nested descriptor. A miss is a discovery error, never a global count check.
  for (const [key, renderer] of [...renderers, ...[...(options.registrations ?? [])].map(([key, entry]) =>
    [key, { name: entry.kind, location: entry.location, own: true }] as const)]) {
    const dot = key.indexOf('.');
    const type = key.slice(0, dot), field = key.slice(dot + 1);
    if (!renderer.own && !ownedTypes.has(type)) continue;
    if (!schemas.get(type)?.[field] && !rawFields.get(type)?.[field]) {
      throw new Error(`Renderer without discovered field: ${key} at ${renderer.location}`);
    }
  }

  return [...schemas].sort(([a], [b]) => a.localeCompare(b)).map(([componentType, schema]) => {
    const pickerFields = new Map<string, { target: InspectorReferenceTarget; array: boolean }>(
      pickable(componentType).map((p: { field: string; target: InspectorReferenceTarget; array: boolean }) => [p.field, p]));
    const slotFields = new Map<string, string>(slots(componentType).map((p: { field: string; signal: string }) => [p.field, p.signal]));
    const excludedFields: Record<string, { reason: string; location: string }> = {};
    const fields: InspectorEditorComponent['fields'] = Object.fromEntries(Object.entries(schema).map(([field, descriptor]) => {
      const renderer = renderers.get(`${componentType}.${field}`);
      if (isHidden(componentType, field)) excludedFields[field] = {
        reason: exclusionReason(componentType, field), location: locations.get(componentType)!,
      };
      const registration = options.registrations?.get(`${componentType}.${field}`)
        ?? (renderer ? renderer.standardEditor
          ? { kind: 'standard-editor' as const, editor: renderer.standardEditor, location: renderer.location }
          : { kind: 'custom' as const, location: renderer.location } : undefined);
      const picker = pickerFields.get(field);
      const standardRoute = registration ? undefined : (slotFields.has(field)
        ? { kind: 'slot' as const, signal: slotFields.get(field)! }
        : picker ? { kind: 'picker' as const, target: picker.target, array: picker.array } : undefined);
      const sample = descriptor.default ?? ({ number: 1, boolean: true, string: '', enum: '', vector2: { x: 0, y: 0 },
        vector3: { x: 0, y: 0, z: 0 }, componentRef: { type: 'ComponentReference', path: 'probe', componentType: 'Probe' },
        componentRefArray: [], json: {} } as Record<string, unknown>)[descriptor.type];
      const editor = (value: unknown): string => renderer ? `registered:${renderer.name}`
        : standardRoute ? (standardRoute.kind === 'slot' ? 'signal-slot' : 'reference-picker') : evaluate(selector, rowModule, {
          descriptor, schemaEnum: descriptor.type === 'enum' && descriptor.enumMap ? Object.keys(descriptor.enumMap) : undefined,
          fieldName: field, value, inferFieldType: infer,
        });
      const raw = defs[componentType]?.properties?.[field];
      const item = raw?.items?.$ref ? defs[raw.items.$ref.split('/').pop()] : raw?.items;
      return [field, { editor: editor(sample), absentEditor: editor(undefined), nullEditor: editor(null),
        structArray: descriptor.type === 'json' && raw?.type === 'array' && (item?.type === 'object' || !!item?.properties),
        registration, standardRoute, declaredTarget: picker?.target,
        location: locations.get(componentType) }];
    }));
    return { componentType, schema, fields, excludedFields, rawFields: rawFields.get(componentType),
      registeredFields: [...new Set([...renderers.keys(), ...(options.registrations?.keys() ?? [])])]
        .filter(key => key.startsWith(`${componentType}.`)).map(key => key.slice(componentType.length + 1)).sort(),
      consumedFields: [...new Set([...Object.keys(canonical[componentType]?.rawFields ?? {}), ...(consumed[componentType] ?? []),
        ...(options.consumedFields?.[componentType] ?? [])])].sort(),
    };
  });
}

/** Exact per-field anchors, not minimum counts that unrelated additions can mask. */
export function inspectorDiscovery(components: readonly InspectorEditorComponent[]) {
  return Object.fromEntries(components.map(component => [component.componentType, {
    fields: Object.keys(component.schema).sort(), rawFields: Object.keys(component.rawFields ?? {}).sort(),
    renderers: component.registeredFields ?? [], consumed: component.consumedFields ?? [],
  }]));
}

export function inspectorExclusions(components: readonly InspectorEditorComponent[]) {
  return Object.fromEntries(components.flatMap(component => Object.entries(component.excludedFields ?? {})
    .map(([field, exclusion]) => [`${component.componentType}.${field}`, exclusion])));
}

export function inspectorDiscoveryProblems(components: readonly InspectorEditorComponent[]): string[] {
  return components.flatMap(component => [...new Set([...(component.registeredFields ?? []), ...(component.consumedFields ?? [])])]
    .filter(field => !component.schema[field] && !component.rawFields?.[field])
    .map(field => `Renderer or consumed raw field without discovered field: ${component.componentType}.${field}`));
}

/** Drops the line number of every `location` (`file:123` -> `file`): evidence, not identity, so an
 *  unrelated edit above a declaration does not turn the inventory red. */
export function withoutLineNumbers<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, entry) =>
    key === 'location' && typeof entry === 'string' ? entry.replace(/:\d+$/, '') : entry)) as T;
}

/** Validate curated and discovery-backed reviews, including an explicit shared-core root for private consumers. */
export function reviewProblems(root: string, entries: Record<string, InspectorEditorFinding>, sharedRoot = root): string[] {
  return Object.entries(entries).flatMap(([key, entry]) => {
    if (entry.kind !== 'review' || !entry.rules.length || entry.rules.some(rule => ![1, 2, 3, 7, 9, 10, 12].includes(rule))) return [`Invalid review: ${key}`];
    const match = entry.location?.match(/^(.*):(\d+)$/);
    if (!match || !entry.reason || !entry.editor) return [`Missing review evidence: ${key}`];
    const path = resolve(root, match[1]!);
    if (![root, sharedRoot].some(base => path.startsWith(resolve(base) + '\\') || path.startsWith(resolve(base) + '/'))) return [`Review outside tree: ${key}`];
    // The cited line only has to lie inside the file: an unrelated edit above it shifts the number, not the evidence.
    if (!existsSync(path) || Number(match[2]) < 1 || Number(match[2]) > readFileSync(path, 'utf8').split(/\r?\n/).length) return [`Missing review location: ${key}`];
    return [];
  });
}

/** Occurrence inventory only. No lint selectors or baseline changes in Phase 0. */
export function inspectorSpots(root: string): { monospaceLiteralsInSrc: number; spots: InspectorSpot[] } {
  let monospaceLiteralsInSrc = 0;
  const spots: InspectorSpot[] = [];
  for (const file of sourceFiles(join(root, 'src'))) {
    const rel = relative(root, file).replace(/\\/g, '/');
    const inspector = /inspector|field|component-section|ReferencePicker|DragNumber|signal-badge|signal-slot|SignalSlot|WebOperatorPanelHost|ScriptEditor|parametric-values|TransferStationDockAction|AddInterfaceList|json-editor/i.test(rel);
    // The shared hint and empty-state blocks (plan-2446 Phase 2) are where these imports and the
    // empty state belong; like the rv/hmi-design selectors they are not occurrences to clean up.
    const buildingBlock = /src\/core\/hmi\/rv-inspector-(?:hint|hint-icon|empty-state)\.tsx$/.test(rel);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((source, index) => {
      monospaceLiteralsInSrc += [...source.matchAll(/fontFamily:\s*['"]monospace['"]/g)].length;
      const kinds: string[] = [];
      if (/fontFamily:\s*['"]monospace['"]/.test(source)) kinds.push(inspector ? 'inspector-monospace' : 'other-monospace');
      // Literal grid overrides are local row layouts; shared inspectorGridColumns
      // calls and field/container widths are not private label columns.
      if (inspector && /gridTemplateColumns:\s*['"`]/.test(source)) kinds.push('label-width');
      if (inspector && /labelWidth|LABEL_WIDTH|LABEL_COL|INSPECTOR_LABEL_MAX/.test(source)) kinds.push('label-width-token');
      if (inspector && !buildingBlock && /InfoOutlined|HelpOutline/.test(source) && (/import/.test(source) || lines.slice(Math.max(0, index - 12), index).some(line => /import\s*\{/.test(line)))) kinds.push('info-icon-import');
      if (!buildingBlock && /(?:function|const|class)\s+EmptyState\b/.test(source)) kinds.push('local-empty-state');
      if (inspector && /(?:>[^<]*Apply\b|^\s*Apply\b|\blabel[:=]\s*['"]Apply|applyLabel|applyText)/.test(source)) kinds.push('apply-button');
      if (inspector && /\{dirty\s*&&|data-testid=.*dirty|color:\s*DIRTY_INK/.test(source)) kinds.push('dirty-bar');
      if (/rv-component-section\.tsx$/.test(rel) && /className="rv-comp-title"/.test(source)) kinds.push('header-type-chip');
      if (/^src\/core\/hmi\/[^/]*Banner[^/]*\.tsx$/.test(rel) && /position:\s*['"]fixed['"]/.test(source)) kinds.push('fixed-banner');
      if (/rv-property-inspector\.tsx$/.test(rel) && /<Chip\b/.test(source)) kinds.push('type-chip');
      for (const kind of kinds) spots.push({ kind, location: `${rel}:${index + 1}`, source: source.trim() });
    });
  }
  return { monospaceLiteralsInSrc, spots };
}
