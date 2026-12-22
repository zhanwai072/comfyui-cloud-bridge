import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(__dirname, 'src');
const outDir = resolve(__dirname, 'dist');
mkdirSync(outDir, { recursive: true });

const result = await build({
  entryPoints: [resolve(srcDir, 'app.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = readFileSync(resolve(srcDir, 'styles.css'), 'utf8');
const template = readFileSync(resolve(srcDir, 'template.html'), 'utf8');

const html = template
  .replace('{{CSS}}', () => cssCode)
  .replace('{{JS}}', () => jsCode);

const outPath = resolve(outDir, 'app.html');
writeFileSync(outPath, html, 'utf8');
console.log(`Built ${outPath} (${html.length} bytes)`);
