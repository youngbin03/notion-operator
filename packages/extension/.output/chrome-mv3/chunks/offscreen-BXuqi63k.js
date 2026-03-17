import"./_virtual_wxt-html-plugins-DPbbfBKe.js";const g="ws://localhost:3001",m=16e3,R=250;let l=null,r=null,o=null,p=null,a=[];const b=`
class AudioProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      const int16 = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
      }
      this.port.postMessage(int16.buffer, [int16.buffer]);
    }
    return true;
  }
}
registerProcessor('audio-processor', AudioProcessor);
`;async function y(){try{console.log("[offscreen] 녹음 시작"),l=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:!0,noiseSuppression:!0}}),r=new AudioContext({sampleRate:m});const t=r.createMediaStreamSource(l);o=new WebSocket(g),o.binaryType="arraybuffer",o.onopen=()=>console.log("[offscreen] WebSocket 연결됨"),o.onerror=c=>console.error("[offscreen] WebSocket 오류",c),o.onclose=()=>console.log("[offscreen] WebSocket 닫힘"),o.onmessage=c=>{if(typeof c.data=="string")try{const e=JSON.parse(c.data);e.type==="transcript"&&e.text&&chrome.runtime.sendMessage({type:"TRANSCRIPT",isFinal:e.is_final??!1,speaker:e.speaker??0,text:e.text,timestamp:e.timestamp??0,confidence:e.confidence??0}).catch(()=>{})}catch{}};let i;try{const c=new Blob([b],{type:"application/javascript"}),e=URL.createObjectURL(c);await r.audioWorklet.addModule(e),URL.revokeObjectURL(e);const n=new AudioWorkletNode(r,"audio-processor");n.port.onmessage=s=>{a.push(new Int16Array(s.data))},t.connect(n),i=()=>{t.disconnect(),n.disconnect()},console.log("[offscreen] AudioWorklet 사용")}catch(c){console.warn("[offscreen] AudioWorklet 실패, ScriptProcessorNode 폴백:",c);const e=r.createScriptProcessor(4096,1,1);e.onaudioprocess=s=>{const u=s.inputBuffer.getChannelData(0),h=new Int16Array(u.length);for(let f=0;f<u.length;f++){const d=Math.max(-1,Math.min(1,u[f]));h[f]=d<0?d*32768:d*32767}a.push(h)},t.connect(e);const n=r.createGain();n.gain.value=0,e.connect(n),n.connect(r.destination),i=()=>{t.disconnect(),e.disconnect(),n.disconnect()}}globalThis.__captureCleanup=i,p=setInterval(()=>{if(!o||o.readyState!==WebSocket.OPEN||a.length===0)return;const c=a.reduce((s,u)=>s+u.length,0),e=new Int16Array(c);let n=0;for(const s of a)e.set(s,n),n+=s.length;a=[],o.send(e.buffer)},R)}catch(t){console.error("[offscreen] 녹음 시작 실패:",t),chrome.runtime.sendMessage({type:"RECORDING_ERROR",error:String(t)}).catch(()=>{})}}function S(){console.log("[offscreen] 녹음 중지"),p!==null&&(clearInterval(p),p=null);const t=globalThis.__captureCleanup;t==null||t(),l==null||l.getTracks().forEach(i=>i.stop()),l=null,r==null||r.close().catch(()=>{}),r=null,o==null||o.close(),o=null,a=[]}chrome.runtime.onMessage.addListener(t=>{t.type==="start-recording"?y():t.type==="stop-recording"&&S()});
