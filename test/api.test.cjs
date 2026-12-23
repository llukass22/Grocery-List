'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const {createServer} = require('../app.cjs');
const env = {SHARED_PASSWORD:'a-private-household-password',SESSION_SECRET:'test-session-secret-with-at-least-32-characters',APP_ORIGIN:'http://localhost:5187'};
function request(server, method, pathname, data, cookie, origin = env.APP_ORIGIN, headers = {}) {
  return new Promise((resolve,reject) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const req = http.request({host:'127.0.0.1',port:server.address().port,path:pathname,method,headers:{...(body ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:{}),...(cookie?{Cookie:cookie}:{}),...(origin?{Origin:origin}:{}),...headers}}, res => {
      let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:res.headers['content-type']?.includes('json')?JSON.parse(text):text}));
    });req.on('error',reject);req.end(body);
  });
}
function memoryStore() {
  const lists = new Map([[1,new Map()],[2,new Map()]]);
  const read = async (listId=1) => [...lists.get(listId).values()].map(i=>({...i}));
  return {
    read,
    add:async(batch,listId=1)=>{const items=lists.get(listId);for(const i of batch)if(!items.has(i.id))items.set(i.id,{...i});return read(listId);},
    update:async(id,changes,listId=1)=>{const items=lists.get(listId);if(!items.has(id))throw Object.assign(new Error('Item no longer exists.'),{status:404});Object.assign(items.get(id),changes);return read(listId);},
    remove:async(id,listId=1)=>{lists.get(listId).delete(id);return read(listId);},
    clear:async(listId=1)=>{const items=lists.get(listId);if([...items.values()].some(i=>!i.done))throw Object.assign(new Error('Check off every item before clearing the list.'),{status:409});items.clear();return [];}
  };
}
async function fixture(t,store=memoryStore(),config=env) {
  const server=createServer(store,config);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));return server;
}
async function login(server,password=env.SHARED_PASSWORD){const result=await request(server,'POST','/api/session',{password});assert.equal(result.status,200);return result.headers['set-cookie'][0].split(';')[0];}

test('PWA assets are public with correct content types; persistent session status does not expose the cookie',async t=>{
  const server=await fixture(t);
  for(const [asset,type] of [['/manifest.webmanifest','application/manifest+json'],['/sw.js','text/javascript'],['/icon-192.png','image/png'],['/icon-512.png','image/png'],['/apple-touch-icon.png','image/png']]){
    const result=await request(server,'GET',asset);assert.equal(result.status,200);assert.ok(result.headers['content-type'].startsWith(type));assert.equal(result.headers['cache-control'],'no-cache');
  }
  const manifest=(await request(server,'GET','/manifest.webmanifest')).body;
  assert.equal(manifest.display,'standalone');assert.equal(manifest.start_url,'/');
  assert.equal((await request(server,'GET','/offline.js')).status,404);
  const cookie=await login(server);
  const session=await request(server,'GET','/api/session',undefined,cookie);
  assert.deepEqual(session.body,{authenticated:true,expiresAt:null,list:'household'});
  assert.equal(session.headers['cache-control'],'no-store');
  assert.deepEqual((await request(server,'GET','/api/session')).body,{authenticated:false,expiresAt:null,list:null});
});

test('sessions have no fixed timeout, renew their browser cookie, and survive server restarts',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const server=await fixture(t);
  const result=await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD});
  assert.deepEqual(result.body,{authenticated:true,expiresAt:null,list:'household'});
  assert.match(result.headers['set-cookie'][0],/; Max-Age=31536000(?:;|$)/);
  const cookie=result.headers['set-cookie'][0].split(';')[0];
  now+=30*24*60*60*1000;
  const items=await request(server,'GET','/api/items',undefined,cookie);
  assert.equal(items.status,200);
  assert.equal(items.headers['set-cookie'][0],result.headers['set-cookie'][0]);
  now+=2*365*24*60*60*1000;
  const restarted=await fixture(t);
  assert.deepEqual((await request(restarted,'GET','/api/session',undefined,cookie)).body,{authenticated:true,expiresAt:null,list:'household'});
  for(const config of [{...env,SHARED_PASSWORD:env.SHARED_PASSWORD+'-changed'},{...env,SESSION_SECRET:env.SESSION_SECRET+'-changed'}]){
    const changed=await fixture(t,memoryStore(),config);
    assert.equal((await request(changed,'GET','/api/items',undefined,cookie)).status,401);
  }
});

