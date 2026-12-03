// Lint rules of this repository that oxlint has no built-in equivalent for.

/**
 * The JSDoc block right before `target`, if there is one.
 *
 * @param {{ getCommentsBefore(node: object): Array<{ type: string, value: string }> }} sourceCode - The file being linted.
 * @param {object} target - The node the comment must precede.
 * @returns {{ type: string, value: string } | undefined} The `/** ... *\/` comment, or undefined.
 */
function jsdocBefore(sourceCode, target) {
  const comments = sourceCode.getCommentsBefore(target);
  const last = comments[comments.length - 1];
  return last && last.type === 'Block' && last.value.startsWith('*') ? last : undefined;
}

/** The plugin, as oxlint's `jsPlugins` loads it. */
export default {
  meta: { name: 'untainer' },
  rules: {
    'require-jsdoc': {
      meta: {
        type: 'suggestion',
        docs: {
          description: 'Every function and method has a multiline JSDoc comment.',
        },
      },
      create(context) {
        /**
         * Report `node` unless a multiline JSDoc block precedes `target`.
         *
         * @param {object} node - Where to report.
         * @param {object} target - The statement the comment belongs to.
         * @param {string} what - How to call the node in the message.
         * @returns {void}
         */
        function check(node, target, what) {
          const comment = jsdocBefore(context.sourceCode, target);
          if (!comment) {
            context.report({ node, message: `${what} needs a JSDoc comment.` });
          } else if (!comment.value.includes('\n')) {
            context.report({ node, message: `The JSDoc comment of ${what} must be multiline.` });
          }
        }

        /**
         * The statement a declaration's comment sits on: the export around it, if any.
         *
         * @param {object} node - A declaration.
         * @returns {object} `node` or its export statement.
         */
        function outer(node) {
          return node.parent && node.parent.type.startsWith('Export') ? node.parent : node;
        }

        return {
          FunctionDeclaration(node) {
            check(node, outer(node), `function ${node.id ? node.id.name : '(anonymous)'}`);
          },
          MethodDefinition(node) {
            const name =
              node.key.type === 'Identifier' || node.key.type === 'PrivateIdentifier'
                ? node.key.name
                : 'method';
            check(node, node, `method ${name}`);
          },
          VariableDeclarator(node) {
            const init = node.init;
            if (
              !init ||
              (init.type !== 'ArrowFunctionExpression' && init.type !== 'FunctionExpression')
            )
              return;
            const declaration = node.parent;
            check(
              node,
              outer(declaration),
              `function ${node.id.type === 'Identifier' ? node.id.name : '(destructured)'}`,
            );
          },
        };
      },
    },
  },
};
