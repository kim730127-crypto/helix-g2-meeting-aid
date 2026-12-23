import { DEFAULT_COPILOT_MODEL, LiveDocument, VoicePractice, type BriefingFact, type BriefingPage } from '@helix/conversation-sdk';
import { agendaPackProblem } from './config';
import type { G2ConversationController } from './controller';

export const briefingMarkup=`<div id="briefing" data-no-persist>
 <p>공개 자료를 고르면 회의 중 질문에 맞는 영어 답변과 쪽 번호를 안경에 표시합니다. 리허설은 선택입니다.</p>
 <fieldset id="brief-controls"><legend>PPTX 또는 텍스트 PDF 선택</legend>
 <input type="file" id="brief-file" aria-label="발표자료 선택" accept=".pptx,.pdf">
 <p class="field-note">한 파일 · 20 MiB · 100쪽 이내. 이미지와 도표는 읽지 못할 수 있습니다. 표 순서와 숨은 글자를 확인하세요.</p>
 <div id="brief-pages"></div>
 <div id="brief-confirm" hidden>
 <p>외부 전송이 허용된 공개 자료만 사용하세요. 연구·시험 결과, CRO·IND, 계약, 인사, 재무·회계, 기밀은 제외하세요. 녹음과 전송 전 참석자 동의가 필요합니다.</p>
 <label class="toggle"><input type="checkbox" id="brief-consent" autocomplete="off"><span>질문마다 OpenAI(${DEFAULT_COPILOT_MODEL})에 답변 생성과 검증을 최대 두 번 요청합니다. 선택 본문과 질문, 최근 대화(최대 4건, 1,000자)를 OpenAI에 보냅니다. 예상 문답을 만들 때도 선택 본문을 보냅니다. 전송 권한과 API 요금을 확인했습니다.</span></label>
 <button type="button" id="brief-direct" class="button button-primary">선택한 자료로 바로 회의 준비</button>
 <button type="button" class="button button-secondary" id="brief-prepare">선택 사항 · 리허설 질문 먼저 만들기</button></div>
 <div id="brief-review" hidden><p>연습할 질문을 선택하세요. 회의에서는 선택한 쪽 전체를 근거로 새 답변을 만듭니다.</p><div id="brief-facts"></div>
 <button type="button" id="brief-use" class="button button-primary">자료 연결하고 선택한 질문으로 연습 준비</button></div>
 </fieldset>
 <div id="brief-attached" hidden>
 <p>Meeting 모드와 OpenAI Responses를 선택하세요. OpenAI 키를 입력한 뒤 Connect, Listen 순으로 누르세요. 영어 답변은 AI 초안입니다. 휴대폰에서 근거 원문을 확인하세요.</p>
 <label class="toggle"><input type="checkbox" id="brief-opinions" autocomplete="off"><span>저장한 리허설 의견도 사용 · Meeting prep 내용을 먼저 확인하세요.</span></label>
 <p class="field-note">자동 응답은 질문 감지와 자동 답변을 켜야 작동합니다. 회의 음성과 기록은 기존 전사·저장 설정을 따릅니다. Stop을 누르면 자료 연결과 답변 초안을 지웁니다. 저장한 의견은 그대로 남습니다.</p>
 </div>
 <button type="button" class="button button-quiet" id="brief-clear" hidden>자료 지우기</button>
 </div><p id="brief-status" role="status"></p>`;

