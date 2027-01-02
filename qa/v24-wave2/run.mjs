import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withServer } from '../v24-wave1/run.mjs';

const read = name => fs.readFileSync(new URL('../../preview/' + name, import.meta.url), 'utf8');
const html = read('index.html');
const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
const root = css.match(/:root\s*\{([^}]*)\}/)[1];
const vars = new Map([...root.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1],m[2]]));
assert.doesNotMatch(css, /^(null|undefined)$/m);
assert.equal(vars.get('--hint'), '#929DAD');
assert.equal(vars.get('--secondary'), '#98A1AE');
assert.equal(vars.get('--canvas'), 'var(--bg)');
assert.equal(vars.get('--hit'), '44px');
for(let i=1;i<=10;i++)assert.equal(vars.get('--sp-'+i), i*4+'px');
const sizes = [...vars].filter(([key])=>key.startsWith('--text-')).map(([,v])=>v);
assert.deepEqual(sizes,['0.75rem','0.8125rem','0.875rem','1rem','1.0625rem','1.125rem','1.5rem','2rem']);
assert.doesNotMatch(html,/font-size:\s*[\d.]+px|font-weight:\s*(?:650|750)/);
assert.doesNotMatch(css,/color:\s*(?:#6D7684|var\(--graphic-muted\))/i);
assert.match(css,/:focus-visible\{outline:2px solid #F4F6F8!important;outline-offset:3px/);
assert.match(css,/\.num\{font-variant-numeric:tabular-nums/);
assert.match(css,/\.setChip\.isCurrent\{animation:currentSet 150ms/);
assert.match(css,/@media\(prefers-reduced-motion:reduce\)[^{]*\{\s*\*,\*::before,\*::after\{animation:none!important/);
assert.match(html,/duration:140/);
assert.match(html,/vibrate\?\.\(35\)/);
const dialogs=[...html.matchAll(/<dialog\b([^>]+)>/g)];
assert.ok(dialogs.length>=2);
for(const [,attrs] of dialogs){
 const title=attrs.match(/aria-labelledby="([^"]+)"/)?.[1];
 assert.ok(title&&html.includes('<h2 id="'+title+'">'),attrs);
}
assert.equal(html.match(/class="sheetHandle"/g)?.length,1);
assert.match(html,/id="trendExerciseList" role="group"/);
assert.match(html,/role="tab" class="planSegBtn/);
assert.match(html,/aria-current="page"/);
assert.match(html,/class="feelPill [^>]+aria-pressed/);
assert.doesNotMatch(html,/<button[^>]*>[^<\n]*[←‹›⌄✎○●▲]/);
assert.equal(vars.get('--r-sm'),'10px');
assert.equal(vars.get('--r-md'),'16px');
assert.equal(vars.get('--r-lg'),'22px');
assert.equal(vars.get('--r-pill'),'999px');
assert.ok(html.match(/\btoast\(/g).length<=79);
assert.match(read('sw.js'),/fitness-log-v27/);

await withServer(async base=>{
 const res=await fetch(base+'/preview/index.html?preview=private&mobile=1');
 assert.ok(res.ok);
 assert.ok((await res.text()).replaceAll('\r\n','\n').includes(css.replaceAll('\r\n','\n')));
});
console.log('PASS Wave 2 typography, contrast tokens, focus, dialogs, controls, motion and isolated server');
