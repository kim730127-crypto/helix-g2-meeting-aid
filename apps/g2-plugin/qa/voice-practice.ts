// Local-only fixture: synthetic PCM, simulated provider responses, memory-only bridge. No keys required.
import { AudioEvent, AudioInputSource, StartUpPageCreateResult, type EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { pcmWav } from '../../../packages/conversation-sdk/src/direct-providers';
import { bootstrap } from '../src/app';
import '../src/styles.css';
const callbacks=new Set<(event:EvenHubEvent)=>void>();
const memory=new Map<string,string>();
const mock={getLocalStorage:async(key:string)=>memory.get(key)??'',setLocalStorage:async(k:string,v:string)=>{memory.set(k,v);return true;},
 createStartUpPageContainer:async()=>StartUpPageCreateResult.success,textContainerUpgrade:async()=>true,shutDownPageContainer:async()=>true,
 onEvenHubEvent:(cb:(event:EvenHubEvent)=>void)=>{callbacks.add(cb);return ()=>callbacks.delete(cb);},
 audioControl:async(open:boolean,source?:AudioInputSource)=>{if(open) setTimeout(()=>{for(const cb of callbacks) cb({audioEvent:new AudioEvent({audioPcm:new Uint8Array(new Int16Array(16000).fill(800).buffer),source})} as EvenHubEvent);},30);return true;}};
let turn=0;
const response=(text:string)=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
const answer='먼저 소규모로 시범 운영을 하고 싶습니다.';
globalThis.fetch=async(url,init)=>{
 const path=String(url);
 if(path.endsWith('/audio/transcriptions'))return Response.json({text:answer});
 if(path.endsWith('/audio/speech'))return new Response(pcmWav(new Int16Array(8000)),{headers:{'content-type':'audio/wav'}});
 if(path.endsWith('/messages'))return Response.json({stop_reason:'end_turn',content:[{type:'text',text:'시범 운영을 마친 뒤 어떤 기준으로 확대를 결정할지 설명해 보세요.'}]});
 if(path.endsWith('/models'))return Response.json({data:[{id:'gpt-6.1-terra'},{id:'gpt-6-luna'}]});
 if(path.endsWith('/responses')){
   const body=JSON.parse(String(init?.body));
   const data=JSON.parse(body.input);
   if(body.text?.format?.name==='helix_document_check')return response(JSON.stringify({supported:true}));
   if(body.text?.format?.name==='helix_document_answer'){
     const studio=data.pages.find((p:{lines:{text:string}[]})=>p.lines.some(l=>l.text==='The studio opened in 2020.'));
     const match=studio && (/when.+studio.+open/iu.test(data.question)||(/what year|언제/iu.test(data.question)&&data.recent.some((q:string)=>/studio/iu.test(q))));
     return response(JSON.stringify({claims:match?[{page:studio.page,line:1,answer:'We opened our studio in 2020.'}]:[]}));
   }
   if(data.pages) return response(JSON.stringify({facts:data.pages.map((p:{page:number;text:string})=>({page:p.page,quote:p.text.trim(),question:'스튜디오는 언제 문을 열었나요?',en:'Our studio opened in 2020.'}))}));
   if(data.lines)return response(JSON.stringify({ids:/open|studio/iu.test(data.question)?[1]:[]}));
 }
 if(path.endsWith('/responses'))return response(JSON.parse(String(init?.body)).text?.format ? JSON.stringify({cards:[{source:1,topic:'Pilot',keywords:['시범 운영'],ko:answer,en:'I’d like to start with a small pilot.',followKo:'어떤 점이 가장 걱정되시나요?',followEn:'What concerns you most about the pilot?'}]}) : ++turn===1?'오늘 회의에서 어떤 의견을 전하고 싶으세요?':'처음부터 전면 도입하지 않고 시범 운영을 제안하시는 이유는 뭔가요?');
 throw new Error('Fixture only');
};
const root=document.querySelector<HTMLElement>('#app')!;
const {ui}=await bootstrap(root,mock,{search:'?glasses=answers-only'});
ui.selectTab('setup');
for(const id of ['openai-api-key','anthropic-api-key']) root.querySelector<HTMLInputElement>('#'+id)!.value='simulation';
const demo=document.createElement('p');demo.textContent='로컬 데모 · 가상 음성 및 모의 응답';root.querySelector('#voice-room')!.prepend(demo);