test('valid seven-day sessions upgrade automatically; expired or malformed tokens are rejected',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const server=await fixture(t);
  const key=crypto.createHmac('sha256',env.SESSION_SECRET).update(env.SHARED_PASSWORD).digest();
  const legacyCookie=expires=>`basket_session=${expires}.${crypto.createHmac('sha256',key).update(String(expires)).digest('hex')}`;
  const old=legacyCookie(now+24*60*60*1000);
  const session=await request(server,'GET','/api/session',undefined,old);
  assert.deepEqual(session.body,{authenticated:true,expiresAt:null,list:'household'});
  const upgraded=session.headers['set-cookie'][0].split(';')[0];
  assert.match(upgraded,/^basket_session=persistent-[a-f0-9]{64}\.[a-f0-9]{64}$/);
  const fromItems=await request(server,'GET','/api/items',undefined,old);
  assert.equal(fromItems.status,200);assert.match(fromItems.headers['set-cookie'][0],/^basket_session=persistent-/);
  now+=8*24*60*60*1000;
  assert.equal((await request(server,'GET','/api/items',undefined,upgraded)).status,200);
  for(const invalid of [old,legacyCookie(now),upgraded+'.extra',upgraded+'0','basket_session=persistent-unsigned']){
    const result=await request(server,'GET','/api/items',undefined,invalid);
    assert.equal(result.status,401);assert.equal(result.headers['set-cookie'],undefined);
  }
});

test('private list: auth, cookie tampering, CSRF, secret-file isolation',async t=>{
  const server=await fixture(t);
  assert.equal((await request(server,'GET','/api/items')).status,401);
  assert.equal((await request(server,'POST','/api/session',{password:'wrong'})).status,401);
  const cookie=await login(server);
  assert.match((await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD})).headers['set-cookie'][0],/HttpOnly; SameSite=Strict/);
  assert.equal((await request(server,'GET','/api/items',undefined,cookie+'0')).status,401);
  assert.equal((await request(server,'POST','/api/items',{items:[]},cookie,'https://other.example')).status,403);
  assert.equal((await request(server,'DELETE','/api/items',undefined,cookie,null)).status,403);
  for(const pathname of ['/.env','/server.cjs','/schema.sql','/%2e%2e/package.json'])assert.equal((await request(server,'GET',pathname)).status,404);
  assert.equal((await request(server,'GET','/')).status,200);
  assert.equal((await request(server,'DELETE','/api/session',undefined,cookie,'https://other.example')).status,403);
  const logout=await request(server,'DELETE','/api/session',undefined,cookie);
  assert.equal(logout.status,200);
  assert.deepEqual(logout.body,{authenticated:false,expiresAt:null,list:null});
  assert.equal(logout.headers['set-cookie'][0],'basket_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  assert.equal((await request(server,'GET','/api/session',undefined,'basket_session=')).body.authenticated,false);
  assert.equal((await request(server,'GET','/api/items',undefined,'basket_session=')).status,401);
  assert.equal((await request(server,'GET','/api/items',undefined,await login(server))).status,200);
});

test('two devices share item operations; retries do not duplicate imported items',async t=>{
  const server=await fixture(t), a=await login(server), b=await login(server);
  const milk={id:'milk-id',name:'Milk',quantity:1,done:false};
  assert.equal((await request(server,'POST','/api/items',{items:[milk]},a)).status,200);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,b)).body.items,[milk]);
  await Promise.all([request(server,'PATCH','/api/items/milk-id',{quantity:3},a),request(server,'PATCH','/api/items/milk-id',{done:true},b)]);
  const expected={...milk,quantity:3,done:true};
  assert.deepEqual((await request(server,'GET','/api/items',undefined,a)).body.items,[expected]);
  await request(server,'POST','/api/items',{items:[milk]},b);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,a)).body.items,[expected]);
  assert.equal((await request(server,'DELETE','/api/items',undefined,a)).status,200);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,b)).body.items,[]);
});

test('demo visitors share their own list and cannot read or modify household items',async t=>{
  const server=await fixture(t), household=await login(server), demo=await login(server,'password'), visitor=await login(server,'password');
  assert.deepEqual((await request(server,'GET','/api/session',undefined,demo)).body,{authenticated:true,expiresAt:null,list:'demo'});
  const privateItem={id:'private',name:'Household milk',quantity:1,done:false};
  const demoItem={...privateItem,name:'Demo apples'};
  await request(server,'POST','/api/items',{items:[privateItem]},household);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,demo)).body.items,[]);
  assert.equal((await request(server,'PATCH','/api/items/private',{done:true},demo)).status,404);
  assert.deepEqual((await request(server,'DELETE','/api/items/private',undefined,demo)).body.items,[]);
  assert.equal((await request(server,'GET','/api/items',undefined,demo,env.APP_ORIGIN,{'X-Basket-List':'household'})).status,401);
  assert.equal((await request(server,'GET','/api/items',undefined,demo.replace('demo-','persistent-'))).status,401);
  assert.deepEqual((await request(server,'POST','/api/items',{items:[demoItem],listId:1},demo)).body.items,[demoItem]);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,visitor)).body.items,[demoItem]);
  assert.equal((await request(server,'DELETE','/api/items',undefined,demo)).status,409);
  assert.equal((await request(server,'PATCH','/api/items/private',{done:true},visitor)).status,200);
  assert.equal((await request(server,'DELETE','/api/items',undefined,demo)).status,200);
  assert.deepEqual((await request(server,'GET','/api/items',undefined,household)).body.items,[privateItem]);
  assert.equal((await request(server,'DELETE','/api/items',undefined,household,env.APP_ORIGIN,{'X-Basket-List':'demo'})).status,401);
});

