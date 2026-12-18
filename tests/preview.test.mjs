import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isolatePreview} from '../scripts/isolate-preview.mjs';

test('preview bloqueia conexões remotas e produção fica intacta', async t=>{
 const tmp=await mkdtemp(join(tmpdir(),'poker-preview-'));
 const dir=pathToFileURL(tmp+sep),config=new URL('config.js',dir),index=new URL('index.html',dir);
 await writeFile(config,'mock');await writeFile(index,'<head></head>');
 t.after(async()=>{await unlink(config);await unlink(index);await rmdir(tmp);});
 await isolatePreview(dir,{VERCEL:'1',VERCEL_ENV:'production'});
 assert.equal(await readFile(config,'utf8'),'mock');
 assert.equal(await readFile(index,'utf8'),'<head></head>');
 await isolatePreview(dir,{VERCEL:'1',VERCEL_ENV:'preview'});
 assert.equal(await readFile(config,'utf8'),'window.POKERZADA_CONFIG = {};\n');
 assert.match(await readFile(index,'utf8'),/connect-src 'self'/);
});
