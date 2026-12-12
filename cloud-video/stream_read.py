"""Bounded streaming restore benchmark; requires an expected snapshot ID.

Only the authenticated requested snapshot is returned. Unread trailing frames
are deliberately not checked; this is a snapshot reader, not a whole-video audit.
"""
import argparse
import json
import os
import queue
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

import numpy as np
import codec
import fullframe as ff

CHUNK=65536
UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'


def _allowed_cdn(url):
    parsed=urlparse(url)
    host=parsed.hostname or ''
    return parsed.scheme=='https' and any(host==h or host.endswith('.'+h) for h in ('bilivideo.com','bilivideo.cn'))


class _CdnRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        codec.require(_allowed_cdn(newurl),'unexpected redirect')
        return super().redirect_request(req,fp,code,msg,headers,newurl)


_OPENER=urllib.request.build_opener(_CdnRedirectHandler())


def restore(source,key,output,expected,mode='stream',rate=0,timeout=120,on_event=lambda event: None):
    codec.require(mode in ('stream','whole'), 'invalid mode')
    codec.require(rate>=0 and timeout>0, 'invalid rate or timeout')
    codec.require(len(expected)==32 and all(c in '0123456789abcdef' for c in expected), 'expected snapshot ID required')
    started=time.monotonic()
    stats=dict(mode=mode,rateBytesPerSecond=rate,receivedBytes=0,totalBytes=None)
    stop=threading.Event()
    errors=[]
    worker=None
    reader=None
    process=None
    response_lock=threading.Lock()
    active_response=[None]
    progress_at=[time.monotonic()]
    def close_active_response():
        with response_lock:
            resp=active_response[0]
            active_response[0]=None
        if resp is not None:
            try:
                raw_sock=getattr(getattr(resp,'fp',None),'raw',None)
                sock=getattr(raw_sock,'_sock',None)
                if sock is not None:sock.close()
            except Exception:pass
            try:resp.close()
            except Exception:pass
    def watch_progress():
        while not stop.wait(min(timeout, 1)):
            if time.monotonic()-progress_at[0]>timeout:
                stop.set()
                close_active_response()
    watchdog=threading.Thread(target=watch_progress,daemon=True)
    watchdog.start()

    def chunks():
        if str(source).startswith('https://'):
            codec.require(_allowed_cdn(source), 'expected Bilibili CDN URL')
            request=urllib.request.Request(source,headers={'Referer':'https://www.bilibili.com/','User-Agent':UA})
            response=_OPENER.open(request,timeout=min(timeout,15))
            codec.require(_allowed_cdn(response.url), 'unexpected redirect')
            total=response.headers.get('Content-Length')
            stats['totalBytes']=int(total) if total else None
        else:
            response=open(source,'rb')
            stats['totalBytes']=Path(source).stat().st_size
        with response_lock:
            if stop.is_set():
                response.close()
                return
            active_response[0]=response
        try:
            body_start=time.monotonic()
            last_emit=0.0
            while not stop.is_set():
                data=response.read(CHUNK)
                if not data:break
                now=time.monotonic()
                stats.setdefault('firstByteSeconds',round(now-started,4))
                stats['receivedBytes']+=len(data)
                if last_emit==0.0 or now-last_emit>=0.15 or (stats['totalBytes'] and stats['receivedBytes']>=stats['totalBytes']):
                    last_emit=now
                    on_event(dict(type='download', bytes=stats['receivedBytes'], total=stats['totalBytes']))
                if rate:
                    delay=stats['receivedBytes']/rate-(now-body_start)
                    if delay>0 and stop.wait(delay):break
                yield data
        finally:
            close_active_response()

    verified=False
    try:
        # Small probe and one decode thread avoid buffering seconds of video.
        # Drop chroma before scaling so only luma is resampled to 640x360.
        command=[os.environ.get('BIU_FFMPEG','ffmpeg'),'-v','error','-probesize','32768','-analyzeduration','0',
            '-threads','1','-i','pipe:0','-an','-vf','fps=4,format=gray,scale=640:360:flags=fast_bilinear',
            '-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1']
        process=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        def feed():
            try:
                for data in chunks():
                    view=memoryview(data)
                    while view and not stop.is_set():
                        n=process.stdin.write(view)
                        if not n:raise BrokenPipeError()
                        view=view[n:]
            except Exception as e:
                if not stop.is_set():errors.append(e)
            finally:
                try:process.stdin.close()
                except Exception:pass
        worker=threading.Thread(target=feed,daemon=True)
        worker.start()
        # Windows select() cannot monitor subprocess pipes. A bounded reader
        # thread also lets the main loop honor the deadline while FFmpeg stalls.
        decoded=queue.Queue(maxsize=2)
        def deliver(frame):
            while not stop.is_set():
                try:decoded.put(frame,timeout=.1);return
                except queue.Full:pass
        frame_bytes=640*360
        def read_frames():
            try:
                while not stop.is_set():
                    buf=bytearray(frame_bytes)
                    mv=memoryview(buf)
                    filled=0
                    while filled<frame_bytes and not stop.is_set():
                        n=process.stdout.readinto(mv[filled:])
                        if not n:break
                        filled+=n
                    if filled<frame_bytes:break
                    deliver(buf)
            except Exception as e:
                if not stop.is_set():errors.append(e)
            finally:deliver(b'')
        reader=threading.Thread(target=read_frames,daemon=True)
        reader.start()
        frames=0
        prev_grid=None
        with codec.StreamDecoder(expected,ff.BLOCK,ff.PROFILE) as stream_dec:
            while not stop.is_set():
                try:data=decoded.get(timeout=.1)
                except queue.Empty:continue
                if not data:break
                frames+=1
                progress_at[0]=time.monotonic()
                on_event(dict(type='frame', frame=frames, mediaSeconds=frames/4))
                stats.setdefault('firstFrameSeconds',round(time.monotonic()-started,4))
                pixels=np.frombuffer(data,dtype=np.uint8).reshape(360,640)
                grid=ff.extract_grid(pixels)
                del pixels
                if grid is None:continue
                # 2fps carrier sampled at 4fps repeats ~50% of frames identically; skip duplicate RS decode.
                if prev_grid is not None and np.array_equal(grid,prev_grid):continue
                prev_grid=grid
                for packet in ff.decode_grid(grid):
                    added,needed,payload=stream_dec.add_packet(packet)
                    if not added:continue
                    on_event(dict(type='symbol', symbols=len(stream_dec.symbols), needed=needed))
                    if payload is None:continue
                    raw,meta=codec.unseal(payload,key)
                    codec.require(not stop.is_set(),'stream deadline exceeded')
                    codec.atomic(output,raw)
                    stats.update(symbols=len(stream_dec.symbols),scannedFrames=frames,librarySha256=codec.sha(raw),libraryBytes=len(raw),verifiedSeconds=round(time.monotonic()-started,4),mediaSecondsScanned=frames/4)
                    verified=True
                    stop.set()
                    break
        if not verified:
            if errors:raise errors[0]
            raise ValueError('timeout or insufficient authenticated stream data')
    finally:
        stop.set()
        close_active_response()
        watchdog.join(timeout=2)
        reader_alive=False
        if process:
            # This disposable decoder has no output to flush after authentication.
            # SIGTERM can block flushing its unread raw-frame pipe.
            if process.poll() is None:process.kill()
            process.wait()
            try:
                if reader:
                    reader.join(timeout=2)
                    reader_alive=reader.is_alive()
            finally:
                try:process.stdout.close()
                except Exception:pass
        worker_alive=False
        if worker:
            worker.join(timeout=6)
            worker_alive=worker.is_alive()
        if not verified:
            codec.require(not reader_alive,'decoder worker did not stop')
            codec.require(not worker_alive,'network worker did not stop')
    stats['closedSeconds']=round(time.monotonic()-started,4)
    stats['downloadFraction']=round(stats['receivedBytes']/stats['totalBytes'],4) if stats['totalBytes'] else None
    stats['snapshotId']=expected
    on_event(dict(type='verified', **stats))
    stats['passed']=True
    return stats
