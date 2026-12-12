import { generate } from '@babel/generator';
import { parse } from '@babel/parser';
import type { NodePath } from '@babel/traverse';
import babelTraverse from '@babel/traverse';
import * as t from '@babel/types';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import { CORE_TRANSFORM_LOG_GROUPS } from '../shared/constants/log-groups/transform';
import {
  RENDER_STRATEGY_ATTRS,
  RENDER_STRATEGY_CONSTANTS,
} from '../shared/constants/render-strategy';
import { PAGE_CSS_LOADER } from '../shared/constants/runtime';
import type { SpaRenderPayload } from '../types/component';
import { getCoreGroupLogger } from './logger';

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

type ExtractedValue = JsonValue;
export type ExtractedProps = Record<string, ExtractedValue>;

export type SSRContainerIntegrationCallback = (
  props: ExtractedProps,
) => SpaRenderPayload & {
  clientRuntimeFileName: string;
};

interface TransformationRecord extends SpaRenderPayload {
  clientRuntimeFileName: string;
  path: NodePath<t.CallExpression>;
}

interface ProcessResult {
  code: string;
  transformCount: number;
}

interface TransformStatsEntry {
  column: number;
  line: number;
}

export interface TransformWithStatsResult extends ProcessResult {
  stats: {
    totalTransformations: number;
    transformedNodes: TransformStatsEntry[];
  };
}

// @babel/traverse only exposes a CommonJS package.
const traverse: typeof babelTraverse =
  (
    babelTraverse as typeof babelTraverse & {
      default?: typeof babelTraverse;
    }
  ).default ?? babelTraverse;

class SSRContainerIntegrationProcessor {
  private readonly callback: SSRContainerIntegrationCallback;
  private readonly loggerScopeId?: string;
  private readonly Logger: ReturnType<typeof getCoreGroupLogger>;
  private readonly pageCssBundlePaths: readonly string[];
  private readonly sourceCode: string;
  private transformations: TransformationRecord[] = [];

  constructor(
    sourceCode: string,
    callback: SSRContainerIntegrationCallback,
    loggerScopeId?: string,
    pageCssBundlePaths: readonly string[] = [],
  ) {
    this.sourceCode = sourceCode;
    this.callback = callback;
    this.loggerScopeId = loggerScopeId;
    this.pageCssBundlePaths = pageCssBundlePaths;
    this.Logger = getCoreGroupLogger(
      CORE_TRANSFORM_LOG_GROUPS.ssrContainerIntegration,
      loggerScopeId,
    );
  }

  process(): ProcessResult {
    this.transformations = [];

    const astParserElapsed = createElapsedTimer();
    try {
      const ast = this.parseCode();

      this.traverseAndTransform(ast);

      if (this.transformations.length === 0) {
        return {
          code: this.sourceCode,
          transformCount: 0,
        };
      }

      const result = generate(ast, {
        retainLines: true,
        compact: false,
      });

      return {
        code: result.code,
        transformCount: this.transformations.length,
      };
    } catch (error) {
      this.Logger.error(
        `AST processing failed: ${formatErrorMessage(error)}`,
        astParserElapsed(),
      );
      return {
        code: this.sourceCode,
        transformCount: 0,
      };
    }
  }

  private parseCode(): t.File {
    return parse(this.sourceCode, {
      sourceType: 'module',
      plugins: [
        'jsx',
        'typescript',
        'objectRestSpread',
        'functionBind',
        'decorators-legacy',
        'classProperties',
        'asyncGenerators',
        'functionSent',
        'dynamicImport',
      ],
    });
  }

