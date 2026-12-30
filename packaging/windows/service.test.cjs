'use strict';
// Exercise the desktop coordinator without UE, network access or profile writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {test} = require('node:test');

function fixture() {
  let now = 0;
  const ctx = vm.createContext({
    require: id => id === "node:fs" ? {accessSync() {}} : require(id), __dirname, URL, Buffer, AbortSignal, console,
    process: {env: {OPENAI_API_KEY:'test-key-1234', OPENAI_BASE_URL:'https://one.invalid/v1'}},
    global:{}, Date:{now:()=>now},
    setTimeout(fn, ms) { now += ms; queueMicrotask(fn); },
  });
  const src = fs.readFileSync(path.join(__dirname,'service.cjs'),'utf8');
  vm.runInContext(src.slice(0,src.indexOf('async function quit()')) + `
    urls = {City:'http://localhost:8765',Forest:'http://localhost:8775'};
    active = 'City';
    sim = {exitCode:null,kill(){throw Error('unexpected shutdown')}};
    persistConfig = () => {};
    global.status = () => ({busy, active});
    global.check = () => waitForFleet('Forest',['UAV_01','UAV_02'],sim);
  `,ctx);
  return ctx;
}

test('wrong scene and concurrent resets are rejected before cancellation', async () => {
  const ctx=fixture();
  assert.throws(()=>ctx.global.desktopReserveReset('Forest'));
  const lock=ctx.global.desktopReserveReset('City');
  assert.throws(()=>ctx.global.desktopReserveReset('City'));
  await assert.rejects(ctx.launch('Forest'));
  lock.release();
  assert.equal(ctx.global.status().busy,false);
});

test('occupied target video port preserves current scene',async()=>{
  const ctx=fixture();
  vm.runInContext(`
    fleetNames = () => [];
    free = async p => { if(p===41461) throw Error('occupied') };
  `,ctx);
  await assert.rejects(ctx.launch('Forest'),/occupied/);
  assert.equal(ctx.global.status().active,'City');
  assert.equal(ctx.global.status().busy,false);
});

test('fleet check fails on disconnected, missing or invalid vehicles',async()=>{
  const ctx=fixture();
  const d={name:'UAV_01',position_m:[0,0,0]};
  const other={...d,name:'UAV_02'};
  for(const state of [{connected:false,drones:[d,other]}, {connected:true,drones:[d,d]},
      {connected:true,drones:[d,{...other,position_m:null}]}]) {
    ctx.fetch=async()=>({ok:true,json:async()=>state});
    await assert.rejects(ctx.global.check(),/超时/);
  }
  ctx.fetch=async()=>({ok:true,json:async()=>({connected:true,drones:[d,other]})});
  await ctx.global.check();
});

test('key retention is restricted to the same origin and supports explicit deletion',async()=>{
  const ctx=fixture();
  async function save(host,extra={}) {
    let status;
    const req={method:'POST',socket:{localPort:8765},headers:{'x-uav-desktop':'1'},
      async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({
        baseUrl:'https://'+host+'/v2',model:'test',...extra
      }))}};
    await ctx.global.desktopApi(req,{writeHead(n){status=n},end(){}},{pathname:'/desktop/config'});
    return status;
  }
  assert.equal(await save('one.invalid'),200);
  assert.equal(ctx.process.env.OPENAI_API_KEY,'test-key-1234');
  assert.equal(await save('two.invalid'),400);
  assert.equal(ctx.process.env.OPENAI_BASE_URL,'https://one.invalid/v2');
  assert.equal(await save('two.invalid',{apiKey:'new-test-key'}),200);
  assert.equal(ctx.process.env.OPENAI_API_KEY,'new-test-key');
  assert.equal(await save('two.invalid',{clearKey:true}),200);
  assert.equal(ctx.process.env.OPENAI_API_KEY,'');
});
