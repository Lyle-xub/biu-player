const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {createVideoCloudSync}=require('../video-cloud-sync');
const {descriptor,parseDescriptor,createBiliVideoApi}=require('../cloud-video-bili');
const {normalize}=require('../renderer/library-sync');
const lib=ids=>({version:1,likes:ids.map(i=>({bvid:'BV'+i,title:'Song '+i})),playlists:[]});
function backend(){
  let archive=null, ready=true, count=0, edits=0;const data=new Map();
  return {
    data,get archive(){return archive;},get count(){return count;},get edits(){return edits;},set ready(v){ready=v;},
    api:{list:async()=>archive?[structuredClone(archive)]:[],streams:async()=>{if(!ready)throw Error('review');return {'360p':{url:'https://cdn.bilivideo.com/a',height:360},'480p':{url:'https://cdn.bilivideo.com/b',height:480}};},
      submit:async({meta,existing})=>{if(existing)edits++;else count++;const part={...meta,filename:'file'+meta.sequence};const parts=[part,...(archive?.meta.parts || []).filter(p=>p.slot!==meta.slot)];archive={bvid:'BVshared',aid:123,meta:{...meta,parts},desc:'signed'};return structuredClone(archive);}},
    runtime:{ensure:async()=>{},run:async(req,signal,event)=>{if(signal.aborted)throw Error('aborted');if(req.operation==='encode'){const id=crypto.randomBytes(16).toString('hex');data.set(id,req.library);return {snapshotId:id};}fs.mkdirSync(path.dirname(req.output),{recursive:true});fs.writeFileSync(req.output,JSON.stringify(data.get(req.snapshotId)));event({type:'symbol',symbols:7,needed:7});return {passed:true};}}
  };
}
function device(t,b,initial=lib([1]),syncDiscovery=true,waitForForeground=()=>{},now=Date.now,options={}) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'biu-cloud-'));let library=normalize(initial),account='123';
  const service=createVideoCloudSync({now,syncDiscovery,waitForForeground,directory,api:b.api,runtime:b.runtime,auth:async()=>({isLogin:true,mid:account}),readLibrary:()=>library,writeLibrary:(_,value)=>{library=value;},protect:s=>'protected:'+s,unprotect:s=>s.slice(10),...options});
  t.after(()=>{service.stop();fs.rmSync(directory,{recursive:true,force:true});});
  return {service,directory,get library(){return library;},set library(v){library=normalize(v);},set account(v){account=v;}};
}
test('desktop cloud restore runs normalization in a worker and does not overwrite intervening library edits', async t => {
  const b = backend(), source = device(t, b);
  await source.service.setAccount('123'); await source.service.configure({ enabled: true }); await source.service.run();
  const worker = require('../renderer/desktop-sync-worker').createDesktopSyncCompute();
  let merges = 0;
  const receiver = device(t, b, lib([2]), false, undefined, Date.now, { stableLibrary: true,
    compute: async (operation, ...args) => {
      const result = await worker(operation, ...args);
      if (operation === 'libraryReconcile' && ++merges === 1) receiver.library = lib([2, 3]);
      return result;
    },
  });
  await receiver.service.setAccount('123'); await receiver.service.importRecovery(source.service.exportRecovery());
  await receiver.service.run(true);
  assert.equal(merges, 2);
  assert.deepEqual(receiver.library.likes.map(track => track.bvid), ['BV2', 'BV3', 'BV1']);
  assert.ok(receiver.service.status().lastSync > 0);
});
test('worker read failures preserve cloud configuration and allow retry without claiming corruption', async t => {
  const b = backend(), a = device(t, b);
  await a.service.setAccount('123');
  await a.service.configure({ enabled: true });
  a.service.stop();
  const file = path.join(a.directory, '123/state.json'), original = fs.readFileSync(file, 'utf8');
  let fail = true;
  const { createVideoCloudSync } = require('../renderer/video-cloud-sync-core')({ fs, path, crypto, Buffer,
    compute: async (operation, value) => { assert.equal(operation, 'parse');
      if (fail) throw TypeError('undefined is not a function'); return JSON.parse(value); },
  });
  const service = createVideoCloudSync({ directory: a.directory });
  t.after(() => service.stop());
  await assert.rejects(service.setAccount('123'), /配置读取失败/);
  assert.equal(service.status().error.includes('配置损坏'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fail = false;
  await service.setAccount('123'); service.stop();
  assert.equal(service.status().hasKey, true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await service.setAccount('');
  for (const raw of ['{broken', 'null', '{}']) {
    fs.writeFileSync(file, raw);
    await assert.rejects(service.setAccount('123'), /配置损坏/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});
test('default off; intervals persist; import shares one BV, next writes edit and retain two parts',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');assert.equal(a.service.status().enabled,false);
  await a.service.configure({enabled:true,intervalHours:24});await a.service.run();assert.equal(b.count,1);
  const c=device(t,b,lib([2]));await c.service.setAccount('123');await c.service.importRecovery(a.service.exportRecovery());
  assert.equal(c.service.status().enabled,false);assert.equal(c.service.status().bvid,'BVshared');await c.service.configure({enabled:true});await c.service.run();
  assert.equal(b.count,1);assert.equal(b.edits,1);assert.equal(b.archive.meta.parts.length,2);
  assert.deepEqual(c.library.likes.map(x=>x.bvid),['BV2','BV1']);
  a.library=lib([1,3]);await a.service.run();assert.equal(b.count,1);assert.equal(b.edits,2);assert.equal(b.archive.meta.parts.length,2);
  assert.deepEqual(new Set(a.library.likes.map(x=>x.bvid)),new Set(['BV1','BV2','BV3']));
  await a.service.configure({enabled:false});await assert.rejects(a.service.run(),/未开启/);
  const disk=JSON.parse(fs.readFileSync(path.join(a.directory,'123/state.json')));assert.equal(disk.intervalHours,24);assert.equal(disk.enabled,false);
});
test('pending verification survives restart and never resubmits',async t=>{
  const b=backend(),a=device(t,b);b.ready=false;await a.service.setAccount('123');await a.service.configure({enabled:true});await a.service.run();
  assert.equal(a.service.status().pending,true);assert.equal(a.service.status().lastSync,0);await a.service.run();assert.equal(b.count,1);
  await a.service.setAccount('');await a.service.setAccount('123');b.ready=true;await a.service.run();
  assert.equal(b.count,1);assert.equal(a.service.status().pending,false);assert.ok(a.service.status().lastSync);
});
test('pending verification publishes its retry deadline and resumes at that deadline after restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = backend(); b.ready = false;
  let clock = Date.UTC(2026, 10, 9);
  const a = device(t, b, lib([1]), true, () => {}, () => clock);
  await a.service.setAccount('123'); await a.service.configure({ enabled: true }); await a.service.run();
  const first = a.service.status().nextRun;
  assert.equal(first, clock + 45000);
  clock += 5000; t.mock.timers.tick(5000); await a.service.run();
  const deadline = a.service.status().nextRun;
  assert.equal(deadline, first + 5000, 'another unsuccessful verification schedules a new retry');
  await a.service.configure({ intervalHours: 6 });
  assert.equal(a.service.status().nextRun, deadline, 'regular interval changes must preserve a verification retry');
  clock += 20000; t.mock.timers.tick(20000);
  await a.service.setAccount(''); await a.service.setAccount('123');
  assert.equal(a.service.status().nextRun, deadline);
  b.ready = true;
  clock += 24999; t.mock.timers.tick(24999);
  assert.equal(a.service.status().busy, false);
  clock++; t.mock.timers.tick(1);
  assert.equal(a.service.status().busy, true, 'timer uses the same deadline the UI shows');
  await a.service.run();
  assert.equal(b.count, 1);
  assert.equal(a.service.status().pending, false);
  assert.equal(a.service.status().nextRun, clock + 6*3600000);
});
test('cloud snapshots carry discovery profiles across devices and detect discovery-only edits', async t => {
  const R = require('../renderer/recommendation-profile');
  const recommendation = R.normalize({ profiles: [{ id: 'p', name: '音乐', tags: ['钢琴'] }], activeId: 'p' });
  const discoveryRecommendation = R.normalize({ profiles: [{ id: 'p', name: '美女', tags: ['cos'] }], activeId: 'p' });
  const b = backend(), phone = device(t, b, { ...lib([1]), recommendation, discoveryRecommendation });
  await phone.service.setAccount('123'); await phone.service.configure({ enabled: true }); await phone.service.run();
  const desktop = device(t, b, { ...lib([2]), recommendation }, false);
  await desktop.service.setAccount('123'); await desktop.service.importRecovery(phone.service.exportRecovery());
  await desktop.service.configure({ enabled: true }); await desktop.service.run();
  assert.equal(desktop.library.discoveryRecommendation, undefined, 'desktop applies only shared main profiles');
  assert.deepEqual(desktop.library.recommendation, recommendation);
  const secondPhone = device(t, b, lib([]));
  await secondPhone.service.setAccount('123'); await secondPhone.service.importRecovery(phone.service.exportRecovery());
  await secondPhone.service.run(true);
  assert.deepEqual(secondPhone.library.discoveryRecommendation, discoveryRecommendation, 'desktop library updates leave mobile cloud data intact');
  const edits = b.edits;
  phone.library = { ...phone.library, discoveryRecommendation: R.normalize({ ...discoveryRecommendation, profiles: [], activeId: 'auto' }) };
  await phone.service.run();
  assert.ok(b.edits > edits, 'discovery changes participate in the snapshot fingerprint');
  await desktop.service.run(true);
  assert.equal(desktop.library.discoveryRecommendation, undefined);
  await secondPhone.service.run(true);
  assert.deepEqual(secondPhone.library.discoveryRecommendation.profiles, [], 'discovery deletions still sync between phones');
  assert.deepEqual(desktop.library.recommendation, recommendation);
});
test('loading a video preview does not upload or decode the library',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});await a.service.run();
  a.service.stop();
  const uploads=b.count+b.edits,library=structuredClone(a.library);
  b.runtime.run=async()=>{throw Error('preview must not start the codec');};
  assert.equal(await a.service.loadPreview(),'https://cdn.bilivideo.com/a');
  assert.equal(b.count+b.edits,uploads);assert.deepEqual(a.library,library);
  await a.service.setAccount('');assert.equal(await a.service.loadPreview(),'');
});
test('wrong account and unsupported intervals rejected without writing',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await assert.rejects(a.service.configure({intervalHours:1}),/间隔/);
  a.account='456';await assert.rejects(a.service.configure({enabled:true}),/对应/);assert.equal(b.count,0);
});
test('recovery receiver cannot create a second video before original device publishes',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});a.service.stop();
  const c=device(t,b);await c.service.setAccount('123');await c.service.importRecovery(a.service.exportRecovery());await c.service.configure({enabled:true});
  await assert.rejects(c.service.run(),/原设备/);assert.equal(b.count,0);
});
test('read-only restore never uploads; insufficient/corrupt decode does not replace library',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});await a.service.run();
  const c=device(t,b,lib([2]));await c.service.setAccount('123');await c.service.importRecovery(a.service.exportRecovery());
  b.runtime.run=async()=>{throw Error('corrupt');};await assert.rejects(c.service.run(true),/无法恢复/);assert.equal(c.library.likes[0].bvid,'BV2');assert.equal(b.count,1);assert.equal(b.edits,0);
});
test('signed index prevents tampering and validates two-part structure',()=>{
  const key=crypto.randomBytes(32),part={slot:'A',snapshotId:'a'.repeat(32),filename:'valid_file',sequence:1};
  const meta={version:2,channel:'b'.repeat(16),device:'test-device',...part,parts:[part]};
  const signed=descriptor(meta,key);assert.deepEqual(parseDescriptor(signed,key),meta);
  assert.equal(parseDescriptor(signed,crypto.randomBytes(32)),null);
  assert.equal(parseDescriptor(descriptor({...meta,parts:[part,part]},key),key),null);
});
test('creator API uses shared aid and preserves previous P, no key/CSRF in returned persisted data',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'biu-uploader-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'video.mp4');fs.writeFileSync(file,'video');
  const key=crypto.randomBytes(32),part={slot:'A',snapshotId:'a'.repeat(32),filename:'oldfile',sequence:1,device:'device-one'};
  const meta={version:2,channel:'b'.repeat(16),...part,parts:[part]};const old={aid:123,bvid:'BVshared',cover:'cover',meta,desc:descriptor(meta,key)};
  let submitted;
  const api=createBiliVideoApi({csrf:async()=>'csrf-secret',coverFile:file,uploadFetch:async(_url,options)=>new Response(JSON.stringify(options.method==='POST'?{upload_id:'id',OK:1}:{})),
    request:async(url,opts)=>{
      if(url.includes('/preupload'))return Response.json({chunk_size:65536,auth:'upload-secret',endpoint:'//upos.bilivideo.com',upos_uri:'upos://bucket/newfile.mp4',biz_id:1});
      if(url.includes('/archives?'))return Response.json({code:0,data:{page:{ps:20,count:1},arc_audits:[{Archive:old}]}});
      if(url.includes('/edit?')){submitted=JSON.parse(opts.body);return Response.json({code:0,data:{bvid:'BVshared',aid:123}});}
      throw Error(url);
    }});
  const next={...meta,slot:'B',sequence:2,snapshotId:'c'.repeat(32)};delete next.parts;
  const result=await api.submit({file,meta:next,key,existing:old,emit:()=>{},signal:new AbortController().signal});
  assert.equal(submitted.aid,123);assert.equal(submitted.is_only_self,1);assert.equal(submitted.videos.length,2);assert.equal(submitted.videos[1].filename,'oldfile');
  assert.doesNotMatch(JSON.stringify(result),/csrf-secret|upload-secret/);assert.equal(result.bvid,'BVshared');
});
test('missing known archive never creates another submission',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});await a.service.run();
  b.api.list=async()=>[];a.library=lib([1,2]);await assert.rejects(a.service.run(),/不会另建/);assert.equal(b.count,1);
});
test('large cloud videos upload in bounded chunks and close the file on interruption', async () => {
  const total=600*1024*1024, chunkSize=65536, reads=[];
  let closed=false, sent=0;
  const {createBiliVideoApi}=require('../renderer/cloud-video-bili-core')({fs:{
    statSync:()=>({size:total}),promises:{open:async()=>({
      read:async(buffer,offset,length,position)=>{reads.push({length,position});return {bytesRead:length};},
      close:async()=>{closed=true;},
    })},
  },path,crypto,Buffer});
  const api=createBiliVideoApi({request:async url=>{
    assert.equal(new URL(url).searchParams.get('size'),String(total));
    return Response.json({chunk_size:chunkSize,auth:'test-only',endpoint:'//upos.bilivideo.com',upos_uri:'upos://bucket/large.mp4'});
  },uploadFetch:async(url,options)=>{
    if(options.method==='POST')return Response.json({upload_id:'test'});
    assert.equal(options.body.length,chunkSize);sent++;
    return Response.json({});
  }});
  await assert.rejects(api.submit({file:'large.mp4',emit:()=>{throw Error('test interruption');}}),/test interruption/);
  assert.equal(sent,1);assert.deepEqual(reads,[{length:chunkSize,position:0}]);assert.equal(closed,true);
});
test('disable aborts an active encoder before publishing and persists disabled state',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});
  let started;const ready=new Promise(r=>started=r);
  b.runtime.run=async(_req,signal)=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});started();});
  const job=a.service.run();const rejected=assert.rejects(job,/aborted/);await ready;
  await a.service.configure({enabled:false});await rejected;assert.equal(b.count,0);assert.equal(a.service.status().busy,false);assert.equal(a.service.status().enabled,false);
});
test('scheduled unchanged sync skips upload; explicit refresh edits the same BV',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});await a.service.run();
  await a.service.run();assert.equal(b.edits,0);await a.service.run(false,true);assert.equal(b.edits,1);assert.equal(b.count,1);assert.equal(b.archive.meta.parts.length,2);
});
test('corrupt next-account state cannot retain or export the previous account key',async t=>{
  const b=backend(),a=device(t,b);await a.service.setAccount('123');await a.service.configure({enabled:true});a.service.stop();
  fs.mkdirSync(path.join(a.directory,'456'));fs.writeFileSync(path.join(a.directory,'456/state.json'),'invalid');
  a.account='456';await assert.rejects(a.service.setAccount('456'),/损坏/);assert.equal(a.service.status().hasKey,false);assert.equal(a.service.status().enabled,false);
  assert.throws(()=>a.service.exportRecovery(),/尚未/);await assert.rejects(a.service.configure({enabled:true}),/损坏/);
});

