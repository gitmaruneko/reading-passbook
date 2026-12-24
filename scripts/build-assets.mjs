import {mkdir, copyFile} from 'node:fs/promises';
const root = new URL('../', import.meta.url);
await mkdir(new URL('dist/', root), {recursive:true});
await mkdir(new URL('dist/assets/', root), {recursive:true});
// Explicit allowlist: database files, credentials and backend code are never assets.
for (const file of ['index.html','app.js','style.css','vendor.js','ZXING-BROWSER-LICENSE.txt','ZXING-LIBRARY-LICENSE.txt',
                    'assets/reading-passbook-logo.webp','assets/reading-tree.webp']) {
  await copyFile(new URL(file, root), new URL('dist/' + file, root));
}
