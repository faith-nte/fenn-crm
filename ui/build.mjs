import { build } from 'esbuild';
import { readFileSync, appendFileSync, readdirSync } from 'node:fs';
for (const [entry, output] of [
  ['studio.jsx', '../public/workflow-flow.js'],
  ['funnels.jsx', '../public/funnels.js'],
]) {
  const { metafile } = await build({
    entryPoints: [entry],
    outfile: output,
    metafile: true,
    bundle: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    legalComments: 'inline',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const packages = new Set(
    Object.keys(metafile.inputs)
      .map((file) => file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0])
      .filter(Boolean),
  );
  for (const dir of [...packages].sort()) {
    const file = readdirSync(dir).find((f) => /^licen[cs]e(\.txt|\.md)?$/i.test(f));
    if (!file) throw Error('Missing licence for ' + dir);
    const notice = readFileSync(dir + '/' + file, 'utf8').replaceAll('*/', '* /');
    appendFileSync(output, '\n/*! ' + dir.slice(13) + '\n' + notice + '\n*/\n');
  }
}
import './shell.mjs';