test('background pause aborts current work without disabling the account or restarting its timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const b=backend(),a=device(t,b);let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const original=b.runtime.run;
  b.runtime.run=async(req,signal,event)=>{entered();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('paused')),{once:true}));};
  await a.service.setAccount('123');await a.service.configure({enabled:true});
  const running=a.service.run();await started;a.service.stop();await assert.rejects(running,/paused/);
  b.runtime.run=original;t.mock.timers.tick(24*3600000);await Promise.resolve();await Promise.resolve();
  assert.equal(a.service.status().busy,false);assert.equal(a.service.status().enabled,true);assert.equal(b.count,0);
  a.service.resume();await a.service.run();assert.equal(b.count,1);
});


test('cloud sync yields before network and encoding while the foreground feed loads', async t => {
  let resume, blocked = true, reads = 0;
  const pending = new Promise(resolve => { resume = resolve; });
  const b = backend(), list = b.api.list;
  b.api.list = async (...args) => { reads++; return list(...args); };
  const a = device(t, b, lib([1]), true, () => blocked ? pending : Promise.resolve());
  await a.service.setAccount('123'); await a.service.configure({ enabled: true });
  const sync = a.service.run();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(reads, 0); assert.equal(b.count, 0);
  blocked = false; resume(); await sync;
  assert.ok(reads > 0); assert.equal(b.count, 1); assert.equal(a.service.status().busy, false);
});

