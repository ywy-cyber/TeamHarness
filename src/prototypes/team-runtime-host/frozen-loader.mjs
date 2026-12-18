import {realpathSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {isAbsolute, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith('node:')) return result;
    if (result.url.startsWith('file:')) {
      const inside = relative(root, realpathSync(fileURLToPath(result.url)));
      if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`)) return result;
    }
    throw new Error('Pi 运行时拒绝加载制品目录外的模块');
  },
});
