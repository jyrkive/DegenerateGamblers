import ts from "typescript";

// The result of turning a script into a runnable body. Lines and columns are 1-based, in the model's own code.
export interface TransformDiagnostic {
  line: number;
  column: number;
  message: string;
}

export type TransformResult =
  | { ok: true; body: string }
  | { ok: false; diagnostics: TransformDiagnostic[] };

// Names no script may declare, whatever the game exposes. Assigning to these globals would break the run.
const BUILT_IN_GLOBALS: ReadonlySet<string> = new Set(["globalThis", "undefined", "NaN", "Infinity"]);

const FILE_NAME = "repl.ts";
const BODY_HEAD = '"use strict";\n(async () => {\n';
const BODY_TAIL = "\n})()";

// Turns a script into a body that evaluates to its promise. Top-level declarations become properties of globalThis,
// so they persist for the rest of the run and the next scripts can read them. Type errors are not checked.
export function transformScript(code: string, reservedNames: ReadonlySet<string>): TransformResult {
  const source = ts.createSourceFile(FILE_NAME, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const diagnostics: TransformDiagnostic[] = [];
  const report = (position: number, message: string): void => {
    const at = source.getLineAndCharacterOfPosition(position);
    diagnostics.push({ line: at.line + 1, column: at.character + 1, message });
  };

  for (const statement of source.statements) {
    if (isModuleSyntax(statement)) {
      report(statement.getStart(source), "import and export are not available");
    } else if (ts.isVariableStatement(statement) && isUsingDeclaration(statement)) {
      report(statement.getStart(source), "using declarations are not available");
    }
    for (const name of topLevelNames(statement)) {
      if (BUILT_IN_GLOBALS.has(name.text)) {
        report(name.getStart(source), `${name.text} is a built-in global`);
      } else if (reservedNames.has(name.text)) {
        report(name.getStart(source), `${name.text} is a game global`);
      }
    }
  }

  const transpiled = ts.transpileModule(code, {
    fileName: FILE_NAME,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      strict: true,
    },
    transformers: { after: [hoistAndRewrite] },
  });
  for (const diagnostic of transpiled.diagnostics ?? []) {
    if (diagnostic.category === ts.DiagnosticCategory.Error) {
      report(diagnostic.start ?? 0, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
  }

  if (diagnostics.length > 0) {
    diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);
    return { ok: false, diagnostics };
  }
  return { ok: true, body: BODY_HEAD + transpiled.outputText + BODY_TAIL };
}

function isModuleSyntax(statement: ts.Statement): boolean {
  if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
    return true;
  }
  if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) {
    return true;
  }
  return ts.canHaveModifiers(statement) && (ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function isUsingDeclaration(statement: ts.VariableStatement): boolean {
  // AwaitUsing includes the Using bit, and const shares no bits with it.
  return (statement.declarationList.flags & ts.NodeFlags.Using) !== 0;
}

// The names a script declares at its top level: functions, classes and variables, destructuring included. The parser is
// tolerant, so code that does not parse gives the names it does parse.
export function declaredNames(code: string): Set<string> {
  const source = ts.createSourceFile(FILE_NAME, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  return new Set(source.statements.flatMap((statement) => topLevelNames(statement).map((name) => name.text)));
}

// The identifiers a top-level statement declares, for the reserved-name check.
function topLevelNames(statement: ts.Statement): ts.Identifier[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((declaration) => bindingIdentifiers(declaration.name));
  }
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) {
    return [statement.name];
  }
  return [];
}

function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) {
    return [name];
  }
  return name.elements.flatMap((element) => {
    if (ts.isOmittedExpression(element)) {
      return [];
    }
    return bindingIdentifiers(element.name);
  });
}