test('cloud state and decoded snapshots use async I/O and high-rate progress does not flood subscribers', async t => {
  const b = backend(), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'biu-cloud-async-'));
  const notices = [], writes = [], reads = [];
  const asyncFs = { ...fs, readFileSync: () => assert.fail('cloud reads must be async'), writeFileSync: () => assert.fail('cloud writes must be async'),
    promises: { ...fs.promises,
      readFile: (...args) => { reads.push(args[0]); return fs.promises.readFile(...args); },
      writeFile: (...args) => { writes.push(args[0]); return fs.promises.writeFile(...args); },
    } };
  const run = b.runtime.run;
  b.runtime.run = async (request, signal, emit) => {
    if (request.operation === 'encode') {
      for (let frames = 0; frames <= 10000; frames++) emit({ type: 'encode', frames, total: 10000 });
    }
    return run(request, signal, emit);
  };
  const service = require('../renderer/video-cloud-sync-core')({ fs: asyncFs, path, crypto, Buffer }).createVideoCloudSync({
    directory, api: b.api, runtime: b.runtime, auth: async () => ({ isLogin: true, mid: '123' }),
    readLibrary: () => lib([1]), writeLibrary: () => {}, protect: s => s, unprotect: s => s,
    onStatus: value => notices.push(value), now: () => 100000,
  });
  t.after(() => { service.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  await service.setAccount('123'); await service.configure({ enabled: true }); await service.run();
  assert.ok(writes.some(file => file.endsWith('state.json.tmp')));
  assert.ok(reads.some(file => file.includes('decoded-')));
  const encode = notices.filter(value => value.progress.type === 'encode');
  assert.equal(encode.length, 2, 'first and final frame publish; intervening packets in the same interval coalesce');
  assert.equal(encode.at(-1).progress.frames, 10000);
  assert.equal(service.status().busy, false);
  await service.setAccount(''); await service.setAccount('123');
  assert.ok(reads.some(file => file.endsWith('state.json')));
  assert.equal(service.status().enabled, true, 'atomic async state survives reload');
});

