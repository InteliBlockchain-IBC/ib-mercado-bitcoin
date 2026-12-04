import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Only this reviewed published artifact is supported. Upgrades require a new oracle/review.
const baselineHash = '11e8d0910a5079c954bc94241a6f2a87e6198d7f21d44f05dd235fc8733e8b1c';
const appliedHash = '4c7bdc5525724abdc138bdbfc190a54e5b9a6567e5ecb276a03f2045ea8507f1';
const packageRoot = join(process.cwd(), 'node_modules/@reown/appkit-wallet');
const packageJson = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const requireFromWallet = createRequire(join(packageRoot, 'package.json'));
const zodJson = JSON.parse(await readFile(requireFromWallet.resolve('zod/package.json'), 'utf8'));
if (packageJson.version !== '1.8.19' || zodJson.version !== '4.6.7') {
  throw new Error('AppKit compatibility adaptation requires appkit-wallet 1.8.19 and Zod 4.6.7.');
}
const target = join(packageRoot, 'dist/esm/src/W3mFrameSchema.js');
const source = await readFile(target, 'utf8');
const hash = createHash('sha256').update(source).digest('hex');
if (hash === appliedHash) {
  console.info('AppKit Zod4 compatibility: reviewed adaptation already applied.');
} else {
  if (hash !== baselineHash) throw new Error('Unrecognized AppKit schema: refusing compatibility adaptation.');
  // Zod3 object fields using any() were implicitly optional. Do not change array elements,
  // standalone RpcResponse, required fields, validation limits, or unrelated schemas.
  // Preserve the four published Zod3 email checks too: Zod4 otherwise widens acceptance.
  const legacyEmailDefinition = 'const zod3EmailPattern = /^(?!\\.)(?!.*\\.\\.)([A-Z0-9_+\\-\\.]*)[A-Z0-9_+\\-]@([A-Z0-9][A-Z0-9\\-]*\\.)+[A-Z]{2,}$/i;\n';
  const adapted = source
    .replace('const zError =', `${legacyEmailDefinition}const zError =`)
    .replaceAll('.email()', '.email({ pattern: zod3EmailPattern })')
    .replace('params: z.any()\n', 'params: z.any().optional()\n')
    .replace('params: z.any()\n', 'params: z.any().optional()\n')
    .replace('payload: RpcResponse }', 'payload: RpcResponse.optional() }');
  if (createHash('sha256').update(adapted).digest('hex') !== appliedHash) {
    throw new Error('Unexpected AppKit adaptation output: refusing to write.');
  }
  const temporary = `${target}.compat-${process.pid}.tmp`;
  await writeFile(temporary, adapted, { flag: 'wx' });
  await rename(temporary, target);
  console.info('AppKit Zod4 compatibility: applied reviewed optional-field and email adaptation.');
}
