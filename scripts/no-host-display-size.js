// A child PTY can expose the same methods. Only match properties on known
// process streams or the process environment, not names such as "stdout" alone.
const streamKeys = new Set(["columns", "rows", "getWindowSize"])
const envKeys = new Set(["COLUMNS", "LINES"])
const message =
  "Do not read host display size directly. Use a declarative view or, if size is necessary, an opt-in host capability."

function keyOf(node, computed) {
  if (!computed && node.type === "Identifier") return node.name
  if (node.type === "Literal") return node.value
  if (node.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0].value.cooked
}

function child(source, key) {
  if (source === "global" && (key === "process" || key === "Bun")) return "host"
  if (source !== "host") return
  if (key === "default") return "host"
  if (key === "env") return "env"
  if (key === "stdout" || key === "stderr" || key === "stdin") return "stream"
}

function binding(sourceCode, id) {
  for (let scope = sourceCode.getScope(id); scope; scope = scope.upper) {
    const variable = scope.set.get(id.name)
    if (variable) return variable
  }
}

const hostModules = new Set(["node:process", "process", "bun"])

/** Trace static aliases within a file. Stop at unknown objects and dynamic keys. */
function create(context) {
  const { sourceCode } = context

  function sourceOf(node, seen = new Set()) {
    switch (node?.type) {
      case "ChainExpression":
      case "TSAsExpression":
      case "TSTypeAssertion":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
        return sourceOf(node.expression, seen)
      case "MemberExpression":
        return child(sourceOf(node.object, seen), keyOf(node.property, node.computed))
      case "AwaitExpression":
        if (
          node.argument.type === "ImportExpression" &&
          hostModules.has(node.argument.source.value)
        ) {
          return "host"
        }
        return
      case "CallExpression":
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          hostModules.has(node.arguments[0]?.value) &&
          !binding(sourceCode, node.callee)?.defs.length
        ) {
          return "host"
        }
        return
      case "Identifier": {
        const variable = binding(sourceCode, node)
        if (!variable?.defs.length) {
          if (node.name === "globalThis" || node.name === "global") return "global"
          return child("global", node.name)
        }
        if (seen.has(variable)) return
        seen.add(variable)
        const def = variable.defs[0]
        if (def.type === "ImportBinding" && hostModules.has(def.parent?.source?.value)) {
          if (def.node.type !== "ImportSpecifier") return "host"
          return child("host", keyOf(def.node.imported, false))
        }
        if (def.node.type !== "VariableDeclarator") return
        // Recover the path to a renamed binding, e.g. const { stdout: out } = proc.
        const path = []
        for (let part = def.name; part !== def.node.id; part = part.parent) {
          if (part.type === "Property") path.push(keyOf(part.key, part.computed))
          if (part.type === "RestElement" || part.type === "ArrayPattern") return
        }
        return path.reverse().reduce(child, sourceOf(def.node.init, seen))
      }
    }
  }

  function check(object, key, node, path = []) {
    if (!streamKeys.has(key) && !envKeys.has(key)) return
    const source = path.reduce(child, sourceOf(object))
    if ((source === "stream" && streamKeys.has(key)) || (source === "env" && envKeys.has(key))) {
      context.report({ node, message })
    }
  }

  function checkPattern(pattern, object, path = []) {
    if (pattern.type !== "ObjectPattern") return
    for (const prop of pattern.properties) {
      if (prop.type !== "Property") continue
      const key = keyOf(prop.key, prop.computed)
      check(object, key, prop.key, path)
      const value = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value
      if (value.type === "ObjectPattern") checkPattern(value, object, [...path, key])
    }
  }

  return {
    MemberExpression(node) {
      const { parent } = node
      if (
        parent.type === "AssignmentExpression" &&
        parent.left === node &&
        parent.operator === "="
      ) {
        return
      }
      if (parent.type === "UnaryExpression" && parent.operator === "delete") return
      check(node.object, keyOf(node.property, node.computed), node.property)
    },
    VariableDeclarator(node) {
      checkPattern(node.id, node.init)
    },
    AssignmentExpression(node) {
      checkPattern(node.left, node.right)
    },
    AssignmentPattern(node) {
      checkPattern(node.left, node.right)
    },
  }
}

export default {
  meta: { name: "host-boundary" },
  rules: { "no-host-display-size": { create } },
}