test('cloud restore uses unsigned playurl when signed success has a voucher or unusable tracks', async () => {
  for (const signedData of [{ v_voucher: 'challenge' }, { dash: { video: [] } },
    { dash: { video: [{ id: 16, codecid: 7, baseUrl: 'https://example.com/unsupported' }] } }]) {
    const calls = [];
    const api = createBiliVideoApi({ request: async (url, options) => {
      const u = new URL(url); calls.push({ u, options });
      if (u.pathname.endsWith('/view')) return Response.json({ code: 0, data: { cid: 1,
        pages: [{ cid: 1, part: 'old' }, { cid: 2, part: 'snapshot-new' }] } });
      assert.equal(u.searchParams.get('cid'), '2', 'fallback must stay on the requested snapshot part');
      if (options.wbi) return Response.json({ code: 0, data: signedData });
      return Response.json({ code: 0, data: { dash: { video: [
        { id: 16, codecid: 7, baseUrl: 'https://cdn.bilivideo.com/restore', height: 360 },
      ] } } });
    } });
    assert.equal((await api.streams('BVtest', undefined, 'snapshot-new'))['360p'].cid, 2);
    assert.deepEqual(calls.slice(1).map(x => x.u.pathname), ['/x/player/wbi/playurl', '/x/player/playurl']);
    assert.deepEqual(calls.slice(1).map(x => x.options.wbi), [true, false]);
  }
});

