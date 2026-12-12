(function (root) {
  root.BiuVideoCloud = {
    mount(host, options = {}) {
      if (!host) return () => {};
      const bridge=root.bili;
      host.className='video-cloud-card';
      host.innerHTML=`<div class="mrow lan-sync-row"><div class="ml"><b>视频云同步</b><small>加密同步喜欢、音乐库、歌单和推荐画像，同账号设备共享一份云端视频。</small>
        <small class="cloud-status" role="status" data-cloud="status">正在读取同步状态…</small></div>
        <div class="mr"><button class="switch off" type="button" role="switch" aria-label="视频云同步" aria-checked="false" data-cloud="toggle"></button></div></div>
        <div class="mrow cloud-interval-row"><div class="ml"><b>同步间隔</b></div><div class="mr"><span class="mseg" role="radiogroup" aria-label="云同步更新间隔" data-cloud="interval">
        ${[3,6,12,24].map(hours=>`<button type="button" role="radio" aria-checked="false" data-hours="${hours}">${hours===24?'每天':`${hours} 小时`}</button>`).join('')}</span></div></div>
        <div class="mrow"><div class="ml"><b>同步操作</b></div><div class="mr cloud-actions">
        <button class="btn-ghost" type="button" data-cloud="sync" title="先合并云端数据，再上传一个新快照">立即同步</button><button class="btn-ghost" type="button" data-cloud="read">读取云端</button></div></div>
        <p class="cloud-schedule" data-cloud="schedule"></p>
        <div class="cloud-media" data-cloud="media"><div class="cloud-video-empty" data-cloud="empty">开启后创建云端视频<br><small>同账号设备可通过局域网自动同步恢复密钥</small></div>
        <video autoplay loop muted playsinline disablepictureinpicture disableremoteplayback tabindex="-1" preload="metadata" aria-label="云同步视频预览" data-cloud="video" hidden></video></div>
        <details class="cloud-details" data-cloud="details"><summary>同步详情 <span data-cloud="metrics">等待任务</span></summary>
        <pre class="cloud-log" role="log" aria-label="实时解码输出流" aria-live="polite" aria-relevant="additions" data-cloud="log">尚未开始解码。</pre>
        <details class="cloud-result"><summary>查看解码结果</summary><pre data-cloud="decoded">完整性验证通过后显示音乐库 JSON。</pre></details></details>
        <div class="mrow"><div class="ml"><b>恢复密钥</b><small>同账号开启局域网同步后自动共享，也可手动导入</small></div><div class="mr cloud-actions"><button class="btn-ghost" type="button" data-cloud="export">导出</button><button class="btn-ghost" type="button" data-cloud="import">导入</button></div></div>
        <small class="cloud-note">开启后，关闭主窗口仍会在后台同步；可从托盘重新打开或完全退出。更新需等待 B 站转码与审核，请妥善保存恢复密钥。</small>`;
      const refs = {};
      for (const node of host.querySelectorAll('[data-cloud]')) refs[node.dataset.cloud] = node;
      const el = name => refs[name] || host.querySelector(`[data-cloud="${name}"]`);
      const intervalButtons = [...(el('interval')?.querySelectorAll('button') || [])];
      const detailsEl = el('details');
      let current={},disposed=false,active=options.active!==false,lastLog='',lastDecoded='',lastPreview='',previewRequest='';
      let previewGeneration=0, actionBusy=false;
      let mediaVisible=typeof IntersectionObserver!=='function';
      const timeFormat=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
      const dateTimeFormat=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
      const formatTime=t=>dateTimeFormat.format(t);
      function stopPreview() {
        previewGeneration++;
        const video=el('video');
        video.pause();
        if(video.hasAttribute('src')){video.removeAttribute('src');video.load();}
        video.hidden=true;el('empty').hidden=false;lastPreview='';previewRequest='';
      }
      function showPreview(url) {
        if(disposed || !active || !mediaVisible || document.hidden || !url || url===lastPreview)return;
        lastPreview=url;
        const video=el('video');video.muted=true;video.src='biu-media://stream?url='+encodeURIComponent(url);
        video.hidden=false;el('empty').hidden=true;video.play().catch(()=>{});
      }
      function syncDetails(s) {
        const log=(s.logs || []).map(l=>`${timeFormat.format(l.at)}  ${l.message}`).join('\n');
        if(log!==lastLog){
          lastLog=log;
          const logEl=el('log');
          const nearBottom=!logEl.scrollHeight || (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight <= 24);
          logEl.textContent=log || '尚未开始解码。';
          if(nearBottom) logEl.scrollTop=logEl.scrollHeight;
        }
        const decoded=s.decoded || '完整性验证通过后显示音乐库 JSON。';
        if(decoded!==lastDecoded){lastDecoded=decoded;el('decoded').textContent=decoded;}
      }
      function render(s={}) {
        if(disposed)return;
        const previous=current;
        current=s;
        if(!active)return;
        if(previous.scope!==s.scope || previous.bvid!==s.bvid)stopPreview();
        else if(previous.lastSync!==s.lastSync && !lastPreview)previewRequest='';
        el('toggle').classList.toggle('off',!s.enabled);el('toggle').setAttribute('aria-checked',String(!!s.enabled));
        for(const button of intervalButtons){
          const selected=Number(button.dataset.hours)===(s.intervalHours || 3);
          button.classList.toggle('on',selected);button.setAttribute('aria-checked',String(selected));button.disabled=!s.signedIn;
        }
        el('toggle').disabled=!s.signedIn;
        el('sync').disabled=!s.enabled || s.busy;el('read').disabled=!s.hasKey || s.busy;
        el('import').disabled=!s.signedIn || s.busy;el('export').disabled=!s.hasKey;
        el('status').textContent=s.error || (!s.signedIn?'登录 B 站后可开启':s.busy?'正在同步…':s.pending?'等待云端视频转码与审核':s.enabled?'自动同步已开启':'视频云同步已关闭');
        el('schedule').textContent=[s.bvid?`共享稿件 ${s.bvid}`:'',s.lastSync?`最近成功 ${formatTime(s.lastSync)}`:'',s.enabled && s.nextRun?`下次检查 ${formatTime(s.nextRun)}`:''].filter(Boolean).join(' · ');
        const p=s.progress || {};
        el('metrics').textContent=[
          p.bytes!=null?`${(p.bytes/1024).toFixed(0)} KB ${p.transfer==='upload'?'已上传':'已读取'}`:'',
          p.frames!=null && p.total?`编码 ${p.frames}/${p.total} 帧`:'',
          p.frame?`${p.frame} 帧`:'',
          p.symbols?`${p.symbols}/${p.needed || p.symbols} 个有效包`:'',
        ].filter(Boolean).join(' · ') || '等待任务';
        if(detailsEl?.open !== false)syncDetails(s);
        if(mediaVisible && !document.hidden && s.preview)showPreview(s.preview);
        else if(mediaVisible && !document.hidden && s.bvid && previewRequest!==`${s.scope}:${s.bvid}` && bridge?.videoCloudPreview){
          const request=previewRequest=`${s.scope}:${s.bvid}`;
          const revision=previewGeneration;
          bridge.videoCloudPreview().then(url=>{
            if(!active || previewGeneration!==revision || previewRequest!==request)return;
            if(url)showPreview(url);
            else previewRequest='';
          }).catch(()=>{
            if(previewGeneration===revision && previewRequest===request)previewRequest='';
          });
        } else if(!s.bvid){
          stopPreview();
        }
      }
      async function act(action, lock = false) {
        if (lock && actionBusy) return;
        if (lock) actionBusy = true;
        try{const next=await action();if(next?.scope!==undefined)render(next);}
        catch(e){if(!disposed)el('status').textContent=String(e.message || e).replace(/^Error invoking remote method '[^']+': Error: /,'');}
        finally{if (lock) actionBusy = false;}
      }
      if(!bridge?.videoCloudStatus){el('status').textContent='请在更新后的桌面应用中使用视频云同步';host.querySelectorAll('button,select').forEach(n=>n.disabled=true);return()=>{};}
      el('toggle').onclick=()=>act(()=>bridge.videoCloudConfigure({enabled:!current.enabled}),true);
      el('interval').onclick=event=>{const button=event.target.closest('[data-hours]');if(button && !button.disabled)act(()=>bridge.videoCloudConfigure({intervalHours:Number(button.dataset.hours)}),true);};
      el('sync').onclick=()=>act(()=>bridge.videoCloudRun(false));el('read').onclick=()=>act(()=>bridge.videoCloudRun(true));
      el('export').onclick=()=>act(()=>bridge.videoCloudExport(),true);el('import').onclick=()=>act(()=>bridge.videoCloudImport(),true);
      const onDetailsToggle=()=>{if(detailsEl?.open && !disposed)syncDetails(current);};
      detailsEl?.addEventListener?.('toggle',onDetailsToggle);
      const unsubscribe=bridge.onVideoCloudStatus(render);
      const mediaObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
        if(disposed)return;
        mediaVisible=entries.some(entry=>entry.isIntersecting);
        if(mediaVisible && active)render(current);else stopPreview();
      }):null;
      mediaObserver?.observe(el('media'));
      act(()=>bridge.videoCloudStatus());
      const visibility=()=>{if(document.hidden)stopPreview();else if(active)render(current);};
      document.addEventListener('visibilitychange',visibility);
      const cleanup=()=>{disposed=true;unsubscribe?.();mediaObserver?.disconnect();detailsEl?.removeEventListener?.('toggle',onDetailsToggle);document.removeEventListener('visibilitychange',visibility);stopPreview();host.replaceChildren();};
      cleanup.setActive=next=>{
        if(disposed || active===!!next)return;
        active=!!next;
        if(active)render(current);else stopPreview();
      };
      return cleanup;
    },
  };
})(typeof window==='object'?window:this);
