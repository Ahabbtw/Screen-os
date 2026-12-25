// Serves a page that tries to record the screen, and prints what happened.
const http = require('http');
const page = `<!doctype html><title>t</title><body style="margin:0"><button id=b style="font-size:40px;width:100vw;height:60vh">record</button><video id=v muted autoplay playsinline width=200></video><script>
const who=/Electron/.test(navigator.userAgent)?'electron':/Chrome/.test(navigator.userAgent)?'chrome':'safari';
const say=(m)=>fetch('/log',{method:'POST',body:who+': '+m});
say('loaded secure='+isSecureContext+' api='+!!(navigator.mediaDevices&&navigator.mediaDevices.getDisplayMedia));
window.go=async()=>{say('asking');try{const s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:60},audio:true});
const t=s.getVideoTracks()[0];v.srcObject=s;say('GOT '+t.readyState+' '+JSON.stringify(t.getSettings())+' audio='+s.getAudioTracks().map(a=>a.label+a.readyState));
await new Promise(r=>setTimeout(r,2500));const c=document.createElement('canvas');c.width=64;c.height=40;const x=c.getContext('2d');x.drawImage(v,0,0,64,40);const d=x.getImageData(0,0,64,40).data;const k=new Set();for(let i=0;i<d.length;i+=4)k.add([d[i]>>4,d[i+1]>>4,d[i+2]>>4].join());say('picture '+v.videoWidth+'x'+v.videoHeight+' colours='+k.size+' h264='+RTCRtpSender.getCapabilities('video').codecs.some(c=>/h264/i.test(c.mimeType)));
const p=new RTCPeerConnection();p.addTrack(t,s);p.onicecandidate=e=>e.candidate&&say('cand '+e.candidate.candidate);await p.setLocalDescription();}catch(e){say('ERR '+e.name+': '+e.message)}};b.onclick=go;</script>`;
http.createServer((q, r) => {
  if (q.url === '/log') { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { console.log(new Date().toISOString().slice(11, 19), b); r.end(); }); return; }
  r.setHeader('content-type', 'text/html'); r.end(page);
}).listen(8123);
