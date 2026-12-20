import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker from './worker.js';
const db=new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
const DB={prepare(sql){const st=db.prepare(sql);return {bind(...a){return {first:()=>st.get(...a),run:()=>({meta:st.run(...a)}),all:()=>({results:st.all(...a)})}}}}};
const html=readFileSync(new URL('./index.html',import.meta.url));
http.createServer(async(req,res)=>{
 try{
 const u=new URL(req.url,'http://localhost');
 if(['/','/index.html'].includes(u.pathname)){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(html)}
 if(u.pathname==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('OK')}
 if(!u.pathname.startsWith('/api/')||u.pathname==='/api/progress'){res.writeHead(404);return res.end('{}')}
 let data=[],size=0;for await(const chunk of req){size+=chunk.length;if(size>120000){res.writeHead(413);return res.end('{}')}data.push(chunk)}
 const r=await worker.fetch(new Request(u,{method:req.method,body:req.method==='POST'?Buffer.concat(data):undefined}),{DB});
 res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()))
 }catch{res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Server error. Try again.'}))}
}).listen(Number(process.env.PORT||3000),'0.0.0.0');
