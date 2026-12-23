import { AudioInputSource, type AudioEvent } from '@evenrealities/even_hub_sdk';
import { pcmS16LeBytesToSamples } from './even-event-router';

const RATE = 16000;
export const PRACTICE_SECONDS = 60;
/** Exclusive phone microphone lease. A failed/late bridge open must not leak frames to a meeting. */
export class PracticeMic {
  private buffer?: Int16Array;
  private count = 0;
  private opening?: Promise<boolean>;
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private ready = false;
  private unsafe = false;
  constructor(private readonly control: (open:boolean, source:AudioInputSource) => Promise<boolean>) {}
  get busy() { return !!(this.buffer || this.opening || this.closing || this.unsafe); }
  receive(audio: AudioEvent) {
    if (!this.ready || !this.buffer || audio.source !== AudioInputSource.Phone || !audio.audioPcm) return;
    const samples = pcmS16LeBytesToSamples(audio.audioPcm);
    const part = samples.subarray(0, this.buffer.length - this.count);
    this.buffer.set(part,this.count); this.count += part.length;
  }
  async start(limit:()=>void) {
    if (this.busy) throw new Error('mic busy');
    const buffer = this.buffer = new Int16Array(RATE * PRACTICE_SECONDS);
    this.count = 0;
    const open = this.opening = Promise.resolve().then(() => this.control(true,AudioInputSource.Phone));
    try {
      if (!await deadline(open) || this.buffer !== buffer) throw new Error('mic unavailable');
      this.ready = true;
      this.timer = setTimeout(limit,PRACTICE_SECONDS*1000);
    } catch {
      await this.stop(); throw new Error('mic unavailable');
    } finally { if (this.opening === open) this.opening = undefined; }
  }
  async stop(take = false):Promise<Int16Array> {
    clearTimeout(this.timer); this.ready = false;
    const output = take && this.buffer ? this.buffer.slice(0,this.count) : new Int16Array(0);
    this.buffer?.fill(0); this.count = 0;
    if (this.closing) { await this.closing; return output; }
    if (!this.buffer && !this.unsafe) return output;
    this.buffer = undefined;
    const open = this.opening;
    const close = async () => {
      this.unsafe = true;
      // Close immediately, then again after a pending host open. Never start a meeting while uncertain.
      const shut = () => Promise.resolve().then(() => this.control(false, AudioInputSource.Phone)).catch(()=>false);
      const initial = shut();
      if (open) await open.catch(()=>false);
      const ok = await initial;
      if (open || !ok) { if (!await shut()) return; }
      this.unsafe = false;
    };
    const closing = this.closing = close().finally(()=>{this.closing=undefined;});
    await deadline(closing);
    if (this.unsafe) throw new Error('mic close unconfirmed');
    return output;
  }
}
async function deadline<T>(promise:Promise<T>) {
  let timer:ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('mic timeout')),4000);})]); }
  finally { clearTimeout(timer); }
}
