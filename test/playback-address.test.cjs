const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function apiFor(respond) {
 const calls=[];
 const window={bili:{get:async(url,opts)=>{calls.push({url,opts});return {status:200,body:JSON.stringify(await respond(url,calls.length))}}}};
 vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../renderer/api.js'),'utf8'),
  {window,console,URLSearchParams,TextDecoder,atob,setTimeout,clearTimeout,document:{createElement:()=>({canPlayType:()=>''})}});
 return {api:window.api,calls};
}
const data={dash:{audio:[{baseUrl:'https://cdn/audio',bandwidth:100}],video:[{id:80,codecid:7,baseUrl:'https://cdn/video'}]}};
test('code=0 voucher responses fall through for audio and original-video manifests while preserving CID',async()=>{
 const {api,calls}=apiFor(url=>({code:0,data:url.includes('/wbi/')?{v_voucher:'not-a-stream'}:data}));
 assert.equal(await api.playUrl('BVparts',39646464077),'https://cdn/audio');
 const video=await api.videoUrl('BVparts',39646464077,80);
 assert.equal(video.url,'https://cdn/video');
 assert.equal(calls.length,4);
 assert.ok(calls.every(c=>new URL(c.url).searchParams.get('cid')==='39646464077'));
 assert.ok(calls.every(c=>!c.url.includes('/x/web-interface/playurl')));
});
test('malformed/empty success is not cached and later retry can recover',async()=>{
 let good=false;const {api}=apiFor(()=>({code:0,data:good?data:{}}));
 await assert.rejects(api.playUrl('BVx',1),/未返回可用/);
 await assert.rejects(api.videoQualities('BVx',1),/未返回可用/);
 good=true;assert.equal((await api.videoQualities('BVx',1))[0].quality,80);
});
test('selection skips blank URLs and keeps quality and permission fallbacks',async()=>{
 const {api,calls}=apiFor(()=>({code:0,data:{dash:{flac:{display:false,audio:{baseUrl:'https://cdn/vip'}},audio:[
  {bandwidth:999,baseUrl:''},{bandwidth:200,base_url:'//cdn/high'},{bandwidth:100,url:'http://cdn/low'}]}}}));
 assert.equal(await api.playUrl('BVx',1,2),'https://cdn/high');
 assert.equal(await api.playUrl('BVx',1,0),'https://cdn/low');
 assert.equal(calls.length,2);
});
test('nonzero responses and missing URLs on both endpoints reject, without returning undefined',async()=>{
 const {api}=apiFor(url=>url.includes('/wbi/')?{code:-403,message:'sign expired'}:{code:0,data:{dash:{audio:[{baseUrl:'javascript:bad'}]}}});
 await assert.rejects(api.playUrl('BVx',1),/未返回可用/);
});
test('durl-only MP4 responses remain playable in original video mode when dash video is absent',async()=>{
 const {api}=apiFor(()=>({code:0,data:{quality:64,durl:[{url:'https://cdn/fallback.mp4',backup_url:['https://cdn/fallback2.mp4']}]}}));
 const quals=await api.videoQualities('BVmp4',7);
 assert.equal(quals.length,1);
 assert.equal(quals[0].quality,64);
 const video=await api.videoUrl('BVmp4',7,80);
 assert.equal(video.url,'https://cdn/fallback.mp4');
 assert.equal(video.separateAudio,false);
 assert.equal(video.format,'mp4');
});
test('playUrls and videoUrl prioritize bilivideo mirrors ahead of Akamai and keep backup candidates',async()=>{
 const {api}=apiFor(()=>({code:0,data:{
  dash:{
   audio:[
    {id:30280,bandwidth:200,baseUrl:'https://upos-hz-mirrorakam.akamaized.net/a.m4s',backupUrl:['https://upos-sz-mirrorcosov.bilivideo.com/a.m4s']},
    {id:30232,bandwidth:100,baseUrl:'https://upos-sz-mirrorcosov.bilivideo.com/b.m4s'},
   ],
   video:[
    {id:80,codecid:7,bandwidth:900,baseUrl:'https://upos-hz-mirrorakam.akamaized.net/v.m4s',backupUrl:['https://upos-sz-mirrorcosov.bilivideo.com/v.m4s']},
   ],
  },
 }}));
 const urls=await api.playUrls('BVcdn',10,1);
 assert.equal(urls[0],'https://upos-sz-mirrorcosov.bilivideo.com/a.m4s');
 assert.ok(urls.includes('https://upos-hz-mirrorakam.akamaized.net/a.m4s'));
 assert.ok(urls.includes('https://upos-sz-mirrorcosov.bilivideo.com/b.m4s'));
 const video=await api.videoUrl('BVcdn',10,80);
 assert.equal(video.url,'https://upos-sz-mirrorcosov.bilivideo.com/v.m4s');
 assert.deepEqual(Array.from(video.backups),['https://upos-hz-mirrorakam.akamaized.net/v.m4s']);
});
test('api.view caches details unless forced and background recommendation 412 breaks cleanly without blocking playback view',async()=>{
 const calls=[];
 let status=412;
 const window={bili:{get:async(url)=>{
  calls.push(url);
  if(status===412&&url.includes('BVbg')) return {status:412,body:''};
  return {status:200,body:JSON.stringify({code:0,data:{bvid:'BVok',cid:77,aid:88,tid:3}})};
 }}};
 vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../renderer/api.js'),'utf8'),
  {window,console,URLSearchParams,TextDecoder,atob,setTimeout,clearTimeout,document:{createElement:()=>({canPlayType:()=>''})}});
 const {api}=window;
 const candidates=Array.from({length:8},(_,i)=>({bvid:`BVbg${i}`,title:`T${i}`}));
 await assert.rejects(api.musicRecommendations(candidates),/HTTP 412/);
 assert.ok(calls.length<=2,'412 circuit breaker stops background view storm immediately');
 const v1=await api.view('BVok');
 const v2=await api.view('BVok');
 assert.equal(v1.cid,77);
 assert.equal(v2.cid,77);
 const beforeForce=calls.length;
 await api.view('BVok',{force:true});
 assert.equal(calls.length,beforeForce+1,'force=true bypasses view cache');
});
test('api.view falls back to /x/player/pagelist on HTTP 412 while still rejecting -404 deleted videos',async()=>{
 const calls=[];
 const window={bili:{get:async(url)=>{
  calls.push(url);
  if(url.includes('/x/web-interface/view?bvid=BV412')) return {status:412,body:''};
  if(url.includes('/x/player/pagelist?bvid=BV412')) return {status:200,body:JSON.stringify({code:0,data:[{cid:987654,page:1,part:'P1',duration:213}]})};
  if(url.includes('/x/web-interface/view?bvid=BV404')) return {status:200,body:JSON.stringify({code:-404,message:'啥都木有'})};
  return {status:404,body:''};
 }}};
 vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../renderer/api.js'),'utf8'),
  {window,console,URLSearchParams,TextDecoder,atob,setTimeout,clearTimeout,document:{createElement:()=>({canPlayType:()=>''})}});
 const detail=await window.api.view('BV412');
 assert.equal(detail.cid,987654);
 assert.equal(detail.duration,213);
 assert.equal(detail.pages.length,1);
 await assert.rejects(window.api.view('BV404'),/啥都木有/);
 assert.ok(!calls.some((u)=>u.includes('/x/player/pagelist?bvid=BV404')));
});