  private traverseAndTransform(ast: t.Node): void {
    const extraInjectCssPaths = new Set<string>();
    let extraClientRuntimeFileName: string | null = null;

    traverse(ast, {
      CallExpression: (path: NodePath<t.CallExpression>) => {
        const transformElapsed = createElapsedTimer();
        try {
          const props = this.findContainerProps(path.node);
          if (!props) {
            return;
          }

          const transformation = this.processTargetNode(path, props);
          if (!transformation) {
            return;
          }

          const { clientRuntimeFileName, ssrCssBundlePaths } = transformation;

          this.transformations.push(transformation);
          if (!extraClientRuntimeFileName) {
            extraClientRuntimeFileName = clientRuntimeFileName;
          }

          if (ssrCssBundlePaths?.size) {
            for (const cssPath of ssrCssBundlePaths) {
              extraInjectCssPaths.add(cssPath);
            }
          }
        } catch (error) {
          this.Logger.error(
            `Transform error, catch error: ${formatErrorMessage(error)}`,
            transformElapsed(),
          );
        }
      },
    });

    if (extraInjectCssPaths.size > 0 && extraClientRuntimeFileName) {
      this.applyCssInjectionTransformation(
        ast,
        extraInjectCssPaths,
        extraClientRuntimeFileName,
      );
    }
  }

  private findContainerProps(
    node: t.CallExpression,
  ): t.ObjectExpression | undefined {
    const [element, props] = node.arguments;
    if (
      !t.isStringLiteral(element) ||
      !['div', 'span'].includes(element.value.toLowerCase())
    ) {
      return undefined;
    }

    const sources = t.isCallExpression(props) ? props.arguments : [props];
    for (const source of sources) {
      if (!t.isObjectExpression(source)) continue;
      const keys = new Set(
        source.properties
          .filter((prop) => t.isObjectProperty(prop))
          .map((prop) => this.extractPropertyKey(prop)),
      );
      if (RENDER_STRATEGY_ATTRS.every((name) => keys.has(name))) {
        return source;
      }
    }
    return undefined;
  }

  private processTargetNode(
    path: NodePath<t.CallExpression>,
    source: t.ObjectExpression,
  ): TransformationRecord | null {
    const props = this.extractProps(source);
    const sync =
      props[RENDER_STRATEGY_CONSTANTS.renderWithSpaSync.toLowerCase()] ===
        'true' &&
      props[RENDER_STRATEGY_CONSTANTS.renderDirective.toLowerCase()] !==
        'client:only';
    const loop = path.findParent(
      (parent) =>
        parent.isFunction() &&
        parent.parentPath.isCallExpression() &&
        parent.key === 1,
    );
    if (!sync && !loop) return null;

    const payload = this.callback(props);
    if (payload.instances) {
      const render = loop?.findParent(
        (parent) =>
          parent.isFunction() && !parent.parentPath.isCallExpression(),
      );
      if (!render) return null;
      const entries = render.scope.generateUidIdentifier('islands');
      const instances = payload.instances.map(({ renderId, ssrHtml }) => ({
        [RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase()]: renderId,
        ...(sync && ssrHtml !== undefined ? { innerHTML: ssrHtml } : {}),
      }));
      render.scope.push({
        id: entries,
        init: t.valueToNode(instances),
        kind: 'const',
      });
      const index = render.scope.generateUidIdentifier('islandIndex');
      render.scope.push({ id: index, init: t.numericLiteral(0), kind: 'let' });
      this.applyTransformation(
        path.node,
        t.spreadElement(
          t.memberExpression(entries, t.updateExpression('++', index), true),
        ),
      );
    } else if (!sync || typeof payload.ssrHtml !== 'string') {
      return null;
    } else if (payload.ssrHtml) {
      this.applyTransformation(
        path.node,
        t.objectProperty(
          t.identifier('innerHTML'),
          t.stringLiteral(payload.ssrHtml),
        ),
      );
    }

    return { ...payload, path };
  }

  private extractProps(propsNode: t.ObjectExpression): ExtractedProps {
    const props: ExtractedProps = {};

    for (const prop of propsNode.properties) {
      if (!t.isObjectProperty(prop)) {
        continue;
      }

      const key = this.extractPropertyKey(prop);
      const value = this.extractPropertyValue(prop.value as t.Expression);

      if (key !== null) {
        props[key] = value;
      }
    }

    return props;
  }

