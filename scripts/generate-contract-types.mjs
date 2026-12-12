// 契约单一来源：contracts/*.schema.json → src/interfaces/web/lib/contracts.generated.ts
// 与 generate-trace-types.mjs 同一模式：纯标准库、支持 --check。
import {readFileSync, writeFileSync} from 'node:fs';

const FILES = ['agent', 'session', 'member'];
const destination = new URL('../src/interfaces/web/lib/contracts.generated.ts', import.meta.url);
const pascal = name => name.charAt(0).toUpperCase() + name.slice(1);

function typeOf(node, context) {
  if (node.$ref === '#') return context.root;
  if (node.$ref?.startsWith('#/$defs/')) return context.defName(node.$ref.slice('#/$defs/'.length));
  if (node.$ref) throw new Error(`Unsupported $ref: ${node.$ref}`);
  if (node.enum) return node.enum.map(value => JSON.stringify(value)).join(' | ');
  if (node.anyOf) return node.anyOf.map(branch => typeOf(branch, context)).join(' | ');
  if (Array.isArray(node.type)) return [...new Set(node.type.map(type => typeOf({...node, type}, context)))]
    .join(' | ');
  if (node.type === 'array') return `Array<${typeOf(node.items, context)}>`;
  if (node.type === 'object') return 'Record<string, unknown>';
  if (node.type === 'integer' || node.type === 'number') return 'number';
  if (node.type === 'string') return 'string';
  if (node.type === 'boolean') return 'boolean';
  if (node.type === 'null') return 'null';
  throw new Error(`Unsupported schema node: ${JSON.stringify(node)}`);
}

function definition(name, node, context) {
  const required = new Set(node.required ?? []);
  const fields = Object.entries(node.properties ?? {}).map(([key, field]) =>
    `  ${key}${required.has(key) ? '' : '?'}: ${typeOf(field, context)};`);
  return `export interface ${name} {\n${fields.join('\n')}\n}`;
}

const blocks = [
  '// 由 scripts/generate-contract-types.mjs 从 contracts/*.schema.json 生成，请勿手改。',
  '// 修改契约请改 schema 后运行：node scripts/generate-contract-types.mjs',
];

for (const file of FILES) {
  const schema = JSON.parse(readFileSync(new URL(`../contracts/${file}.schema.json`, import.meta.url), 'utf8'));
  const prefix = pascal(file);
  const context = {root: schema.title, defName: key => `${prefix}${pascal(key)}`};
  blocks.push(definition(schema.title, schema, context));
  for (const [key, node] of Object.entries(schema.$defs ?? {})) {
    blocks.push(definition(context.defName(key), node, context));
  }
}

const output = `${blocks.join('\n\n')}\n`;
if (process.argv.includes('--check')) {
  const normalize = text => text.replace(/\r\n/g, '\n');
  if (normalize(readFileSync(destination, 'utf8')) !== normalize(output)) throw new Error('Contract types are out of date');
} else {
  writeFileSync(destination, output);
  console.log(`generated ${output.split('\n').length - 1} lines -> src/interfaces/web/lib/contracts.generated.ts`);
}
