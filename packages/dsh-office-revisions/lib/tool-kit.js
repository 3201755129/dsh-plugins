/**
 * Zero-dependency stand-in for @deepseek-ai/dsh-tools' defineTool.
 *
 * A locally linked bundle cannot resolve packages that ship with the dsh
 * installation (ERR_MODULE_NOT_FOUND), so this module provides the same two
 * jobs locally: compile the author parameter DSL into JSON Schema, and reject
 * arguments that violate it before execution.
 */

const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples']

function compileNode(node, path, requiredSink) {
  if (node === null || typeof node !== 'object') {
    throw new Error('tool parameter "' + path + '" must be a schema object')
  }
  if (Object.hasOwn(node, 'required') && node.required !== true) {
    throw new Error('tool parameter "' + path + '".required must be true when present')
  }
  if (node.required === true && requiredSink) requiredSink.push(path)
  const out = {}
  for (const key of ANNOTATION_KEYS) if (node[key] !== undefined) out[key] = node[key]
  if (node.type !== undefined) out.type = node.type
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) throw new Error('tool parameter "' + path + '".enum must be a non-empty array')
    out.enum = [...node.enum]
  }
  if (node.type === 'array') {
    if (node.items === undefined) throw new Error('tool parameter "' + path + '".items is required for arrays')
    out.items = compileNode(node.items, path + '[]', undefined)
  }
  if (node.properties !== undefined) {
    const required = []
    const properties = {}
    for (const [key, child] of Object.entries(node.properties)) {
      properties[key] = compileNode(child, path + '.' + key, required)
    }
    out.properties = properties
    if (required.length > 0) out.required = required
    if (node.additionalProperties !== undefined) out.additionalProperties = node.additionalProperties
  } else if (node.additionalProperties !== undefined) {
    out.additionalProperties = node.additionalProperties
  }
  return out
}

/** Compile the author-facing parameter map into one JSON Schema object. */
export function compileParameters(parameters) {
  const required = []
  const properties = {}
  for (const [key, node] of Object.entries(parameters || {})) {
    properties[key] = compileNode(node, key, required)
  }
  const schema = { type: 'object', properties, additionalProperties: false }
  if (required.length > 0) schema.required = required
  return schema
}

function typeMatches(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return true
  }
}

function validateValue(value, schema, path, violations) {
  if (schema.type !== undefined && !typeMatches(value, schema.type)) {
    violations.push(path + ' must be ' + schema.type)
    return
  }
  if (schema.enum !== undefined && !schema.enum.some((item) => item === value)) {
    violations.push(path + ' must be one of ' + schema.enum.join(' | '))
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => validateValue(item, schema.items, path + '[' + index + ']', violations))
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && schema.properties !== undefined) {
    for (const key of schema.required || []) {
      if (value[key] === undefined) violations.push(path + '.' + key + ' is required')
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      if (value[key] !== undefined) validateValue(value[key], child, path + '.' + key, violations)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) violations.push(path + '.' + key + ' is not a known parameter')
      }
    }
  }
}

/**
 * Build a registerable tool definition from the author form:
 * { name, description, parameters (DSL), output, execute, presentCall? }
 */
export function defineTool(definition) {
  if (definition.output === undefined || typeof definition.output.render !== 'function' || definition.output.schema === undefined) {
    throw new Error('tool "' + definition.name + '" must declare output { schema, render }')
  }
  const parameters = compileParameters(definition.parameters)
  const userExecute = definition.execute
  return {
    ...definition,
    parameters,
    async execute(args, exec) {
      const violations = []
      validateValue(args, parameters, 'arguments', violations)
      if (violations.length > 0) throw new Error('invalid arguments for "' + definition.name + '": ' + violations.join('; '))
      return userExecute(args, exec)
    },
  }
}
