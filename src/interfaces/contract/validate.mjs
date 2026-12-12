// L1 契约校验：用 contracts/*.schema.json 做运行时校验，替代散落的字段 ensure。
// 纯标准库、无第三方依赖；只实现本项目契约用到的 JSON Schema 子集。
import {readFileSync} from 'node:fs';

const cache = new Map();

export function loadContract(name) {
  if (!cache.has(name)) {
    const schema = JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), 'utf8'));
    cache.set(name, schema);
  }
  return cache.get(name);
}

function typeMatches(type, value) {
  switch (type) {
    case 'null': return value === null;
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    default: return false;
  }
}

function resolve(node, root, path) {
  if (node.$ref === '#') return root;
  if (node.$ref?.startsWith('#/$defs/')) {
    const name = node.$ref.slice('#/$defs/'.length);
    const target = root.$defs?.[name];
    if (!target) throw new Error(`契约引用不存在: ${path} -> ${node.$ref}`);
    return target;
  }
  if (node.$ref) throw new Error(`不支持的契约引用: ${path} -> ${node.$ref}`);
  return node;
}

function walk(node, root, value, path, errors) {
  const schema = resolve(node, root, path);
  if (schema.anyOf) {
    const branchErrors = schema.anyOf.map(branch => {
      const collected = [];
      walk(branch, root, value, path, collected);
      return collected;
    });
    if (!branchErrors.some(collected => collected.length === 0)) {
      errors.push(`${path}: 不匹配 anyOf 的任何一个分支`);
    }
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: 必须是 ${schema.enum.map(item => JSON.stringify(item)).join(' | ')}`);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => typeMatches(type, value))) {
      errors.push(`${path}: 类型应为 ${types.join(' | ')}，实际 ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`);
      return;
    }
  }
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path}: 不匹配 ${schema.pattern}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: 长度小于 ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: 长度大于 ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: 小于 ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: 大于 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.uniqueItems) {
      const seen = new Set(value.map(item => JSON.stringify(item)));
      if (seen.size !== value.length) errors.push(`${path}: 数组元素不得重复`);
    }
    if (schema.items) value.forEach((item, index) => walk(schema.items, root, item, `${path}[${index}]`, errors));
  }
  if (typeMatches('object', value) && schema.properties) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: 缺少必填字段`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties, key)) walk(schema.properties[key], root, child, `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}: 不允许的字段`);
    }
  }
}

/** 返回 {ok, errors}；errors 为 ['$.path: 原因'] 形式。 */
export function validateContract(name, value) {
  const root = loadContract(name);
  const errors = [];
  walk(root, root, value, '$', errors);
  return {ok: errors.length === 0, errors};
}

/** 常用便捷入口：不合格直接抛 HarnessError（由调用方决定错误码）。 */
export function assertContract(name, value, code, fail) {
  const result = validateContract(name, value);
  if (!result.ok) fail(code, `${name} 契约不匹配: ${result.errors.slice(0, 3).join('; ')}`);
  return value;
}