  private extractPropertyKey(prop: t.ObjectProperty): string | null {
    if (t.isStringLiteral(prop.key)) {
      return prop.key.value.toLowerCase();
    }
    if (t.isIdentifier(prop.key)) {
      return prop.key.name.toLowerCase();
    }
    if (t.isNumericLiteral(prop.key)) {
      return prop.key.value.toString();
    }
    return null;
  }

  private extractPropertyValue(valueNode: t.Expression): ExtractedValue {
    if (t.isStringLiteral(valueNode)) {
      return valueNode.value;
    }
    if (t.isNumericLiteral(valueNode)) {
      return valueNode.value;
    }
    if (t.isBooleanLiteral(valueNode)) {
      return valueNode.value;
    }
    if (t.isNullLiteral(valueNode)) {
      return null;
    }
    if (t.isIdentifier(valueNode)) {
      return `{{${valueNode.name}}}`;
    }
    if (t.isMemberExpression(valueNode)) {
      return `{{${generate(valueNode).code}}}`;
    }
    if (t.isArrayExpression(valueNode)) {
      const arrayValue = valueNode.elements.map((element) => {
        if (!element) {
          return null;
        }
        if (element.type === 'SpreadElement') {
          return `{{${generate(element).code}}}`;
        }

        return this.extractPropertyValue(element);
      });

      return arrayValue as JsonValue;
    }
    if (t.isObjectExpression(valueNode)) {
      const objectValue: Record<string, ExtractedValue> = {};
      for (const prop of valueNode.properties) {
        if (!t.isObjectProperty(prop)) {
          continue;
        }

        const key = this.extractPropertyKey(prop);
        if (key) {
          objectValue[key] = this.extractPropertyValue(
            prop.value as t.Expression,
          );
        }
      }

      return objectValue;
    }

    return `{{${generate(valueNode).code}}}`;
  }

  private applyTransformation(
    call: t.CallExpression,
    entry: t.ObjectProperty | t.SpreadElement,
  ): void {
    const props = call.arguments[1];
    if (t.isObjectExpression(props)) {
      props.properties.push(entry);
    } else if (t.isCallExpression(props)) {
      call.arguments[1] = t.objectExpression([t.spreadElement(props), entry]);
    }
    call.arguments[2] = t.nullLiteral();
  }

  private applyCssInjectionTransformation(
    ast: t.Node,
    ssrCssBundlePaths: Set<string>,
    clientRuntimeFileName: string,
  ): void {
    const Logger = getCoreGroupLogger(
      CORE_TRANSFORM_LOG_GROUPS.ssrCssInjection,
      this.loggerScopeId,
    );

    if (!ssrCssBundlePaths || ssrCssBundlePaths.size === 0) {
      return;
    }

    if (!ast) {
      Logger.warn('Invalid AST provided, skipping CSS injection');
      return;
    }

    const cssPathsArray = [
      ...new Set([
        ...this.pageCssBundlePaths.filter((path) =>
          ssrCssBundlePaths.has(path),
        ),
        ...ssrCssBundlePaths,
      ]),
    ];

    const validCssPaths = cssPathsArray.filter((path) => {
      if (typeof path !== 'string' || path.trim().length === 0) {
        Logger.warn(`Invalid CSS path detected: ${path}, skipping`);
        return false;
      }
      return true;
    });

    if (validCssPaths.length === 0) {
      Logger.warn('No valid CSS paths found, skipping injection');
      return;
    }

    if (validCssPaths.length !== cssPathsArray.length) {
      Logger.warn(
        `Filtered out ${cssPathsArray.length - validCssPaths.length} invalid CSS paths`,
      );
    }

    try {
      let programNode: t.Program | null = null;

      traverse(ast, {
        Program(path: NodePath<t.Program>) {
          programNode = path.node;
          path.stop();
        },
      });

      if (!programNode || !t.isProgram(programNode)) {
        Logger.warn(
          'No valid Program node found in AST, skipping CSS injection',
        );
        return;
      }

      const validProgramNode = programNode as t.Program;

      if (!this.hasExistingCSSRuntimeImport(validProgramNode)) {
        const importDeclaration = this.createCSSRuntimeImport(
          clientRuntimeFileName,
        );
        const insertIndex = this.findImportInsertPosition(validProgramNode);

        validProgramNode.body.splice(insertIndex, 0, importDeclaration);
        Logger.success('CSS loading runtime import statement injected');
      }

      if (this.hasExistingCSSLoader(validProgramNode)) {
        Logger.info(
          'CSS loading runtime call already exists, skipping injection',
        );
      } else {
        validProgramNode.body.push(this.createCSSLoader(validCssPaths));
        Logger.success(
          `CSS loading runtime call injected for ${validCssPaths.length} CSS files`,
        );
      }
    } catch (error) {
      Logger.error(
        `Failed to inject CSS loading transformation: ${formatErrorMessage(error)}`,
      );
    }
  }

