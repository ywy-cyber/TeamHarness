import {redact} from '../../infrastructure/config.mjs';

// Catalog is metadata only. The host rechecks the dispatch's actor on every load.
export function skillTool(catalog, load) {
  if (!catalog.length) return null;
  const names = catalog.map(item => item.name);
  return {
    name: 'skill', label: 'Skill',
    description: `任务匹配时先按名称加载技能说明。技能不授予额外工具或文件权限。\n${redact(JSON.stringify(catalog))}`,
    parameters: {type: 'object', properties: {name: {type: 'string', enum: names}},
      required: ['name'], additionalProperties: false},
    async execute(_callId, args) {
      if (!names.includes(args?.name) || Object.keys(args).length !== 1) throw new Error('tool_permission');
      const text = await load(args.name);
      if (typeof text !== 'string') throw new Error('tool_permission');
      return {content: [{type: 'text', text: redact(text)}], details: {ok: true, name: args.name}};
    },
  };
}