const recovery = require('../renderer/playback-recovery');
const daily = require('../renderer/daily-recommendation');
const musicSource = require('../renderer/daily-music-source');
const missing = { code: -404, message: '啥都木有' };
const lookup = (api, track, obsolete = () => false, detail = () => {}) =>
  recovery.source(api, track, obsolete, detail);

test('daily music retains usable IDs and missing details cannot block an ordinary single with CID only', async () => {
  const song = daily.compact(musicSource.decode(JSON.stringify({ code: 0, data: { result: [
    { bvid: 'BVdaily', cid: '39646464077', title: '今日推荐', duration: '3:40' },
  ] } }), 'videos')[0]);
  assert.equal(song.cid, 39646464077);
  const { api, calls } = apiFor(url => url.includes('/view?') ? missing : { code: 0, data });
  const source = lookup(api, song);
  await source.prepare();
  assert.equal((await source.addresses(1))[0], 'https://cdn/audio');
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1].url).searchParams.get('cid'), '39646464077');
});

test('ordinary playlist and daily entries resolve an intermittent view -404 without changing songs', async () => {
  for (const byAid of [false, true]) {
    const track = { bvid: 'BVone', aid: 123 };
    const { api, calls } = apiFor(url => {
      if (url.includes('/view?bvid=')) return missing;
      if (url.includes('/pagelist')) return byAid ? missing : { code: 0, data: [{ page: 1, cid: 82 }] };
      if (url.includes('/view?aid=123')) return { code: 0, data: { ...track, cid: 82 } };
      return { code: 0, data };
    });
    const source = lookup(api, track);
    await source.prepare();
    assert.equal(track.cid, 82);
    assert.equal((await source.addresses(1))[0], 'https://cdn/audio');
    assert.equal(calls.length, byAid ? 4 : 3);
    assert.equal(new URL(calls.at(-1).url).searchParams.get('cid'), '82');
  }
  const { api } = apiFor(url => url.includes('aid=123')
    ? { code: 0, data: { aid: 123, bvid: 'BVwrong', cid: 70 } } : missing);
  const stale = { bvid: 'BVone', aid: 123 };
  await assert.rejects(lookup(api, stale).prepare(), { code: -404 });
  assert.equal(stale.cid, undefined);
});

