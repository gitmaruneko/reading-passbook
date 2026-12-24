import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cp,mkdtemp,readFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('public pages work without OAuth and link to the isolated app',async t => {
  // Run the real build in a disposable directory without changing the running developer site.
  const cwd = await mkdtemp(join(tmpdir(),'passbook-build-'));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  for (const file of ['index.html','app.js','style.css','vendor.js','ZXING-BROWSER-LICENSE.txt',
    'ZXING-LIBRARY-LICENSE.txt','scripts/build-beta.mjs','beta','assets']) {
    await cp(new URL('../'+file,import.meta.url),join(cwd,file),{recursive:true});
  }
  const client = '123456-test.apps.googleusercontent.com';
  execFileSync(process.execPath,['scripts/build-beta.mjs'],{cwd,env:{...process.env,BETA_GOOGLE_CLIENT_ID:client}});
  const out = join(cwd,'dist-beta');
  for (const [path,title] of [['/','閱讀存摺'],['/privacy/','隱私權政策'],['/terms/','服務條款'],['/app/','閱讀存摺']]) {
    const html = await readFile(join(out,path,'index.html'),'utf8');
    assert.ok(html.includes('<title>'+title));
    assert.match(html,/href="\/privacy\/"/);
    assert.match(html,/href="\/terms\/"/);
    assert.match(html,/href="\/"/);
    for (const [,asset] of html.matchAll(/(?:href|src)="(\/[^"?]*)/g)) {
      await access(join(out,asset,asset.endsWith('/') ? 'index.html' : ''));
    }
    if (path === '/app/') {
      assert.ok(html.includes(client));
      assert.match(html,/src="\/start.mjs"/);
      assert.match(html,/id="camera"/);
      for (const label of ['總資產','我的資產','孩子的資產','實體書 · 定價','電子書 · 定價','圖書館 · 定價']) {
        assert.ok(html.includes('<dt>'+label+'</dt>'),label);
      }
    } else {
      assert.match(html,/href="\/app\/"/);
      assert.doesNotMatch(html,/<script|beta-client|accounts\.google\.com\/gsi/);
    }
  }
});