test('cloud streams reject absent manifests and never retry a cancelled request', async () => {
  let calls = 0;
  const controller = new AbortController();
  const api = createBiliVideoApi({ request: async (url) => {
    if (url.includes('/view?')) return Response.json({ code: 0, data: { cid: 1 } });
    calls++;
    return Response.json({ code: 0, data: { v_voucher: 'challenge' } });
  } });
  await assert.rejects(api.streams('BVtest'), /未返回可恢复/); assert.equal(calls, 2);
  const cancelled = createBiliVideoApi({ request: async (url) => {
    if (url.includes('/view?')) return Response.json({ code: 0, data: { cid: 1 } });
    calls++; controller.abort(); throw Error('cancelled');
  } });
  calls = 0; await assert.rejects(cancelled.streams('BVtest', controller.signal), /cancelled/);
  assert.equal(calls, 1);
});

test('successful read-only restores persist the local completion time, unchanged reads advance it, failures do not', async t => {
  const b = backend(), source = device(t, b);
  await source.service.setAccount('123'); await source.service.configure({ enabled: true }); await source.service.run();
  let clock = Date.UTC(2026, 10, 7);
  const receiver = device(t, b, lib([2]), true, () => {}, () => clock);
  await receiver.service.setAccount('123'); await receiver.service.importRecovery(source.service.exportRecovery());
  await receiver.service.configure({ enabled: true, intervalHours: 6 });
  await receiver.service.run(true);
  const file = path.join(receiver.directory, '123/state.json');
  assert.equal(receiver.service.status().lastSync, clock);
  assert.equal(JSON.parse(fs.readFileSync(file)).lastSync, clock);
  assert.equal(receiver.service.status().nextRun, clock + 6*3600000);
  clock += 3600000; await receiver.service.run(true);
  assert.equal(receiver.service.status().lastSync, clock);
  assert.equal(JSON.parse(fs.readFileSync(file)).lastSync, clock);
  assert.equal(receiver.service.status().nextRun, clock + 6*3600000);
  assert.equal(JSON.parse(fs.readFileSync(file)).nextRun, clock + 6*3600000);
  assert.equal(b.count, 1); assert.equal(b.edits, 0, 'read-only checks must not upload');
  const successful = clock; clock += 3600000;
  b.runtime.run = async () => { throw Error('decode failed'); };
  await assert.rejects(receiver.service.run(true), /decode failed/);
  assert.equal(receiver.service.status().lastSync, successful);
  assert.equal(JSON.parse(fs.readFileSync(file)).lastSync, successful);
  assert.equal(receiver.service.status().nextRun, clock + 15*60000);
  await receiver.service.setAccount(''); await receiver.service.setAccount('123');
  assert.equal(receiver.service.status().lastSync, successful);
  assert.equal(receiver.service.status().nextRun, clock + 15*60000, 'valid retry deadlines survive reload');
  await receiver.service.setAccount('');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), nextRun: successful - 1000 }));
  await receiver.service.setAccount('123');
  assert.equal(receiver.service.status().nextRun, successful + 6*3600000, 'old stale deadlines are corrected on load');
});

