import {ensure} from './config.mjs';

export function validate(schema, value, label = '参数') {
  const kind = schema.type;
  if (kind === 'object') {
    ensure(value && typeof value === 'object' && !Array.isArray(value), 'arguments', `${label}须为对象`);
    for (const field of schema.required || []) ensure(Object.hasOwn(value, field), 'arguments', `缺少 ${label}.${field}`);
    for (const field of Object.keys(value)) {
      ensure(schema.properties?.[field] || schema.additionalProperties !== false, 'arguments', `未知 ${label}.${field}`);
      if (schema.properties?.[field]) validate(schema.properties[field], value[field], `${label}.${field}`);
    }
  } else if (kind === 'array') {
    ensure(Array.isArray(value), 'arguments', `${label}须为数组`);
    value.forEach(item => validate(schema.items, item, label));
  } else if (kind === 'integer' || kind === 'number') {
    ensure(kind === 'integer' ? Number.isInteger(value) : Number.isFinite(value),
      'arguments', `${label}须为${kind}`);
    ensure(schema.minimum === undefined || value >= schema.minimum, 'arguments', `${label}不得小于 ${schema.minimum}`);
    ensure(schema.maximum === undefined || value <= schema.maximum, 'arguments', `${label}不得大于 ${schema.maximum}`);
  } else if (kind) ensure(typeof value === kind, 'arguments', `${label}须为${kind}`);
  if (schema.enum) ensure(schema.enum.includes(value), 'arguments', `${label}不在允许值中`);
}
