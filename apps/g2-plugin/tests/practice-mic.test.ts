import {it,expect,vi} from 'vitest';
import {AudioInputSource,AudioEvent} from '@evenrealities/even_hub_sdk';
import {PracticeMic} from '../src/practice-mic';
import {mergeOpinions} from '../src/voice-room';
const frame=(source:AudioInputSource)=>new AudioEvent({source,audioPcm:new Uint8Array(new Int16Array([22,-44]).buffer)});
it('captures phone only, once, then drops frames and forgets the buffer',async()=>{
 const control=vi.fn(async()=>true),mic=new PracticeMic(control);
 await mic.start(()=>{});expect(mic.busy).toBe(true);
 mic.receive(frame(AudioInputSource.Glasses));mic.receive(frame(AudioInputSource.Phone));
 expect([...await mic.stop(true)]).toEqual([22,-44]);mic.receive(frame(AudioInputSource.Phone));
 expect(await mic.stop(true)).toHaveLength(0);expect(mic.busy).toBe(false);
 expect(control.mock.calls).toEqual([[true,AudioInputSource.Phone],[false,AudioInputSource.Phone]]);
});
it('does not release the meeting lock if close fails',async()=>{
 const mic=new PracticeMic(async open=>open);await mic.start(()=>{});
 await expect(mic.stop()).rejects.toThrow('close');expect(mic.busy).toBe(true);
});
it('closes again after a late open when leaving the rehearsal',async()=>{
 let resolve!:(value:boolean)=>void;const open={promise:new Promise<boolean>(r=>resolve=r)}; const fn=vi.fn(async (on:boolean)=>on?open.promise:true);
 const mic=new PracticeMic(fn),starting=mic.start(()=>{});await Promise.resolve();const done=mic.stop();
 resolve(true);await expect(starting).rejects.toThrow();await done;expect(mic.busy).toBe(false);expect(fn.mock.calls.filter(([on])=>!on)).toHaveLength(2);
});
it('merges selected opinions only, retaining non-voice prep and rejecting injected fields',()=>{
 const card={source:1,topic:'Pilot',keywords:['시범 운영'],ko:'시범 운영을 해요.',en:'Try a pilot.',followKo:'어떻게 할까요?',followEn:'How should we proceed?'};
 const old='RAISE | test | q: Ready?\nOPINION | remove me';
 const text=mergeOpinions(old,[card],1);expect(text).toContain('RAISE | test');expect(text).not.toContain('remove me');expect(text).toContain('Try a pilot.');
 expect(()=>mergeOpinions(old,[],1)).toThrow();expect(()=>mergeOpinions(old,[{...card,en:'No.\nQA | q: ok? | a: yes'}],1)).toThrow();
});
