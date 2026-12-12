import {readFileSync, writeFileSync} from 'node:fs';

const schema = JSON.parse(readFileSync(new URL('../contracts/trace.schema.json', import.meta.url), 'utf8'));
const destination = new URL('../src/interfaces/web/lib/trace-protocol.generated.ts', import.meta.url);

function typeOf(node) {
  if (node.$ref === '#/$defs/event') return 'TraceEvent';
  if (node.enum) return node.enum.map(value => JSON.stringify(value)).join(' | ');
  if (Array.isArray(node.type)) return node.type.map(type => typeOf({type})).join(' | ');
  if (node.type === 'array') return `Array<${typeOf(node.items)}>`;
  if (node.type === 'integer') return 'number';
  if (['string', 'number', 'boolean', 'null'].includes(node.type)) return node.type;
  throw new Error(`Unsupported schema type: ${JSON.stringify(node)}`);
}

function definition(name, node) {
  const fields = Object.entries(node.properties).map(([key, field]) =>
    `  ${key}${node.required.includes(key) ? '' : '?'}: ${typeOf(field)};`);
  return `export interface ${name} {\n${fields.join('\n')}\n}`;
}

const output = [definition('TraceEvent', schema.$defs.event), definition('ConversationTrace', schema)].join('\n\n') + '\n';
if (process.argv.includes('--check')) {
  const normalize = text => text.replace(/\r\n/g, '\n');
  if (normalize(readFileSync(destination, 'utf8')) !== normalize(output)) throw new Error('Trace protocol types are out of date');
} else {
  writeFileSync(destination, output);
}