test('unchanged, revalidated CID gets one bounded retry and a single-file fallback, never a partial file', async () => {
  for (const mode of ['retry', 'mp4', 'partial', 'blocked']) {
    const track = { bvid: 'BVsong', cid: 123 };
    let manifests = 0;
    const { api } = apiFor(url => {
      if (url.includes('/view?')) return { code: 0, data: { ...track } };
      assert.equal(new URL(url).searchParams.get('cid'), '123');
      manifests++;
      if (mode === 'blocked') return { code: -10403, message: '不可播放' };
      if (mode === 'retry' && manifests === 3) return { code: 0, data };
      if (url.includes('type=mp4')) {
        const part = { url: 'https://cdn/combined.mp4' };
        return { code: 0, data: { durl: mode === 'partial' ? [part, part] : [part] } };
      }
      return missing;
    });
    const source = lookup(api, track);
    await source.prepare();
    if (mode === 'partial') await assert.rejects(source.addresses(1), { code: -404 });
    else if (mode === 'blocked') await assert.rejects(source.addresses(1), { code: -10403 });
    else assert.equal((await source.addresses(1))[0], mode === 'retry' ? 'https://cdn/audio' : 'https://cdn/combined.mp4');
    assert.equal(manifests, mode === 'blocked' ? 1 : mode === 'retry' ? 3 : 5);
  }
});

test('a late detail response cannot rewind a forced CID refresh or affect a new queue selection', async () => {
  let finish;
  const old = new Promise(resolve => { finish = resolve; });
  const { api } = apiFor((_, call) => call === 1 ? old : { code: 0, data: { cid: 22 } });
  const first = api.view('BVplaylist');
  assert.equal((await api.view('BVplaylist', { force: true })).cid, 22);
  finish({ code: 0, data: { cid: 11 } });
  await first;
  assert.equal((await api.view('BVplaylist')).cid, 22);
  let switched = false;
  const track = { bvid: 'BVplaylist', cid: 11 };
  let attempts = 0;
  const source = lookup({
    view: async (_, opts) => { if (opts?.force) switched = true; return { cid: 22 }; },
    playUrls: async () => { attempts++; throw missing; },
  }, track, () => switched);
  await source.prepare();
  await assert.rejects(source.addresses(1), { code: -404 });
  assert.equal(track.cid, 11);
  assert.equal(attempts, 1);
});

test('explicit P2 is never substituted with P1, and old clips retain a matching CID', async () => {
  const pages = [{ page: 1, cid: 1 }, { page: 2, cid: 2 }];
  const { api } = apiFor(url => ({ code: 0, data: url.includes('/pagelist') ? pages : { pages, cid: 1 } }));
  const track = { bvid: 'BVparts', page: 2 };
  await lookup(api, track).prepare();
  assert.equal(track.cid, 2);
  await assert.rejects(lookup(api, { bvid: 'BVparts', page: 3 }).prepare(), /分 P/);
  const clip = await recovery.identity(api, { bvid: 'BVparts', cid: 2, isSegment: true }, true, () => false);
  assert.equal(clip.cid, 2);
});
