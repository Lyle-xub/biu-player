/* Isolated, GPU-backed desktop navigation cadence benchmark.
 * Requires installed repo dependencies and an interactive desktop session.
 *   node scripts/benchmark-navigation.cjs --ref HEAD --out /tmp/old.json
 *   node scripts/benchmark-navigation.cjs --out /tmp/new.json --rounds 4
 * --keep preserves a snapshotPath for --snapshot <path> reruns; temporary source
 * and userData directories are otherwise removed. --sheet-only limits routes;
 * --trace also writes <output>.trace.json for diagnostic Chromium traces.
 * The visible, nonfocused window uses mocked IPC/auth/API and synthetic local
 * data; every external request is blocked. Metrics are RAF callback timing,
 * not direct compositor presentation timestamps. No personal data is read.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

function rendererBenchmark({ rounds, artwork, sheetOnly }) {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const raf = () => new Promise(resolve => requestAnimationFrame(resolve));
  const percentile = (values, q) => { const a = [...values].sort((a,b) => a-b); return a[Math.min(a.length-1, Math.floor(a.length*q))] || 0; };
  const cases = sheetOnly ? [['library','playing'],['playing','library']] : [
    ['library', 'playlist'], ['playlist', 'search'], ['search', 'library'],
    ['library', 'playing'], ['playing', 'library'],
  ];
  return (async () => {
    const deadline = performance.now() + 15000;
    while ((!window.biuUi || !window.biuActions || !document.querySelector('.gcard')) && performance.now()<deadline) await delay(50);
    if (!window.biuActions || !window.biuUi) throw Error('Application controller did not initialize');
    const fixture = JSON.parse(localStorage.getItem('biu-playlists'));
    if (!fixture?.length) throw Error('Synthetic local storage fixture was not loaded');
    window.biuActions.openPlaylist(window.biuActions.customPlaylistDetail(fixture[0]));
    await delay(1000);
    if (document.getElementById('bootMask')) document.getElementById('bootMask').remove();
    window.BiuPlayerSheetMotion.setArtwork(artwork);
    const title = document.querySelector('#npTitle .np-title-main');
    if (title) title.textContent='Synthetic Navigation Benchmark — No Streaming';
    const album = document.getElementById('npAlbum'); if(album)album.textContent='Isolated local fixture';
    window.biuUi.go('library');
    await delay(1200);
    const idle = []; let previous = await raf();
    for (let i=0;i<60;i++) { const next = await raf(); idle.push(next-previous); previous=next; }
    const refresh = percentile(idle,.5);
    const longTasks=[];
    const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => ({start:e.startTime,duration:e.duration}))));
    observer.observe({entryTypes:['longtask']});
    const records=[];
    async function runCase(from,to,collect=true) {
      window.biuUi.go(from); await delay(900); await raf();
      const times=[]; let firstFrame=null, done;
      const start = performance.now(), complete = new Promise(resolve=>done=resolve);
      performance.mark('biu-navigation:'+from+'-'+to+':start');
      let prev=start;
      const sample=()=>{
        const stamp=performance.now();
        if(firstFrame===null)firstFrame=stamp-start;
        times.push(stamp-prev);prev=stamp;
        if(stamp-start<900)requestAnimationFrame(sample);else done();
      };
      requestAnimationFrame(sample);
      window.biuUi.go(to);
      const actionMs=performance.now()-start;
      performance.mark('biu-navigation:'+from+'-'+to+':committed');
      await complete; await delay(20);
      if(document.body.dataset.view!==to)throw Error('Navigation did not settle on '+to);
      performance.mark('biu-navigation:'+from+'-'+to+':end');
      if(collect)records.push({route:from+'→'+to,actionMs,firstFrameMs:firstFrame,frames:times.length,
        frameMedianMs:percentile(times,.5),frameP95Ms:percentile(times,.95),frameMaxMs:Math.max(...times),
        over25ms:times.filter(t=>t>25).length,over50ms:times.filter(t=>t>50).length,
        missedFrames:times.reduce((n,t)=>n+Math.max(0,Math.round(t/refresh)-1),0),
        longTasks:longTasks.filter(t=>t.start+t.duration>start&&t.start<prev).length,
        longTaskMs:longTasks.filter(t=>t.start+t.duration>start&&t.start<prev).reduce((n,t)=>n+t.duration,0),
        deltas:times});
    }
    for(const [from,to] of cases)await runCase(from,to,false);
    for(let i=0;i<rounds;i++)for(const [from,to] of cases)await runCase(from,to);
    observer.disconnect();
    const canvas=document.createElement('canvas'),gl=canvas.getContext('webgl'),debug=gl?.getExtension('WEBGL_debug_renderer_info');
    const gpuRenderer=debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):null;
    const artworkCanvases=[...document.querySelectorAll('canvas.art-backdrop-image')].map(e=>({width:e.width,height:e.height,centerAlpha:e.getContext('2d').getImageData(e.width>>1,e.height>>1,1,1).data[3]}));
    const summary=cases.map(([a,b])=>{
      const route=a+'→'+b,rows=records.filter(r=>r.route===route),all=rows.flatMap(r=>r.deltas);
      return {route,runs:rows.length,frameMedianMs:percentile(all,.5),frameP95Ms:percentile(all,.95),
        frameMaxMs:Math.max(...all),actionMedianMs:percentile(rows.map(r=>r.actionMs),.5),
        firstFrameP95Ms:percentile(rows.map(r=>r.firstFrameMs),.95),
        over25ms:rows.reduce((n,r)=>n+r.over25ms,0),over50ms:rows.reduce((n,r)=>n+r.over50ms,0),
        missedFrames:rows.reduce((n,r)=>n+r.missedFrames,0),longTasks:rows.reduce((n,r)=>n+r.longTasks,0),
        longTaskMs:rows.reduce((n,r)=>n+r.longTaskMs,0)};
    });
    return {viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},refreshMs:refresh,
      idleFrameP95Ms:percentile(idle,.95),domNodes:document.querySelectorAll('*').length,
      tracks:fixture[0].tracks.length,playlists:fixture.length,
      mountedTrackRows:document.querySelectorAll('.trow').length,desktopBridge:!!window.bili,
      artworkLayers:document.querySelectorAll('.art-backdrop-image').length,
      artworkBackgrounds:[...document.querySelectorAll('.art-backdrop-image')].map(e=>getComputedStyle(e).backgroundImage.startsWith('url(')),
      gpuRenderer,artworkCanvases,mockedRequests:window.__fixtureCounts||{},summary,records};
  })();
}

async function runElectron() {
  const { app, BrowserWindow, session, contentTracing } = require('electron');
  const root=process.env.BIU_NAV_BENCH_ROOT;
  app.setPath('userData',path.join(root,'user-data'));
  app.setPath('sessionData',path.join(root,'user-data'));
  const watchdog=setTimeout(()=>app.exit(1),120000+Number(process.env.BIU_NAV_BENCH_ROUNDS||4)*12000);watchdog.unref();
  await app.whenReady();
  const errors=[], blocked=[];
  const partition=session.fromPartition('biu-navigation-fixture');
  partition.webRequest.onBeforeRequest((request,callback)=>{
    const allowed=/^(file:|data:|blob:|about:)/.test(request.url);
    if(!allowed)blocked.push(new URL(request.url).hostname);
    callback({cancel:!allowed});
  });
  const win=new BrowserWindow({width:1440,height:900,show:false,backgroundColor:'#141610',
    webPreferences:{preload:path.join(root,'preload.cjs'),contextIsolation:false,nodeIntegration:false,sandbox:false,
      backgroundThrottling:false,session:partition}});
  win.webContents.on('console-message',(_event,level,message)=>{if(level>=3)errors.push(message.slice(0,300));});
  await win.loadFile(path.join(root,'web-dist/index.html'));
  win.showInactive();
  try{
    const fixture=JSON.parse(fs.readFileSync(path.join(root,'fixture.json'),'utf8'));
    if(process.env.BIU_NAV_BENCH_TRACE==='1')await contentTracing.startRecording({included_categories:['toplevel','blink','blink.user_timing','cc','gpu','devtools.timeline','disabled-by-default-devtools.timeline','v8','v8.execute'],recording_mode:'record-until-full'});
    const result=await win.webContents.executeJavaScript('('+rendererBenchmark.toString()+')('+JSON.stringify({rounds:Number(process.env.BIU_NAV_BENCH_ROUNDS||4),sheetOnly:process.env.BIU_NAV_BENCH_SHEET_ONLY==='1',artwork:fixture.artwork})+')');
    result.environment={electron:process.versions.electron,chrome:process.versions.chrome,platform:process.platform,
      arch:process.arch,visible:true,focusRequested:false,gpu:app.getGPUFeatureStatus(),blockedHosts:[...new Set(blocked)],errors};
    if(process.env.BIU_NAV_BENCH_TRACE==='1')result.trace=await contentTracing.stopRecording(process.env.BIU_NAV_BENCH_OUT+'.trace.json');
    result.snapshotPath=process.env.BIU_NAV_BENCH_KEEP==='1'?root:null;
    result.source=process.env.BIU_NAV_BENCH_LABEL;
    result.sourceFiles=JSON.parse(fs.readFileSync(path.join(root,'benchmark-source.json'),'utf8')).hashes;
    result.recordedAt=new Date().toISOString();
    fs.writeFileSync(process.env.BIU_NAV_BENCH_OUT,JSON.stringify(result,null,2));
    console.log(JSON.stringify({source:result.source,refreshMs:result.refreshMs,summary:result.summary},null,2));
    app.quit();
  }catch(error){console.error(error);app.exit(1);}
}

function preloadFixture() {
  const fs=require('node:fs'),path=require('node:path');
  const data=JSON.parse(fs.readFileSync(path.join(__dirname,'fixture.json'),'utf8'));
  const memory={...data.storage};
  localStorage.clear();for(const[key,value]of Object.entries(memory))localStorage.setItem(key,JSON.stringify(value));
  const account={isLogin:true,mid:999000001,uname:'Synthetic Benchmark Account',face:data.artwork};
  const counts=window.__fixtureCounts={};
  const count=path=>counts[path]=(counts[path]||0)+1;
  const tracks=data.storage['biu-likes'];
  const catalog=tracks.slice(0,24).map(t=>({...t,owner:{mid:42,name:t.up},tid:3,goto:'av',stat:{view:100,danmaku:1}}));
  const bridge={
    authStatus:async()=>account,
    storeGet:async key=>memory[key]??memory[key.split('@')[0]]??null,
    storeSet:(key,value)=>{memory[key]=value;},playbackSave:()=>true,
    image:async()=>data.artwork,
    get:async url=>{
      const u=new URL(url);count(u.pathname);
      let value={};
      if(u.pathname.endsWith('/nav'))value=account;
      else if(u.pathname.includes('/ranking/'))value={list:catalog};
      else if(u.pathname.includes('/feed/rcmd'))value={item:catalog};
      else if(u.pathname.endsWith('/view')){
        const track=tracks.find(t=>t.bvid===u.searchParams.get('bvid'))||tracks[0];
        value={...track,owner:{mid:42,name:track.up},tid:3,pages:[{cid:track.cid,page:1,part:track.title,duration:180}]};
      }else if(u.pathname.includes('/tag'))value=[{tag_name:'音乐'}];
      else if(u.pathname.includes('/folder/created/'))value={list:Array.from({length:12},(_,i)=>({id:i+1,title:'Synthetic favorites '+(i+1),media_count:24,cover:data.artwork}))};
      else value={list:[],room_list:[],data:{list:[]},has_more:0};
      return {status:200,body:JSON.stringify({code:0,data:value})};
    },
    updateStatus:async()=>({phase:'current',enabled:false,autoDownload:false,currentVersion:'0.0.0',supported:true}),
    videoCloudStatus:async()=>({enabled:false,signedIn:true,hasKey:false,scope:String(account.mid),intervalHours:3}),
    lanSyncConfigure:async()=>({enabled:false,signedIn:true}),lanSyncStatus:async()=>({enabled:false,signedIn:true}),
  };
  window.bili=new Proxy(bridge,{get:(target,key)=>{
    if(key in target)return target[key];
    if(key==='then')return undefined;
    if(String(key).startsWith('on'))return()=>()=>{};
    return async()=>({});
  }});
}

function fixture() {
  const artwork='data:image/svg+xml;base64,'+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><defs><linearGradient id="g"><stop stop-color="#b87f65"/><stop offset="1" stop-color="#264f50"/></linearGradient></defs><rect width="800" height="800" fill="url(#g)"/><circle cx="300" cy="200" r="190" fill="#d5bba0" opacity=".55"/></svg>').toString('base64');
  const tracks=Array.from({length:600},(_,i)=>({bvid:'BVfixture'+i,cid:i+1,title:'Synthetic local song '+(i+1),up:'Benchmark Artist',duration:180,pic:artwork}));
  const playlists=Array.from({length:24},(_,i)=>({id:i+1,title:'Synthetic album '+(i+1),tracks:tracks.slice(),cover:artwork,desc:'Local synthetic data only'}));
  return {artwork,storage:{'biu-likes':tracks,'biu-library':tracks,'biu-playlists':playlists,'biu-history':[],
    'biu-sync-history':0,'biu-desklyric':0}};
}

if(process.versions.electron){runElectron();}
else{
  const repo=path.resolve(__dirname,'..'),args=process.argv.slice(2);
  const value=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
  const ref=value('--ref');const out=path.resolve(value('--out')||path.join(os.tmpdir(),'biu-navigation-'+Date.now()+'.json'));
  const snapshot=value('--snapshot');
  const root=snapshot||fs.mkdtempSync(path.join(os.tmpdir(),'biu-navigation-'));
  if(snapshot&&ref)throw Error('--snapshot and --ref are mutually exclusive');
  const keep=!!snapshot||args.includes('--keep');
  fs.mkdirSync(path.dirname(out),{recursive:true});
  try {
  if(!snapshot){
  if(ref){
    const archive=execFileSync('git',['archive',ref,'web','renderer','mobile/mobile.css','vite.config.js','package.json'],{cwd:repo,maxBuffer:40*1024*1024});
    execFileSync('tar',['-x','-C',root],{input:archive});
  }else{
    for(const dir of ['web','renderer'])fs.cpSync(path.join(repo,dir),path.join(root,dir),{recursive:true});
    fs.mkdirSync(path.join(root,'mobile'));fs.copyFileSync(path.join(repo,'mobile/mobile.css'),path.join(root,'mobile/mobile.css'));
    for(const file of ['vite.config.js','package.json'])fs.copyFileSync(path.join(repo,file),path.join(root,file));
  }
  fs.symlinkSync(path.join(repo,'node_modules'),path.join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(root,'fixture.json'),JSON.stringify(fixture()));
  fs.writeFileSync(path.join(root,'preload.cjs'),'('+preloadFixture.toString()+')();');
  execFileSync(process.execPath,[path.join(repo,'node_modules/vite/bin/vite.js'),'build'],{cwd:root,stdio:'inherit'});
  const {createHash}=require('node:crypto');
  const hashes=Object.fromEntries(['renderer/player-sheet-motion.js','renderer/styles.css','web/src/legacy/controller.js'].map(file=>[file,createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
  fs.writeFileSync(path.join(root,'benchmark-source.json'),JSON.stringify({label:ref?ref:'working-tree',hashes}));
  fs.copyFileSync(__filename,path.join(root,'runner.cjs'));
  }
  const runner=path.join(root,'runner.cjs');
  const electron=require(path.join(repo,'node_modules/electron'));
  const label=snapshot?JSON.parse(fs.readFileSync(path.join(root,'benchmark-source.json'),'utf8')).label:ref?execFileSync('git',['rev-parse',ref],{cwd:repo,encoding:'utf8'}).trim():'working-tree';
  const run=spawnSync(electron,[runner],{cwd:repo,stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:undefined,BIU_NAV_BENCH_KEEP:keep?'1':'0',BIU_NAV_BENCH_ROOT:root,
    BIU_NAV_BENCH_OUT:out,BIU_NAV_BENCH_SHEET_ONLY:args.includes('--sheet-only')?'1':'0',BIU_NAV_BENCH_TRACE:args.includes('--trace')?'1':'0',BIU_NAV_BENCH_LABEL:label,BIU_NAV_BENCH_ROUNDS:value('--rounds')||'4'}});
  if(run.error)throw run.error;
  console.log('Benchmark output: '+out);
  process.exitCode=run.status??1;
  } finally { if(!keep)fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
}
