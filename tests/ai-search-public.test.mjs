import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const origin='https://cryptoinvestmentvault.com';
const expected=["/guides/durban-crypto","/legal/terms","/legal/risk","/legal/privacy","/shaka","/ada","/big-7","/minipay"].map(p=>origin+p).sort();
test('AI Search uses only approved public documents',()=>{
 const config=JSON.parse(read('config/ai-search-public.json'));
 assert.equal(config.source,origin);
 assert.equal(config.type,'web-crawler');
 assert.deepEqual([...config.source_params.include_items].sort(),expected);
 const crawler=config.source_params.web_crawler;
 assert.equal(crawler.parse_type,'sitemap');
 assert.deepEqual(crawler.parse_options.specific_sitemaps,[origin+'/ai-search-sitemap.xml']);
 assert.equal(crawler.parse_options.use_browser_rendering,false);
 assert.equal(crawler.parse_options.include_headers,undefined);
 const urls=[...read('public/ai-search-sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m=>m[1]).sort();
 assert.deepEqual(urls,expected);
 for(const url of urls)assert.match(read('public'+new URL(url).pathname+'.html'),/<main[ >]/i);
});
test('Durban guide describes current limitations and links risk information',()=>{
 const page=read('public/guides/durban-crypto.html');
 assert.match(page,/Public funding, withdrawals and live trading are not enabled/);
 assert.match(page,/capital can be lost in full/i);
 assert.match(page,/href="\/legal\/risk"/);
 assert.match(read('public/sitemap.xml'),/guides\/durban-crypto/);
 assert.match(read('public/index.html'),/href="\/guides\/durban-crypto"/);
});
test('Provision script defaults to dry run without credentials',()=>{
 const result=spawnSync(process.execPath,[new URL('../scripts/provision-ai-search.mjs',import.meta.url).pathname],{encoding:'utf8',env:{}});
 assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/Dry run only/);
});
