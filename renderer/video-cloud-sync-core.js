/* Shared cloud protocol; platform adapters supply storage and cryptography. */
module.exports = function ({ fs, path, crypto, Buffer, compute }) {
const { normalize, reconcile, libraryCount } = require('./library-sync');
const INTERVALS = [3,6,12,24];
const HOUR = 3600000;
const VERIFY_RETRY = 45000;
const fingerprint = v => crypto.createHash('sha256').update(JSON.stringify(normalize(v))).digest('hex');
async function atomic(file, raw) {
  fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
  if (fs.promises?.writeFile) await fs.promises.writeFile(file+'.tmp',raw,{mode:0o600});
  else fs.writeFileSync(file+'.tmp',raw,{mode:0o600});
  fs.renameSync(file+'.tmp',file);
}
function createVideoCloudSync({ directory, api, runtime, auth, readLibrary, writeLibrary, protect, unprotect, onStatus=()=>{}, now=Date.now, syncDiscovery=true, waitForForeground=()=>{}, stableLibrary=false }) {
  const normalizeData = (...args) => compute ? compute('libraryNormalize', ...args) : Promise.resolve(normalize(...args));
  const mergeData = (...args) => compute ? compute('libraryReconcile', ...args) : Promise.resolve(reconcile(...args));
  const digest = value => compute ? compute('libraryFingerprint', value) : Promise.resolve(fingerprint(value));
  const parse = raw => compute ? compute('parse', raw) : Promise.resolve(JSON.parse(raw));
  const stringify = value => compute ? compute('stringify', value) : Promise.resolve(JSON.stringify(value));
  const hashJson = async value => crypto.createHash('sha256').update(await stringify(value)).digest('hex');
  let scope='', config=null, running=null, controller=null, timer=null, logs=[], progress={}, preview='', decoded='', error='', paused=false;
  let accountGeneration = 0, configChain = Promise.resolve();
  let lastContinuousEmit = 0, lastPhase = '';
  const fileFor = s => path.join(directory,s,'state.json');
  async function load(s) {
    const file=fileFor(s);
    if (!fs.existsSync(file)) return {enabled:false,intervalHours:3,device:crypto.randomUUID(),heads:{},slots:{},sequence:0,lastSync:0,nextRun:0};
    const corrupt = () => new Error('云同步配置损坏，请从恢复文件恢复密钥；不会自动覆盖原配置');
    let value;
    try {
      value=await parse(fs.promises?.readFile ? await fs.promises.readFile(file,'utf8') : fs.readFileSync(file,'utf8'));
    } catch (cause) {
      if (cause?.name === 'SyntaxError') throw corrupt();
      throw new Error('云同步配置读取失败，请重试；原配置与密钥已保留', { cause });
    }
    if (!value || !INTERVALS.includes(value.intervalHours) || !value.device || !value.heads || !value.slots) throw corrupt();
    // Older restores updated lastSync without moving the check deadline.
    if (!value.pending && value.lastSync > 0 && !(value.nextRun > value.lastSync)) {
      value.nextRun=value.lastSync+value.intervalHours*HOUR;
    }
    return value;
  }
  let saving = Promise.resolve();
  const save = (targetScope = scope) => {
    const file = fileFor(targetScope), value = { ...config, heads: { ...config.heads }, slots: { ...config.slots },
      ...(config.history ? { history: { ...config.history } } : {}) };
    const operation = saving.catch(() => {}).then(async () => atomic(file, await stringify(value)));
    saving = operation;
    return operation;
  };
  function recordSuccess(delay = config.intervalHours*HOUR) {
    config.lastSync=now();
    config.nextRun=config.lastSync+delay;
  }
  function trimVideoCache() {
    const root=path.join(directory,scope,'snapshots');
    try {
      const folders=fs.readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory() && /^[a-f0-9-]{36}$/.test(d.name))
        .map(d=>({path:path.join(root,d.name),time:fs.statSync(path.join(root,d.name)).mtimeMs})).sort((a,b)=>b.time-a.time);
      for(const old of folders.slice(3))if(old.path!==config?.pending?.folder)fs.rmSync(old.path,{recursive:true,force:true});
    } catch { /* Cache cleanup must not change a verified sync result. */ }
  }
  function remember(snapshotId, library) {
    config.history ||= {};
    delete config.history[snapshotId];config.history[snapshotId]=library;
    const ids=Object.keys(config.history);while(ids.length>8)delete config.history[ids.shift()];
  }
  const key = () => Buffer.from(unprotect(config.secret),'hex');
  function status() {
    return {scope,signedIn:!!scope,enabled:!!config?.enabled,intervalHours:config?.intervalHours || 3,busy:!!running,
      lastSync:config?.lastSync || 0,nextRun:config?.nextRun || 0,hasKey:!!config?.secret,
      bvid:config?.pending?.archive.bvid || config?.activeBvid || config?.archive?.bvid || '',pending:!!config?.pending,
      preview,decoded,error,progress,logs:logs.slice(-140)};
  }
  const publish = () => onStatus(status());
  const CONTINUOUS_TYPES = new Set(['encode', 'upload', 'download', 'frame', 'symbol']);
  function emit(event) {
    const verifiedSuffix = [
      event.verifiedSeconds != null ? `${event.verifiedSeconds}s` : '',
      event.downloadFraction != null ? `已读取 ${(100 * event.downloadFraction).toFixed(1)}%` : '',
    ].filter(Boolean).join(' · ');
    const labels={setup:event.message,encode:event.message || `生成网格 ${event.frames}/${event.total}`,upload:`上传 ${event.bytes}/${event.total} 字节`,
      download:`读取 ${event.bytes}/${event.total || '?'} 字节`,frame:`解码第 ${event.frame} 帧 · ${event.mediaSeconds}s`,
      symbol:`有效数据包 ${event.symbols}/${event.needed}`,verified:`AES-GCM 与数据摘要验证通过${verifiedSuffix ? ` · ${verifiedSuffix}` : ''}`};
    const isPhaseReset = event.type === 'encode' && event.message || event.type === 'decode' || event.type === 'query';
    if (isPhaseReset || (event.type !== lastPhase && !CONTINUOUS_TYPES.has(event.type))) {
      progress = { ...event };
      lastPhase = event.type;
    } else {
      progress = { ...progress, ...event };
    }
    if(event.type==='upload' || event.type==='download')progress.transfer=event.type;
    // Progress can arrive once per frame/packet, often alternating download/frame/symbol.
    // Throttle continuous notifications across all continuous types; keep phase changes, completion and errors immediate.
    const continuous = CONTINUOUS_TYPES.has(event.type) && !event.message;
    const complete = event.total > 0 && (event.bytes >= event.total || event.frames >= event.total)
      || event.needed > 0 && event.symbols >= event.needed;
    const ts = now();
    if (continuous && !complete && ts - lastContinuousEmit < 250) return;
    lastContinuousEmit = ts;
    logs.push({at:ts,type:event.type,message:labels[event.type] || event.message || event.type});
    if (logs.length > 140) logs = logs.slice(-140);
    publish();
  }
  function schedule() {
    clearTimeout(timer);
    if (paused || running || !scope || !config?.enabled) return;
    const delay=Math.max(1000,(config.nextRun || 0)-now());
    timer=setTimeout(()=>run().catch(()=>{}),Math.min(delay,2147483647));timer.unref?.();
  }
  async function ensureAccount(expected) {
    const who=await auth();
    if (!who.isLogin || String(who.mid)!==expected) throw new Error('请登录此音乐库对应的 B 站账号');
  }
  function stop() { paused=true;clearTimeout(timer);controller?.abort(); }
  function resume() { paused=false;schedule(); }
  async function loadPreview() {
    const ownScope=scope, bvid=status().bvid;
    if(!ownScope || !bvid)return '';
    await ensureAccount(ownScope);
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
    try {
      const streams=await api.streams(bvid,controller.signal);
      if(scope!==ownScope || status().bvid!==bvid)return '';
      return Object.values(streams).sort((a,b)=>(a.bandwidth || Infinity)-(b.bandwidth || Infinity))[0]?.url || '';
    } finally {clearTimeout(timer);}
  }
  async function setAccount(next) {
    next=String(next || '');
    if (!/^\d{0,20}$/.test(next)) throw new Error('同步账号无效');
    if (next===scope && config) return status();
    const gen = ++accountGeneration;
    stop(); if (running) await running.catch(()=>{});
    await saving.catch(()=>{});
    if (gen !== accountGeneration) return status();
    scope=next;logs=[];progress={};preview='';decoded='';error='';config=null;paused=false;lastContinuousEmit=0;lastPhase='';
    try {
      const loaded = next ? await load(next) : null;
      if (gen !== accountGeneration) return status();
      config = loaded;
    } catch(e) {
      if (gen !== accountGeneration) return status();
      error=e.message;publish();throw e;
    }
    schedule();publish();return status();
  }
  const serializeConfig = (fn) => {
    const op = configChain.catch(() => {}).then(fn);
    configChain = op;
    return op;
  };
  function configure(patch) {
    return serializeConfig(async () => {
      const ownScope = scope;
      if (!ownScope) throw new Error('请先登录 B 站');
      if (!config) throw new Error(error || '云同步配置尚未加载');
      await ensureAccount(ownScope);
      if (scope !== ownScope || !config) throw new Error('同步账号已切换，请重试');
      if ('intervalHours' in patch && !INTERVALS.includes(Number(patch.intervalHours))) throw new Error('不支持的同步间隔');
      const wasPaused = paused;
      if (patch.enabled===false) {stop();if(running)await running.catch(()=>{});}
      if (scope !== ownScope || !config) throw new Error('同步账号已切换，请重试');
      const prevFields = {
        intervalHours: config.intervalHours, enabled: config.enabled,
        nextRun: config.nextRun, secret: config.secret, channel: config.channel,
      };
      try {
        if ('intervalHours' in patch) {
          config.intervalHours=Number(patch.intervalHours);
          if(!config.pending)config.nextRun=config.lastSync?config.lastSync+config.intervalHours*HOUR:now();
        }
        if (typeof patch.enabled==='boolean') config.enabled=patch.enabled;
        if (config.enabled) paused=false;
        if (config.enabled && !config.secret) {
          const secret=crypto.randomBytes(32);
          config.secret=protect(secret.toString('hex'));
          config.channel=crypto.createHash('sha256').update(secret).digest('hex').slice(0,16);
          config.nextRun=now();
        }
        await save(ownScope);
      } catch(e) {
        if (scope === ownScope && config) {
          Object.assign(config, prevFields);
          if (prevFields.secret === undefined) delete config.secret;
          if (prevFields.channel === undefined) delete config.channel;
          paused = wasPaused;
          schedule();
        }
        throw e;
      }
      schedule();publish();return status();
    });
  }
  async function decodeArchive(archive,signal,gate=false,metaOut=null) {
    await waitForForeground(signal);
    const streams=await api.streams(archive.bvid,signal,archive.meta.snapshotId);
    const options=gate?['360p','480p']:Object.keys(streams).sort((a,b)=>(streams[a].bandwidth || Infinity)-(streams[b].bandwidth || Infinity));
    if (!options.length) throw new Error('视频尚未完成转码');
    let result, problem, gateRawHash = '';
    for (let qi = 0; qi < options.length; qi++) {
      const quality = options[qi];
      const media=streams[quality];
      if (!media || gate && media.height!==Number(quality.slice(0,-1))) throw new Error('360p / 480p 转码尚未就绪');
      preview=media.url;
      emit({type:'decode',message:`开始流式读取 ${quality} · ${archive.bvid}`});
      const out=path.join(directory,scope,'decoded-'+crypto.randomUUID()+'.json');
      try {
        await waitForForeground(signal);
        const proof=await runtime.run({operation:'decode',url:media.url,key:key().toString('hex'),snapshotId:archive.meta.snapshotId,output:out},signal,emit);
        await waitForForeground(signal);
        const raw=await parse(fs.promises?.readFile ? await fs.promises.readFile(out,'utf8') : fs.readFileSync(out,'utf8'));
        const decodedRawHash = await hashJson(raw);
        if (gate && gateRawHash && decodedRawHash !== gateRawHash) throw new Error('云端回读与待发布快照不同');
        gateRawHash = decodedRawHash;
        if (metaOut) metaOut.rawHash = decodedRawHash;
        result=await normalizeData(raw);
        config.lastRead={quality,snapshotId:archive.meta.snapshotId,receivedBytes:proof.receivedBytes,totalBytes:proof.totalBytes,seconds:proof.verifiedSeconds,symbols:proof.symbols,scannedFrames:proof.scannedFrames};
        // Avoid generating the 32 KB pretty preview twice during the 360p+480p gate.
        if (!gate || qi === options.length - 1) {
          decoded=compute ? await compute('libraryPreview',result,{discovery:syncDiscovery})
            : JSON.stringify(normalize(result,{discovery:syncDiscovery}),null,2).slice(0,32000);
          publish();
        }
        if (!gate) break;
      } catch(e) {problem=e;if(gate)throw e;}
      finally {try{fs.unlinkSync(out);}catch{}}
    }
    if (!result) throw problem || new Error('没有可恢复的视频版本');
    return result;
  }
  async function checkPending(signal) {
    if (!config.pending) return true;
    const pending=config.pending;
    let fatal = false;
    try {
      await waitForForeground(signal);
      const current=(await api.list(config.channel,key(),signal)).sort((a,b)=>b.meta.sequence-a.meta.sequence);
      if (current.length > 1) { fatal = true; throw new Error('检测到多个同步稿件，请先在创作中心确认保留哪一个；不会继续覆盖'); }
      const latest=current[0];
      if(latest && latest.meta.sequence>=pending.archive.meta.sequence && latest.meta.snapshotId!==pending.archive.meta.snapshotId && !latest.meta.parts?.some(p=>p.snapshotId===pending.archive.meta.snapshotId)) {
        config.pending=null;await save();emit({type:'conflict',message:'检测到其他设备同时更新，将合并最新版本后重试'});return true;
      }
      const decodeInfo = {};
      const restored=await decodeArchive(pending.archive,signal,true,decodeInfo);
      const restoredHash = await digest(restored);
      // Compare both post-normalize hash and pre-normalize decoded JSON hash:
      // daily.shown / shownSongs expire against Date.now() (7-day rolling window) while Bilibili transcodes,
      // and app upgrades may refine normalize(), so re-normalizing the exact uploaded snapshot at a later time
      // must not falsely fail verification when the decoded raw payload matches bit-for-bit.
      const matched = restoredHash===pending.hash
        || (pending.rawHash && decodeInfo.rawHash===pending.rawHash)
        || (decodeInfo.rawHash && decodeInfo.rawHash===pending.hash);
      if (!matched) { fatal = true; throw new Error('云端回读与待发布快照不同'); }
      if (signal.aborted) throw new Error('同步已停止');
      config.archive=pending.archive;config.base=restored;config.baseHash=restoredHash;config.baseSequence=pending.archive.meta.sequence;remember(pending.archive.meta.snapshotId,restored);
      config.activeBvid=pending.archive.bvid;config.lastPublishedHash=restoredHash;config.lastPublishedSnapshot=pending.archive.meta.snapshotId;config.baseSnapshotId=pending.archive.meta.snapshotId;
      config.pending=null;recordSuccess();
      await save();emit({type:'complete',message:'云端 360p / 480p 均验证通过，已保留上一快照分 P'});return true;
    } catch(e) {
      if(signal.aborted || fatal)throw e;
      // Keep the previous verified slot; never mark an unverified candidate as synced.
      config.nextRun=now()+VERIFY_RETRY;
      error=now()-pending.createdAt>24*3600000?'候选稿件超过一天仍未验证，请到创作中心检查审核结果':'';
      await save();emit({type:'waiting',message:'等待平台转码或审核；本地数据和上一版本已保留'});return false;
    }
  }
  async function work(readOnly,signal,ownScope,force) {
    await ensureAccount(ownScope);
    await waitForForeground(signal);
    if(!config.secret)throw new Error('请先开启云同步或导入恢复密钥');
    const secret=key();
    if(config.pending){await runtime.ensure(signal,emit);if (!await checkPending(signal)) return;force=false;}
    emit({type:'query',message:'检查同账号的云端快照'});
    const archives=await api.list(config.channel,secret,signal);
    if(archives.length>1)throw new Error('检测到多个同步稿件，请先在创作中心确认保留哪一个；不会继续覆盖');
    await waitForForeground(signal);
    await runtime.ensure(signal,emit);
    const archive=archives[0];
    if(!archive && (config.archive || config.activeBvid || config.lastPublishedSnapshot))throw new Error('暂时查不到原同步稿件，请检查审核或删除状态；不会另建稿件');
    if(archive) {
      if(config.baseSequence && archive.meta.sequence<config.baseSequence)throw new Error('云端索引仍是旧版本，稍后重试');
      config.archive=archive;
      const known=config.baseSnapshotId;
      if(known!==archive.meta.snapshotId) {
        let remote, alreadySyncedFallback = false;
        for(const part of [...(archive.meta.parts || [])].sort((a,b)=>b.sequence-a.sequence)) {
          if(part.snapshotId===known) {
            alreadySyncedFallback = true;
            recordSuccess(60000);
            await save();
            break;
          }
          if(config.baseSequence && part.sequence<config.baseSequence) continue;
          try{remote=await decodeArchive({...archive,meta:{...archive.meta,...part}},signal);}
          catch(e){if(signal.aborted)throw e;emit({type:'fallback',message:'当前快照尚不可读，尝试上一分 P'});continue;}
          if(signal.aborted || scope!==ownScope)throw new Error('同步已停止');
          await waitForForeground(signal);
          const isNewestPart = part.snapshotId === archive.meta.snapshotId;
          const parentId = isNewestPart ? archive.meta.parentSnapshotId : null;
          const common = (parentId && config.history && Object.hasOwn(config.history, parentId) ? config.history[parentId] : null) || config.base || null;
          let merged;
          for(let attempt=0;;attempt++) {
            const input=await readLibrary(scope);
            const local=await normalizeData(input);
            merged=await mergeData(common,local,remote);
            const filtered=syncDiscovery ? merged : await normalizeData(merged,{discovery:false});
            const base=syncDiscovery ? local : await normalizeData(local,{discovery:false});
            if(signal.aborted || scope!==ownScope)throw new Error('同步已停止');
            // Desktop IPC/LAN may replace the snapshot while the worker is busy.
            if(stableLibrary && readLibrary(scope)!==input) {
              if(attempt>=2)throw new Error('本地音乐库正在更新，请重试同步');
              continue;
            }
            await writeLibrary(scope,filtered,base);
            break;
          }
          config.base=remote;config.baseHash=await digest(remote);config.baseSnapshotId=part.snapshotId;config.baseSequence=part.sequence;remember(part.snapshotId,remote);
          config.activeBvid=archive.bvid;
          recordSuccess(isNewestPart ? config.intervalHours*HOUR : 60000);
          await save();
          emit({type:'merge',message:`已合并 ${merged.likes.length} 首喜欢、${libraryCount(merged)} 首音乐库、${merged.playlists.length} 个歌单`});break;
        }
        if(!remote && !alreadySyncedFallback)throw new Error('云端两个快照都无法恢复，已保留本地数据');
        if(config.baseSnapshotId!==archive.meta.snapshotId) {
          emit({type:'waiting',message:'最新分 P 仍在转码审核，本次只读取上一快照，不覆盖待审核更新'});
          return;
        }
      }
    }
    if(readOnly) {
      if(!decoded) {
        const latest=archives.sort((a,b)=>b.meta.sequence-a.meta.sequence)[0];
        if(latest){
          await decodeArchive(latest,signal);
          if(signal.aborted || scope!==ownScope)throw new Error('同步已停止');
          recordSuccess();await save();
        }
        else emit({type:'idle',message:'尚无云端视频，开启自动同步后会创建'});
      }
      return;
    }
    await waitForForeground(signal);
    const local=await normalizeData(await readLibrary(scope),{discovery:syncDiscovery});
    // A desktop upload must leave the mobile-only field in the shared cloud snapshot untouched.
    const library=(!syncDiscovery && config.base?.discoveryRecommendation)
      ? await normalizeData({...local, discoveryRecommendation:config.base.discoveryRecommendation})
      : local;
    const rawHash=await hashJson(library);
    const hash=rawHash;
    if(signal.aborted || scope!==ownScope)throw new Error('同步已停止');
    const baseHash = config.base ? (config.baseHash || (config.baseHash = await digest(config.base))) : '';
    if(!force && archive && (hash===config.lastPublishedHash && archive.meta.snapshotId===config.lastPublishedSnapshot || baseHash && hash===baseHash)){recordSuccess();await save();emit({type:'idle',message:'音乐库没有变化，无需上传'});return;}
    if(!archive && config.imported)throw new Error('等待原设备创建同步稿件；导入密钥的设备不会另建稿件');
    const slot=archive?.meta.slot==='A'?'B':'A';
    const folder=path.join(directory,scope,'snapshots',crypto.randomUUID());
    const parents=archive?[archive.meta.snapshotId]:[];
    emit({type:'encode',message:'正在生成加密快照'});
    await waitForForeground(signal);
    let submitted, meta;
    try {
      const encoded=await runtime.run({operation:'encode',library,key:secret.toString('hex'),folder,device:config.device,parents},signal,emit);
      meta={version:2,channel:config.channel,device:config.device,slot,sequence:(archive?.meta.sequence || 0)+1,snapshotId:encoded.snapshotId,parentSnapshotId:archive?.meta.snapshotId || null};
      if(signal.aborted)throw new Error('同步已停止');
      await waitForForeground(signal);
      submitted=await api.submit({file:path.join(folder,'video.mp4'),meta,key:secret,existing:archive,signal,emit});
    } catch (err) {
      try { fs.rmSync(folder, { recursive: true, force: true }); } catch {}
      throw err;
    }
    // Persist submission before polling; restart resumes verification, never resubmits it.
    config.sequence=meta.sequence;config.pending={archive:submitted,hash,rawHash,folder,createdAt:now()};config.nextRun=config.pending.createdAt+VERIFY_RETRY;await save();
    emit({type:'submitted',message:`稿件已提交 ${submitted.bvid}，等待转码与回读验证`});
    await checkPending(signal);
  }
  function run(readOnly=false,force=false) {
    if(running)return running;
    if(!scope || !config?.enabled && !readOnly)return Promise.reject(new Error('视频云同步未开启'));
    clearTimeout(timer);
    paused=false;
    controller=new AbortController();const signal=controller.signal,ownScope=scope;
    error='';progress={};decoded='';lastContinuousEmit=0;lastPhase='';
    running=Promise.resolve().then(async()=>{await waitForForeground(signal);if(signal.aborted || scope!==ownScope)throw new Error('同步已取消');return work(readOnly,signal,ownScope,force);}).catch(async e=>{
      if(!signal.aborted){error=e.message;if(config && scope===ownScope){config.nextRun=now()+15*60000;await save(ownScope).catch(()=>{});}emit({type:'error',message:error});}
      throw e;
    }).finally(()=>{trimVideoCache();running=null;controller=null;publish();schedule();});
    publish();return running;
  }
  function exportRecovery() {
    if(!config?.secret)throw new Error('尚未创建同步密钥');
    return {version:2,account:scope,key:key().toString('hex'),channel:config.channel,bvid:config.archive?.bvid || config.pending?.archive.bvid || ''};
  }
  function lanKeyStatus(expected) {
    return expected && scope===expected && config ? {channel:config.channel || ''} : null;
  }
  async function exchangeLanRecovery(value, expected, isActive=()=>true) {
    if(!lanKeyStatus(expected) || !isActive())throw new Error('云同步账号尚未就绪');
    await ensureAccount(expected);
    return serializeConfig(async () => {
      // Recheck after authentication: logout, LAN opt-out and a concurrent import must win.
      if(!lanKeyStatus(expected) || !isActive())throw new Error('局域网密钥同步已取消');
      if(value!==null) {
        if(value?.version!==2 || String(value.account)!==expected || !/^[a-f0-9]{64}$/.test(value.key || ''))throw new Error('恢复密钥无效或属于其他账号');
        const channel=crypto.createHash('sha256').update(Buffer.from(value.key,'hex')).digest('hex').slice(0,16);
        if(channel!==value.channel)throw new Error('恢复密钥校验失败');
        if(config.secret && key().toString('hex')!==value.key)return {conflict:true,recovery:null};
        if(!config.secret) {
          const before=config;
          config={...config,secret:protect(value.key),channel,imported:true,nextRun:now(),
            activeBvid:/^BV\w+$/.test(value.bvid || '')?value.bvid:(config.activeBvid || '')};
          try{await save(expected);}catch(e){if(scope===expected)config=before;throw e;}
          error='';emit({type:'key',message:'已从同账号局域网设备同步云同步密钥'});schedule();
        }
      }
      return {conflict:false,recovery:config.secret?exportRecovery():null};
    });
  }
  function importRecovery(value) {
    return serializeConfig(async () => {
      const ownScope = scope;
      if(!ownScope || value?.version!==2 || String(value.account)!==ownScope || !/^[a-f0-9]{64}$/.test(value.key || ''))throw new Error('恢复文件无效或属于其他账号');
      await ensureAccount(ownScope);
      if (scope !== ownScope) throw new Error('同步账号已切换，请重试');
      stop();if(running)await running.catch(()=>{});
      if (scope !== ownScope) throw new Error('同步账号已切换，请重试');
      const channel=crypto.createHash('sha256').update(Buffer.from(value.key,'hex')).digest('hex').slice(0,16);
      if(channel!==value.channel)throw new Error('恢复文件校验失败');
      const before = config;
      config={enabled:false,intervalHours:config?.intervalHours || 3,device:crypto.randomUUID(),heads:{},slots:{},sequence:0,lastSync:0,nextRun:now(),secret:protect(value.key),channel,imported:true,
        activeBvid:/^BV\w+$/.test(value.bvid || '')?value.bvid:''};
      try { await save(ownScope); } catch (e) { if (scope === ownScope) config = before; throw e; }
      decoded='';preview='';error='';publish();return status();
    });
  }
  return {status,setAccount,configure,run,stop,resume,loadPreview,exportRecovery,importRecovery,lanKeyStatus,exchangeLanRecovery};
}

return {createVideoCloudSync,INTERVALS,fingerprint};
};