test('public login page displays the configured demo password and keeps the household password private',async t=>{
  const server=await fixture(t,memoryStore(),{...env,DEMO_PASSWORD:'demo<&>'});
  const page=await request(server,'GET','/');
  assert.equal(page.status,200);
  assert.ok(page.body.includes('<code id="demo-password">demo&lt;&amp;&gt;</code>'));
  assert.equal(page.body.includes(env.SHARED_PASSWORD),false);
});

test('validation, stale edits and clear protection',async t=>{
  const server=await fixture(t),cookie=await login(server);
  for(const items of [[],[{id:'x',name:'Milk',quantity:11,done:false}],[{id:'x',name:' ',quantity:1,done:false}],[{id:'x',name:'Milk',quantity:1,done:'yes'}]])assert.equal((await request(server,'POST','/api/items',{items},cookie)).status,400);
  await request(server,'POST','/api/items',{items:[{id:'x',name:'Milk',quantity:1,done:false}]},cookie);
  assert.equal((await request(server,'DELETE','/api/items',undefined,cookie)).status,409);
  assert.equal((await request(server,'PATCH','/api/items/x',{name:'injected'},cookie)).status,400);
  assert.equal((await request(server,'PATCH','/api/items/x',{quantity:0},cookie)).status,400);
  await request(server,'DELETE','/api/items/x',undefined,cookie);
  assert.equal((await request(server,'PATCH','/api/items/x',{done:true},cookie)).status,404);
});

test('database errors do not disclose connection details',async t=>{
  const store=memoryStore();store.read=async()=>{throw new Error('secret db password');};
  const server=await fixture(t,store),cookie=await login(server);
  const result=await request(server,'GET','/api/items',undefined,cookie);
  assert.equal(result.status,503);assert.equal(JSON.stringify(result.body).includes('secret'),false);
});

test('HTTPS sessions use secure cookies and production rejects HTTP',async t=>{
  assert.throws(()=>createServer(memoryStore(),{...env,NODE_ENV:'production'}),/HTTPS/);
  const config={...env,APP_ORIGIN:'https://basket.example',NODE_ENV:'production'};
  const server=await fixture(t,memoryStore(),config);
  const result=await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD},undefined,config.APP_ORIGIN);
  assert.match(result.headers['set-cookie'][0],/; Secure/);
  const logout=await request(server,'DELETE','/api/session',undefined,result.headers['set-cookie'][0].split(';')[0],config.APP_ORIGIN);
  assert.match(logout.headers['set-cookie'][0],/; Max-Age=0; Secure/);
});

test('login attempts are limited',async t=>{
  const server=await fixture(t);
  for(let i=0;i<30;i++)assert.equal((await request(server,'POST','/api/session',{password:'wrong'})).status,401);
  assert.equal((await request(server,'POST','/api/session',{password:'wrong'})).status,429);
});

test('explicit additional origins work while other hosts and ports are rejected',async t=>{
  const localOrigin='http://192.0.2.1:5191';
  const server=await fixture(t,memoryStore(),{...env,APP_ALLOWED_ORIGINS:localOrigin+',http://localhost:5191'});
  const result=await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD},undefined,localOrigin);
  assert.equal(result.status,200);
  const cookie=result.headers['set-cookie'][0].split(';')[0];
  assert.equal((await request(server,'POST','/api/items',{items:[{id:'lan-item',name:'Milk',quantity:1,done:false}]},cookie,localOrigin)).status,200);
  assert.equal((await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD},undefined,'http://192.0.2.2:5191')).status,403);
  assert.equal((await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD},undefined,'http://192.0.2.1:5192')).status,403);
  assert.equal((await request(server,'POST','/api/session',{password:env.SHARED_PASSWORD},undefined,'null')).status,403);
  assert.throws(()=>createServer(memoryStore(),{...env,APP_ORIGIN:'https://basket.example',NODE_ENV:'production',APP_ALLOWED_ORIGINS:localOrigin}),/HTTPS/);
});
