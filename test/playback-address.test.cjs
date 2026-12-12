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