test('a verified previous snapshot counts as a successful restore while the newest is unreadable', async t => {
  const b = backend(), source = device(t, b);
  await source.service.setAccount('123'); await source.service.configure({ enabled: true }); await source.service.run();
  source.library = lib([1, 3]); await source.service.run();
  const latest = b.archive.meta.snapshotId, decode = b.runtime.run;
  b.runtime.run = async (req, ...args) => {
    if (req.snapshotId === latest) throw Error('not ready');
    return decode(req, ...args);
  };
  const now = Date.UTC(2026, 10, 7), receiver = device(t, b, lib([]), true, () => {}, () => now);
  await receiver.service.setAccount('123'); await receiver.service.importRecovery(source.service.exportRecovery());
  await receiver.service.run(true);
  assert.deepEqual(receiver.library.likes.map(x => x.bvid), ['BV1']);
  assert.equal(receiver.service.status().lastSync, now);
  assert.equal(receiver.service.status().nextRun, now + 60000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(receiver.directory, '123/state.json'))).lastSync, now);
});

test('pending verification passes when daily.shown expires during transcoding, and still rejects tampered decode', async t => {
  const b = backend();
  const DAY = 86400000;
  const origNow = Date.now;
  let clock = Date.UTC(2026, 11, 10, 12, 0, 0);
  Date.now = () => clock;
  t.after(() => { Date.now = origNow; });
  const withExpiringDaily = {
    ...lib([1]),
    recommendation: {
      version: 1, enabled: true, activeId: 'auto',
      auto: { id: 'auto', name: '近期画像', tags: [{ name: '流行', weight: 80 }], updatedAt: clock - 1000, fingerprint: '', samples: 1, failures: 0, sources: { likes: 1, playlists: 0, listens: 0, feed: 0 } },
      profiles: [],
      daily: {
        version: 1, duration: { min: 60, max: 600, at: 0 }, profileId: 'auto', profileAt: 0,
        ignored: [], muted: [], blocked: [], events: [], days: [],
        shown: [{ bvid: 'BV1old', at: clock - 7 * DAY + 30000 }], shownSongs: [], candidates: [],
      },
    },
  };
  b.ready = false;
  const a = device(t, b, withExpiringDaily, true, () => {}, () => clock);
  await a.service.setAccount('123'); await a.service.configure({ enabled: true });
  await a.service.run();
  assert.equal(a.service.status().pending, true);
  // Advance clock by 2 minutes so BV1old crosses the 7-day rolling cutoff before transcode verification runs.
  clock += 120000;
  b.ready = true;
  await a.service.run();
  assert.equal(a.service.status().pending, false);
  assert.equal(a.service.status().error, '');
  assert.equal(a.service.status().lastSync, clock);
  // A genuinely mismatched decoded snapshot must still be rejected.
  b.ready = false;
  a.library = { ...withExpiringDaily, likes: [...withExpiringDaily.likes, { bvid: 'BV2', title: 'S2', up: 'U2' }] };
  await a.service.run();
  assert.equal(a.service.status().pending, true);
  b.ready = true;
  const origRun = b.runtime.run;
  b.runtime.run = async (req, ...rest) => {
    const out = await origRun(req, ...rest);
    if (req.operation === 'decode') fs.writeFileSync(req.output, JSON.stringify(lib([999])));
    return out;
  };
  await assert.rejects(a.service.run(), /云端回读与待发布快照不同/);
});

test('cloud streams fall back to bilivideo backupUrl when Akamai baseUrl is rejected', async () => {
  const api = createBiliVideoApi({ request: async (url) => {
    if (url.includes('/view?')) return Response.json({ code: 0, data: { cid: 7 } });
    return Response.json({ code: 0, data: { dash: { video: [
      { id: 16, codecid: 7, baseUrl: 'https://upos-hz-mirrorakam.akamaized.net/v360.m4s', backupUrl: ['https://upos-sz-mirrorcosov.bilivideo.com/v360.m4s'], height: 360, width: 640, bandwidth: 200 },
    ] } } });
  } });
  const streams = await api.streams('BVbackup');
  assert.equal(streams['360p'].url, 'https://upos-sz-mirrorcosov.bilivideo.com/v360.m4s');
});
