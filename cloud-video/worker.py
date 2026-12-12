"""One-shot codec worker. Credentials/key enter via stdin, never command arguments."""
import base64
import json
import math
import os
import subprocess
import sys
import threading
from pathlib import Path
import codec
import fullframe
import stream_read


output_lock=threading.Lock()
def emit(event):
    with output_lock:
        print(json.dumps(event,ensure_ascii=False),flush=True)


def main():
    request=json.loads(sys.stdin.buffer.read())
    key=bytes.fromhex(request['key'])
    codec.require(len(key)==32,'invalid key')
    if request['operation']=='encode':
        out=Path(request['folder']);out.mkdir(parents=True,exist_ok=False)
        payload,meta=codec.seal(request['library'],key,request.get('parents',[]),request['device'])
        codec.atomic(out/'snapshot.bin',payload)
        packets=codec.packetize(payload,fullframe.BLOCK,fullframe.PROFILE)
        total_out=len(packets)*15
        # Pipe 128x72 raw grayscale frames directly into FFmpeg (9 KB/frame vs 1080p PNG disk round-trip).
        # Output -r 30 duplicates each 2fps frame to 15 frames including the final packet's full 0.5s duration.
        command=[os.environ.get('BIU_FFMPEG','ffmpeg'),'-v','error','-progress','pipe:1','-nostats',
            '-f','rawvideo','-pix_fmt','gray','-s',f'{fullframe.WIDTH}x{fullframe.HEIGHT}','-framerate','2','-i','pipe:0',
            '-vf','scale=1920:1080:flags=neighbor,format=yuv420p','-r','30',
            '-c:v','libx264','-preset','veryfast','-crf','18','-movflags','+faststart',str(out/'video.mp4')]
        process=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        def read_progress():
            try:
                for raw_line in process.stdout:
                    line=raw_line.decode('utf-8','ignore').strip()
                    if line.startswith('frame='):
                        try:
                            emit(dict(type='encode',frames=int(line.split('=',1)[1].strip()),total=total_out))
                        except ValueError:
                            pass
            except Exception:
                pass
        prog=threading.Thread(target=read_progress,daemon=True)
        prog.start()
        try:
            for index,packet in enumerate(packets):
                raw_frame=fullframe.render_grid(packet).tobytes()
                process.stdin.write(raw_frame)
                if index%8==0 or index==len(packets)-1:
                    emit(dict(type='encode',frames=index+1,total=len(packets)))
            process.stdin.close()
            prog.join()
            process.stdout.close()
            if process.wait():raise ValueError('video encoding failed')
        except Exception:
            try:process.stdin.close()
            except Exception:pass
            if process.poll() is None:process.kill()
            prog.join(timeout=2)
            try:process.stdout.close()
            except Exception:pass
            process.wait()
            raise
        emit(dict(type='result',snapshotId=codec.sha(payload)[:32],librarySha256=meta['librarySha256'],symbols=len(packets),duration=len(packets)/2))
    elif request['operation']=='decode':
        target=str(request.get('url',''))
        codec.require('://' not in target or target.startswith('https://'),'expected HTTPS URL or local file')
        proof=stream_read.restore(target,key,request['output'],request['snapshotId'],on_event=emit)
        emit(dict(type='result',**proof))
    else:raise ValueError('unsupported operation')

if __name__=='__main__':
    try:main()
    except Exception as error:
        # Avoid URLs, keys and snapshot bodies in the UI's diagnostic stream.
        emit(dict(type='error',message='视频编码或认证解码失败',kind=type(error).__name__))
        sys.exit(1)
