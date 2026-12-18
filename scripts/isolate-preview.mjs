// Runs only as part of a Vercel build. Previews have no access to live accounts.
// Never rewrite the working tree during development or a production build.
import {readFile,writeFile} from 'node:fs/promises';
export async function isolatePreview(dir, env){
 if(env.VERCEL!=='1'||env.VERCEL_ENV==='production')return;
 const index=new URL('index.html',dir);
 const html=await readFile(index,'utf8');
 if(!html.includes('<head>'))throw Error('Cabeçalho do preview não encontrado.');
 const guard='<meta http-equiv="Content-Security-Policy" content="connect-src \'self\'">';
 await writeFile(new URL('config.js',dir),'window.POKERZADA_CONFIG = {};\n');
 await writeFile(index,html.replace('<head>','<head>'+guard));
}
import {pathToFileURL} from 'node:url';
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)await isolatePreview(new URL('../dist/',import.meta.url),process.env);
