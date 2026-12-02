import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { downloadPublicParameters, readPublicParameters, sha256 } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { readParameterManifest } from '../lib/artifacts.mjs';

try {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--cache' || !args[1]) throw new Error('USAGE: prepare --cache DIRECTORY');
  const cache = resolve(args[1]);
  const manifest = readParameterManifest();
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  if (readdirSync(cache).length > 0) {
    readPublicParameters(cache, manifest);
    console.log('Pinned public parameters already prepared.');
  } else {
    const parameters = await downloadPublicParameters();
    for (const file of manifest.files) {
      const bytes = parameters[file.name];
      if (bytes?.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error('UNTRUSTED_PUBLIC_PARAMETERS');
    }
    for (const file of manifest.files) writeFileSync(join(cache, file.name), parameters[file.name], { flag: 'wx', mode: 0o600 });
    writeFileSync(join(cache, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    readPublicParameters(cache, manifest);
    console.log('Public parameters downloaded and checked against the release pins. Verification never downloads parameters.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message.split(':')[0] : 'PARAMETER_PREPARATION_FAILED');
  process.exitCode = 2;
}
