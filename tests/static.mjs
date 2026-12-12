import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export async function staticTests(stage, test, root) {
  if (!['all', 'P7', 'P8'].includes(stage)) return;
  await test('静态契约生成物与 contracts/*.schema.json 一致', () => {
    for (const script of ['scripts/generate-contract-types.mjs', 'scripts/generate-trace-types.mjs']) {
      execFileSync(process.execPath, [path.join(root, script), '--check'], {encoding: 'utf8'});
    }
  });
  await test('静态 JS语法、HTML唯一ID/资源、无外部加载、限定范围空白', () => {
    const skip = new Set(['node_modules', '.next', 'out', 'data', '.git']);
    const visit = directory => fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
      const filename = path.join(directory, entry.name);
      return entry.isDirectory() ? (skip.has(entry.name) ? [] : visit(filename)) : [filename];
    });
    const files = ['src', 'tests', 'configs', 'contracts', 'scripts']
      .flatMap(directory => visit(path.join(root, directory)));
    for (const filename of files) {
      if (/\.(mjs|js)$/.test(filename)) execFileSync(process.execPath, ['--check', filename], {encoding: 'utf8'});
      if (filename.endsWith('.json')) JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (/\.(mjs|js|css|html|json)$/.test(filename)) assert(!/[ \t]+$/m.test(fs.readFileSync(filename, 'utf8')),
        `${filename}有尾随空白`);
    }
    const installedConfig = path.join(root, 'doc_project_startup/projects.json');
    if (fs.existsSync(installedConfig)) {
      const {command, entries} = JSON.parse(fs.readFileSync(installedConfig, 'utf8')).projects.TeamHarness;
      const entry = command[command.indexOf('serve') - 1];
      const profileByEntry = new Map([
        ['frontend/cli.mjs', 'backend/config.teamharness.json'],
        ['src/interfaces/cli/main.mjs', 'configs/teamharness.json']
      ]);
      assert(profileByEntry.has(entry) && entries.includes(entry));
      assert.equal(command[command.indexOf('--file') + 1], profileByEntry.get(entry));
      assert.equal(command[command.indexOf('--db') + 1], 'backend/data/harness.sqlite');
      assert(fs.existsSync(path.join(root, 'src/interfaces/cli/main.mjs')));
      assert(fs.existsSync(path.join(root, 'configs/teamharness.json')));
    }
    const web = path.join(root, 'src/interfaces/web');
    const registry = JSON.parse(fs.readFileSync(path.join(web, 'components.json'), 'utf8'));
    assert.equal(registry.registries?.['@magicui'], 'https://magicui.design/r/{name}.json');
    const page = fs.readFileSync(path.join(web, 'app/page.tsx'), 'utf8');
    assert(page.includes('HarnessConsole'));
    const consoleSource = fs.readFileSync(path.join(web, 'components/harness/harness-console.tsx'), 'utf8');
    assert(consoleSource.includes('工作交互流'));
    assert(!consoleSource.includes('id="modal"'));
    const built = path.join(web, 'out/index.html');
    if (fs.existsSync(built)) {
      const html = fs.readFileSync(built, 'utf8');
      assert(html.includes('Agent Team'), '静态产物缺少界面标题');
      for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        assert(!/^(https?:)?\/\//.test(match[1]), '页面不加载外部资源');
      }
      // 平台探测：Windows 没有 /usr/bin/python3，只有 python 命令；两者都不可用时跳过解析断言。
      let python = process.platform === 'win32' ? 'python' : '/usr/bin/python3';
      try { execFileSync(python, ['-c', 'import html.parser'], {stdio: 'ignore'}); }
      catch { python = null; }
      if (python) {
        const result = execFileSync(python, ['-c',
        'from html.parser import HTMLParser\nimport sys\nclass Check(HTMLParser):\n def error(self, message): raise ValueError(message)\np=Check(convert_charrefs=True)\np.feed(sys.stdin.read())\np.close()\nprint("HTML parsed")'],
      {input: html, encoding: 'utf8'});
        assert(result.includes('HTML parsed'));
      }
    }
  });
}
