import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function rustBinaries(crates, prebuiltDirectory) {
  const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'tmp/test-rust-target');
  if (!prebuiltDirectory) {
    const cargo = process.env.CARGO ?? join(homedir(), '.cargo', 'bin', 'cargo');
    for (const crate of crates) {
      execFileSync(cargo, ['build', '--locked', '--manifest-path',
        join(root, 'src', 'prototypes', crate, 'Cargo.toml'), '--target-dir', target],
      {cwd: root, timeout: 180_000});
    }
  }
  const directory = prebuiltDirectory ?? join(target, 'debug');
  return crate => join(directory, `teamharness-${crate}${process.platform === 'win32' ? '.exe' : ''}`);
}
