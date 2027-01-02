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
  for (const [path,title] of [['/','閱讀存摺'],['/about/','關於與常見問題'],['/privacy/','隱私權政策'],
    ['/terms/','服務條款'],['/app/','閱讀存摺'],['/demo/','示範書冊']]) {
    const html = await readFile(join(out,path,'index.html'),'utf8');
    assert.ok(html.includes('<title>'+title));
    assert.match(html,/href="\/privacy\/"/);
    assert.match(html,/href="\/terms\/"/);
    assert.match(html,/href="\/about\/"/);
    assert.match(html,/href="\/"/);
    for (const [,asset] of html.matchAll(/(?:href|src)="(\/[^"?#]*)/g)) {
      await access(join(out,asset,asset.endsWith('/') ? 'index.html' : ''));
    }
    if (path === '/app/' || path === '/demo/') {
      for (const label of ['書目總數','總資產','我的資產','孩子的資產','實體書','電子書','圖書館']) {
        assert.ok(html.includes('<dt>'+label+'</dt>'),label);
      }
      assert.match(html,/<span>我的資產<\/span>/);
      assert.match(html,/<span>孩子的資產<\/span>/);
      assert.match(html,/<button id="readingSettings"[^>]*role="switch" aria-checked="false"[^>]* hidden>親子模式.*?<\/button>\s*<details id="tools"/);
    }
    if (path === '/app/') {
      assert.ok(html.includes(client));
      assert.match(html,/src="\/start.mjs"/);
      assert.match(html,/id="camera"/);
      assert.match(html,/id="browserNotice"[^>]* hidden/);
      assert.match(html,/id="browserHelp" class="public-notice"/);
      assert.match(html,/免費使用/);
      assert.match(html,/舊紀錄與筆記仍留在 Google 試算表/);
      assert.match(html,/已移除書籍的筆記/);
      assert.match(html,/CSV 包含全部書目、筆記，以及個人模式隱藏的孩子紀錄/);
      assert.match(html,/href="\/demo\/"/);
    } else if (path === '/demo/') {
      assert.match(html,/src="\/start.mjs"/);
      assert.match(html,/<body[^>]* data-demo>/);
      assert.match(html,/connect-src 'none'/);
      assert.match(html,/共讀的書會分別計入/);
      assert.match(html,/試用個人模式/);
      assert.match(html,/頁首的「親子模式」開關/);
      assert.match(html,/示範資料與模式只保留在這個頁面/);
      assert.doesNotMatch(html,/beta-client|accounts\.google\.com/);
    } else {
      assert.match(html,/href="\/app\/"/);
      assert.doesNotMatch(html,/<script|beta-client|accounts\.google\.com\/gsi/);
      if (path === '/') {
        assert.match(html,/href="\/demo\/"/);
        assert.match(html,/免費使用/);
        assert.match(html,/舊紀錄與筆記仍留在 Google 試算表/);
        assert.doesNotMatch(html,/<dt>小王子<\/dt>/);
        assert.match(html,/<dt>湖濱散記<\/dt><dd>12 月 18 日讀完/);
        assert.match(html,/開啟親子模式/);
        assert.match(html,/<dt>祕密花園<\/dt><dd>尚未讀完/);
      }
    }
  }
});