  private hasExistingCSSRuntimeImport(programNode: t.Program): boolean {
    return programNode.body.some(
      (node) =>
        t.isImportDeclaration(node) &&
        node.source.value.includes('runtime') &&
        node.specifiers.some(
          (specifier) =>
            t.isImportSpecifier(specifier) &&
            specifier.local.name === '__CSS_LOADING_RUNTIME__',
        ),
    );
  }

  private hasExistingCSSLoader(programNode: t.Program): boolean {
    return programNode.body.some(
      (node) =>
        t.isExportNamedDeclaration(node) &&
        t.isFunctionDeclaration(node.declaration) &&
        node.declaration.id?.name === PAGE_CSS_LOADER,
    );
  }

  private createCSSRuntimeImport(
    clientRuntimeFileName: string,
  ): t.ImportDeclaration {
    return t.importDeclaration(
      [
        t.importSpecifier(
          t.identifier('__CSS_LOADING_RUNTIME__'),
          t.identifier('__CSS_LOADING_RUNTIME__'),
        ),
      ],
      t.stringLiteral(`./chunks/${clientRuntimeFileName}`),
    );
  }

  private createCSSLoader(cssPathsArray: string[]): t.ExportNamedDeclaration {
    const cssPathsArrayExpression = t.arrayExpression(
      cssPathsArray.map((path) => t.stringLiteral(path)),
    );
    const awaitExpression = t.awaitExpression(
      t.callExpression(t.identifier('__CSS_LOADING_RUNTIME__'), [
        cssPathsArrayExpression,
      ]),
    );

    return t.exportNamedDeclaration(
      t.functionDeclaration(
        t.identifier(PAGE_CSS_LOADER),
        [],
        t.blockStatement([t.expressionStatement(awaitExpression)]),
        false,
        true,
      ),
    );
  }

  private findImportInsertPosition(programNode: t.Program): number {
    const lastImportIndex = programNode.body.findLastIndex((node) =>
      t.isImportDeclaration(node),
    );

    return lastImportIndex === -1 ? 0 : lastImportIndex + 1;
  }

  getTransformationStats(): TransformWithStatsResult['stats'] {
    return {
      totalTransformations: this.transformations.length,
      transformedNodes: this.transformations.map((transformation) => ({
        column: transformation.path.node.loc?.start.column ?? 0,
        line: transformation.path.node.loc?.start.line ?? 0,
      })),
    };
  }
}

export function transformSSRContainerIntegrationCode(
  sourceCode: string,
  callback: SSRContainerIntegrationCallback,
  loggerScopeId?: string,
  pageCssBundlePaths?: readonly string[],
): TransformWithStatsResult {
  const processor = new SSRContainerIntegrationProcessor(
    sourceCode,
    callback,
    loggerScopeId,
    pageCssBundlePaths,
  );
  const result = processor.process();
  const stats = processor.getTransformationStats();

  return {
    ...result,
    stats,
  };
}
