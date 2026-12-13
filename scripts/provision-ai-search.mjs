// Explicit operator action only; never called from the public Worker or deployment pipeline.
import { readFile } from 'node:fs/promises';
const config = JSON.parse(await readFile(new URL('../config/ai-search-public.json', import.meta.url), 'utf8'));
const origin = 'https://cryptoinvestmentvault.com';
const expected = ["https://cryptoinvestmentvault.com/guides/durban-crypto","https://cryptoinvestmentvault.com/legal/terms","https://cryptoinvestmentvault.com/legal/risk","https://cryptoinvestmentvault.com/legal/privacy","https://cryptoinvestmentvault.com/shaka","https://cryptoinvestmentvault.com/ada","https://cryptoinvestmentvault.com/big-7","https://cryptoinvestmentvault.com/minipay"].sort();
const source = config.source_params;
const parser = source.web_crawler;
if (config.source !== origin || config.type !== 'web-crawler' || config.id !== 'civ-public-za' ||
    JSON.stringify([...source.include_items].sort()) !== JSON.stringify(expected) ||
    parser.parse_type !== 'sitemap' || parser.parse_options.use_browser_rendering !== false ||
    JSON.stringify(parser.parse_options.specific_sitemaps) !== JSON.stringify([origin + '/ai-search-sitemap.xml']) ||
    parser.parse_options.include_headers) throw new Error('Unsafe AI Search configuration');
if (!process.argv.includes('--apply')) {
  console.log(JSON.stringify(config, null, 2));
  console.log('Dry run only. Deploy public assets before using --apply.');
  process.exit(0);
}
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/i.test(account || '') || !token) throw new Error('Set CLOUDFLARE_ACCOUNT_ID and a scoped CLOUDFLARE_API_TOKEN in the environment');
const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/ai-search/namespaces/default/instances';
const sitemapResponse = await fetch(origin + '/ai-search-sitemap.xml', {redirect:'error',signal:AbortSignal.timeout(15000)});
if (!sitemapResponse.ok) throw new Error('Deploy the dedicated sitemap before provisioning');
const xml = await sitemapResponse.text();
const actual = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(x=>x[1]).sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Public sitemap differs from approved URLs');
for (const url of expected) {
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html') || response.headers.has('set-cookie')) throw new Error('Public document failed preflight: ' + url);
  await response.body?.cancel();
}
async function request(path,method='GET',body) {
  const r=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const data=await r.json();
  return {status:r.status,ok:r.ok&&data.success===true,data};
}
const existing=await request('/'+config.id);
if(existing.ok) {
  console.log('Instance already exists. No changes made. Verify its source, exact allowlist, public access settings and indexed items in Cloudflare.');
  process.exit(0);
}
if(existing.status!==404) throw new Error('Instance lookup failed: HTTP '+existing.status+'; check permissions');
const created=await request('','POST',config);
if(!created.ok) throw new Error('AI Search creation failed: HTTP '+created.status+'; inspect Cloudflare dashboard and API permissions');
console.log('Created '+config.id+'. Check indexing jobs and items in the dashboard before enabling any public search.');