// The after transformer. It hoists top-level function declarations to the start of the body and turns the other
// top-level declarations into assignments to globalThis. Nested declarations are left alone.
function hoistAndRewrite(context: ts.TransformationContext): ts.Transformer<ts.SourceFile> {
  const factory = context.factory;

  const globalProperty = (name: string): ts.PropertyAccessExpression =>
    factory.createPropertyAccessExpression(factory.createIdentifier("globalThis"), factory.createIdentifier(name));

  const assignStatement = (target: ts.Expression, value: ts.Expression): ts.Statement =>
    factory.createExpressionStatement(factory.createAssignment(target, value));

  // A binding pattern becomes an assignment pattern whose leaves are globalThis properties, so the initializer runs once.
  const targetOf = (name: ts.BindingName): ts.Expression => {
    if (ts.isIdentifier(name)) {
      return globalProperty(name.text);
    }
    if (ts.isObjectBindingPattern(name)) {
      return factory.createObjectLiteralExpression(name.elements.map((element) => objectPatternProperty(element)));
    }
    return factory.createArrayLiteralExpression(
      name.elements.map((element) => (ts.isOmittedExpression(element) ? element : arrayPatternElement(element))),
    );
  };

  const withDefault = (element: ts.BindingElement): ts.Expression => {
    const target = targetOf(element.name);
    return element.initializer === undefined
      ? target
      : factory.createAssignment(target, element.initializer);
  };

  const objectPatternProperty = (element: ts.BindingElement): ts.ObjectLiteralElementLike => {
    if (element.dotDotDotToken !== undefined) {
      return factory.createSpreadAssignment(targetOf(element.name));
    }
    let key: ts.PropertyName;
    if (element.propertyName !== undefined) {
      key = element.propertyName;
    } else if (ts.isIdentifier(element.name)) {
      key = factory.createStringLiteral(element.name.text);
    } else {
      throw new Error("a nested binding pattern needs a property name");
    }
    return factory.createPropertyAssignment(key, withDefault(element));
  };

  const arrayPatternElement = (element: ts.BindingElement): ts.Expression =>
    element.dotDotDotToken !== undefined
      ? factory.createSpreadElement(targetOf(element.name))
      : withDefault(element);

  const variableStatements = (statement: ts.VariableStatement): ts.Statement[] => {
    const isVar = (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === 0;
    return statement.declarationList.declarations.flatMap((declaration): ts.Statement[] => {
      if (declaration.initializer !== undefined) {
        return [assignStatement(targetOf(declaration.name), declaration.initializer)];
      }
      if (!ts.isIdentifier(declaration.name)) {
        return [];
      }
      const name = declaration.name.text;
      if (!isVar) {
        return [assignStatement(globalProperty(name), factory.createIdentifier("undefined"))];
      }
      // var x; keeps the value of an earlier run.
      const unset = factory.createBinaryExpression(
        factory.createStringLiteral(name),
        ts.SyntaxKind.InKeyword,
        factory.createIdentifier("globalThis"),
      );
      return [
        factory.createExpressionStatement(
          factory.createBinaryExpression(
            unset,
            ts.SyntaxKind.BarBarToken,
            factory.createAssignment(globalProperty(name), factory.createIdentifier("undefined")),
          ),
        ),
      ];
    });
  };

  return (file: ts.SourceFile): ts.SourceFile => {
    const hoisted: ts.Statement[] = [];
    const rest: ts.Statement[] = [];
    for (const statement of file.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && statement.body !== undefined) {
        const asyncModifier = statement.modifiers?.filter((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
        const expression = factory.createFunctionExpression(
          asyncModifier,
          statement.asteriskToken,
          statement.name,
          undefined,
          statement.parameters,
          undefined,
          statement.body,
        );
        hoisted.push(assignStatement(globalProperty(statement.name.text), expression));
      } else if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
        const expression = factory.createClassExpression(
          undefined,
          statement.name,
          undefined,
          statement.heritageClauses,
          statement.members,
        );
        rest.push(assignStatement(globalProperty(statement.name.text), expression));
      } else if (ts.isVariableStatement(statement) && !isUsingDeclaration(statement)) {
        rest.push(...variableStatements(statement));
      } else {
        rest.push(statement);
      }
    }
    return factory.updateSourceFile(file, [...hoisted, ...rest]);
  };
}