export function mountBriefing(root:HTMLElement,host:Pick<G2ConversationController,'registerBriefing'|'meetingBusy'>){
 const get=<T extends HTMLElement=HTMLElement>(name:string)=>root.querySelector<T>('#brief-'+name)!;
 const file=get<HTMLInputElement>('file'),consent=get<HTMLInputElement>('consent'),controls=get<HTMLFieldSetElement>('controls');
 const opinions=get<HTMLInputElement>('opinions');
 let attached:BriefingPage[]=[];
 const show=(msg:string)=>{get('status').textContent=msg;};
 let pending:AbortController|undefined, approved:BriefingFact[]=[], pages:(()=>BriefingPage|undefined)[]=[], facts:(()=>BriefingFact|undefined)[]=[];
 function discardDraft(){get('review').hidden=true;get('facts').replaceChildren();facts=[];}
 function reset(){
  pending?.abort();pending=undefined;attached=[];opinions.checked=false;opinions.disabled=false;get('attached').hidden=true; approved=[];pages=[];discardDraft();get('pages').replaceChildren();
  controls.hidden=false;controls.disabled=false;get('clear').hidden=true;file.value='';consent.checked=false;get('confirm').hidden=true;show('');
 }
 host.registerBriefing({take:()=>attached.length?{pages:attached,opinions:opinions.checked}:undefined,clear:reset});
 function option(parent:string,lines:string[],onChange:()=>void){
  const box=document.createElement('input');box.type='checkbox';box.autocomplete='off';box.onchange=onChange;
  const label=document.createElement('label');label.className='toggle';const span=document.createElement('span');
  for(const line of lines){const row=document.createElement('span');row.textContent=line;span.append(row);}
  label.append(box,span);get(parent).append(label);return box;
 }
 const selection=()=>pages.flatMap(read=>read()??[]);
 function changed(){
  discardDraft();consent.checked=false;const list=selection();show(`선택 ${list.length}/12쪽 · ${list.reduce((n,p)=>n+p.text.length,0)}/16000자`);
 }
 get('clear').onclick=()=>{if(host.meetingBusy)return show('회의를 종료하면 연결한 자료를 지웁니다.');reset();};
 file.onchange=async()=>{
  const item=file.files?.[0];reset();if(!item)return;
  if(host.meetingBusy)return show('회의 종료 후 자료를 선택하세요.');
  if(item.size>20*1024*1024 || !/\.(pdf|pptx)$/iu.test(item.name))return show('20 MiB 이하의 PPTX 또는 PDF를 선택하세요. 구형 PPT는 PPTX로 저장하세요.');
  const job=pending=new AbortController(),signal=job.signal; get('clear').hidden=false;show('휴대폰에서 본문을 읽는 중입니다.');
  try {
   const bytes=new Uint8Array(await item.arrayBuffer());signal.throwIfAborted();
   const doc=/\.pdf$/iu.test(item.name)?await (await import('./pdf-local')).extractPdfText(bytes,{signal,maxPages:100}):await (await import('./pptx-local')).extractPptxText(bytes,signal);
   signal.throwIfAborted();
   if((doc.pageCount??0)>100 || [...doc.pages].reduce((n,p)=>n+p.text.length,0)>500000)return show('100쪽, 본문 50만 자 이내로 줄여 주세요.');
   if(!doc.pages.length)return show('읽을 본문이 없습니다. 텍스트가 있는 자료를 선택하세요.');
   pages=doc.pages.map(p=>{
    const box=option('pages',[`p.${p.page}`,p.text],changed);
    if(agendaPackProblem(p.text)||/[\p{Cf}\u0000]/u.test(p.text)){box.disabled=true;box.parentElement!.lastElementChild!.textContent=`p.${p.page} · 숨은 문자나 인증 정보 의심으로 제외`;}
    return ()=>box.checked&&!box.disabled?p:undefined;
   });
   get('confirm').hidden=false;show(`총 ${doc.pageCount}쪽 중 본문 ${pages.length}쪽 · 사용할 쪽을 선택하세요.`);
  }catch{if(!signal.aborted)show('자료를 읽지 못했습니다. 암호·용량·파일 형식을 확인하거나 텍스트 PDF로 저장하세요.');}
  finally{if(pending===job)pending=undefined;}
 };
 function attach(chosen:BriefingFact[]){
  const list=selection();
  if(host.meetingBusy||pending)return show('현재 작업을 먼저 마쳐 주세요.');
  if(!list.length||list.length>12||list.reduce((n,p)=>n+p.text.length,0)>16000)return show('1~12쪽, 16,000자 이내로 선택하세요.');
  if(!consent.checked)return show('본문과 전송 범위를 확인해 주세요.');
  try {new LiveDocument({pages:list,opinions:false}).close();}
  catch {return show('숨은 문자, 지시문, 인증 정보 또는 너무 긴 본문이 있습니다. 다른 쪽을 선택하세요.');}
  reset();attached=list.map(({page,text})=>({page,text}));approved=chosen;
  controls.hidden=true;get('clear').hidden=false;get('attached').hidden=false;
  show('회의 자료 연결 완료 · '+attached.map(p=>'p.'+p.page).join(', ')+(chosen.length?' · 연습 질문 '+chosen.length+'건':''));
 }
 get('direct').onclick=()=>attach([]);
 get('prepare').onclick=async()=>{
  const list=selection(),key=root.querySelector<HTMLInputElement>('#openai-api-key')!.value.trim();
  if(host.meetingBusy || pending)return;
  if(!key)return show('아래 API keys에 OpenAI 키를 입력하세요.');
  if(!list.length||list.length>12||list.reduce((n,p)=>n+p.text.length,0)>16000)return show('1~12쪽, 16,000자 이내로 선택하세요.');
  if(!consent.checked)return show('본문과 전송 범위를 확인해 주세요.');
  try {new LiveDocument({pages:list,opinions:false}).close();}
  catch {return show('본문을 확인하고 다른 쪽을 선택하세요.');}
  discardDraft();const job=pending=new AbortController();const timer=setTimeout(()=>job.abort(),45000);
  controls.disabled=true; show('OpenAI가 예상 질문과 영어 답변을 만들고 있습니다.');
  try {
   const draft=await new VoicePractice(key,'').prepare(list,job.signal);job.signal.throwIfAborted();
   facts=draft.filter(f=>!agendaPackProblem(f.en+' '+f.question)).map(f=>{
    const box=option('facts',[`p.${f.page} 원문`,f.quote,f.question,f.en],()=>{});return ()=>box.checked?f:undefined;
   });
   get('review').hidden=!facts.length;show(facts.length?`검토할 문답 ${facts.length}건 · 아직 회의에 쓰지 않습니다.`:'원문과 대조할 수 있는 문답이 없습니다. 다른 쪽을 선택하세요.');
  }catch{if(pending===job)show('문답을 만들지 못했습니다. 키와 네트워크를 확인하세요.');}
  finally{clearTimeout(timer);if(pending===job){pending=undefined;controls.disabled=false;}}
 };
 get('use').onclick=()=>{
  if(host.meetingBusy || pending || !consent.checked)return show('회의 전 전송 범위를 확인하세요.');
  const chosen=facts.flatMap(read=>read()??[]);if(!chosen.length)return show('검토를 마친 문답을 선택하세요.');
  attach(chosen);
 };
 return {lock:(locked:boolean)=>{opinions.disabled=locked;},approved:()=>approved, pending:()=>!!pending, unfinished:()=>!attached.length && !get('clear').hidden, cancel:()=>{if(pending)reset();}};
}
