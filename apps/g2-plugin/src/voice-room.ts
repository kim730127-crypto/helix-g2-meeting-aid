import { briefingMarkup, mountBriefing } from './briefing-panel';
import { VoicePractice, validatePracticeCard, parseAgendaPack, formatAgendaPack, type PracticeCard, type PracticeTurn } from '@helix/conversation-sdk';
import { agendaPackProblem } from './config';
import type { G2ConversationController } from './controller';
import { PRACTICE_SECONDS } from './practice-mic';

export const voiceRoomMarkup = `
<section id="voice-room" class="config-group" data-no-persist lang="ko" aria-labelledby="voice-heading">
  <div class="config-group-heading"><h3 id="voice-heading">발표자료로 바로 회의</h3><p>질문에 맞춰 영어 답변 생성</p></div>
  <div id="voice-before">
    ${briefingMarkup}
    <details id="practice-optional"><summary>선택 사항 · 한국어 음성 리허설</summary>
    <p>회의 전에 휴대폰으로 연습하세요. OpenAI가 한국어로 묻고, Claude는 답변에서 보완할 점을 짚어 줍니다.</p>
    <p class="field-note">아래 API keys에 두 키를 입력하세요. OpenAI에 음성과 대화가, Claude에 확인한 직전 문답이 전송됩니다. AI 합성 음성이며 두 서비스의 API 요금이 발생합니다. 기밀·계약·보호자료는 말하지 마세요. 회의 녹음·전송 전에 참석자 동의를 받으세요.</p>
    <label class="toggle"><input type="checkbox" id="voice-consent"><span>전송 범위와 요금을 확인했습니다.</span></label>
    <button type="button" class="button button-primary" id="voice-start">음성 리허설 시작</button></details>
  </div>
  <p id="voice-status" role="status" aria-live="polite"></p>
  <div id="voice-active" hidden>
    <div id="voice-talk">
      <p class="voice-tag" id="voice-count"></p><p id="voice-question"></p>
      <div class="button-row">
        <button type="button" id="voice-record" class="button button-primary">말하기</button>
        <button type="button" id="voice-replay" class="button button-secondary">다시 듣기</button>
        <button type="button" id="voice-retry" class="button button-secondary">질문 다시 받기</button>
      </div>
      <div id="voice-check" hidden>
        <label>내 답변 · 잘못 들은 부분만 고치세요<textarea id="voice-reply" rows="3" maxlength="1600" autocomplete="off" spellcheck="false"></textarea></label>
        <button type="button" class="button button-primary" id="voice-next">답변 확인 · 조언 받기</button>
      </div>
      <div id="voice-advice" hidden><strong>Claude 조언</strong><p id="voice-tip" aria-live="polite"></p></div>
      <button type="button" id="voice-summary" class="button button-secondary">확인한 답변으로 영어 발언 정리</button>
    </div>
    <div id="voice-review" hidden>
      <p>직접 말한 내용과 대조한 뒤 회의에서 쓸 항목만 선택하세요. 조건과 숫자를 확인하고 비공개 양보선은 빼세요.</p>
      <div id="voice-cards"></div>
      <p class="field-note">저장하면 기존 OPINION만 교체합니다. 나머지 안건은 유지합니다. 자료를 연결했다면 저장한 의견 사용을 따로 켜세요. 자료 답변은 원문에서 새로 만듭니다. 미정 질문에는 확인 후 답하겠다는 문구가 뜹니다.</p>
      <button type="button" id="voice-apply" class="button button-primary">선택한 발언으로 교체·저장</button>
      <button type="button" id="voice-back" class="button button-secondary">연습 계속하기</button>
    </div>
    <button type="button" id="voice-end" class="button button-quiet">종료 · 연습 내용 지우기</button>
  </div>
</section>`;

/** Only selected, visible records may enter Meeting prep. No partial saves or implicit truncation. */
export function mergeOpinions(previous:string, selected:PracticeCard[], count:number) {
  if (!selected.length) throw new Error('select');
  const kept = previous.split(/\r?\n/u).filter(line => !/^\s*(opinion|의견)\s*\|/iu.test(line)).join('\n').trim();
  const entries = selected.map((card,i) => {
    const c = validatePracticeCard(card,count);
    return {id:`v${i}`,kind:'opinion' as const, topic:c.topic,keywords:c.keywords,answerEn:c.en,answerKo:c.ko,askEn:c.followEn,askKo:c.followKo};
  });
  const text = [kept,formatAgendaPack({entries})].filter(Boolean).join('\n');
  const parsed = parseAgendaPack(text);
  if (text.length>20000 || agendaPackProblem(text) || parsed.errors.length || formatAgendaPack({entries:parsed.pack.entries.slice(-entries.length)}) !== formatAgendaPack({entries})) throw new Error('invalid');
  return text;
}

type Host = Pick<G2ConversationController,'registerBriefing'|'meetingBusy'|'beginPractice'|'recordPractice'|'finishPracticeReply'|'endPractice'|'agendaPackText'|'setAgendaPack'>;
export function mountVoiceRoom(root: HTMLElement, host:Host, refresh:()=>void, make=(o:string,a:string)=>new VoicePractice(o,a)) {
  const el = <T extends HTMLElement=HTMLElement>(id:string)=>root.querySelector<T>(`#${id}`)!;
  const btn = (name:string)=>el<HTMLButtonElement>('voice-'+name);
  const input = (id:string)=>el<HTMLInputElement>(id);
  const status = (s:string)=>{ el('voice-status').textContent=s; };
  const reply = el<HTMLTextAreaElement>('voice-reply');
  const consent = input('voice-consent');
  const brief=mountBriefing(root,host);
  const turns:PracticeTurn[]=[];
  let api:VoicePractice|undefined, epoch=0, busy=false, recording=false, question='', audio:HTMLAudioElement|undefined, url='', saving=false;
  const pending = new Set<AbortController>();
  let reviewers:(()=>PracticeCard|undefined)[]=[];
  const stopSound=()=>{ audio?.pause(); audio=undefined; if(url) URL.revokeObjectURL(url); url=''; };
  function paint() {
    el('voice-heading').textContent=api?'한국어 음성 리허설':'발표자료로 바로 회의';
    el('voice-heading').nextElementSibling!.textContent=api?'OpenAI 상대역 · Claude 코치':'질문에 맞춰 영어 답변 생성';
    el('voice-before').hidden=!!api; el('voice-active').hidden=!api;
    btn('start').disabled=busy || !consent.checked;
    const fact=brief.approved()[turns.length];
    el('voice-count').textContent=`OpenAI · ${turns.length+1}번째 질문${fact?' · p.'+fact.page:''}`;
    el('voice-question').textContent=question;
    btn('record').hidden=!question; btn('record').disabled=busy;
    btn('record').textContent=recording?'답변 끝내기':reply.value?'다시 말하기':'말하기';
    btn('record').setAttribute('aria-pressed',String(recording));
    btn('replay').hidden=!question || recording; btn('replay').disabled=busy;
    btn('retry').hidden=!!question || busy || turns.length>=20;
    btn('summary').hidden=!turns.length || recording || !!reply.value;
    btn('summary').disabled=busy;
    btn('next').disabled=busy; reply.disabled=busy;
    btn('apply').disabled=busy; btn('back').disabled=busy; btn('end').disabled=saving;
  }
  async function request<T>(fn:(signal:AbortSignal)=>Promise<T>,ms=30000) {
    const abort=new AbortController(); pending.add(abort);
    const timer=setTimeout(()=>abort.abort(),ms);
    try { const result=await fn(abort.signal); abort.signal.throwIfAborted(); return result; }
    finally { clearTimeout(timer); pending.delete(abort); }
  }
  async function end(message='리허설을 종료했습니다. 저장한 안건은 그대로입니다.') {
    if (!api || saving) return;
    epoch++; for(const job of pending) job.abort(); stopSound();
    turns.length=0; reviewers=[]; question=''; reply.value=''; consent.checked=false;
    el('voice-cards').replaceChildren(); el('voice-tip').textContent=''; el('voice-advice').hidden=true;
    el('voice-review').hidden=true; el('voice-talk').hidden=false; el('voice-check').hidden=true;
    recording=false; api=undefined; busy=true; paint();
    try { await host.endPractice(); status(message); }
    catch { status('마이크 종료를 확인하지 못했습니다. 앱을 닫고 다시 여세요.'); }
    finally { busy=false; paint(); }
  }
  async function run(job:(id:number,svc:VoicePractice)=>Promise<void>, error:string) {
    if (!api || busy) return;
    const id=epoch; busy=true; paint();
    try { await job(id,api); } catch { if(id===epoch) status(error); }
    finally { if(id===epoch) { busy=false;paint(); } }
  }
  async function speak(id:number,svc:VoicePractice) {
    stopSound(); status('질문을 음성으로 준비하고 있습니다.');
    try {
      const blob=await request(s=>svc.speech(question,s),15000);
      if(id!==epoch) return;
      url=URL.createObjectURL(blob); audio=new Audio(url);
      await audio.play();
      if(id===epoch) status('질문을 듣고 말하기를 누르세요.');
    } catch { if(id===epoch) status('음성 재생이 안 됩니다. 질문을 읽거나 다시 듣기를 누르세요.'); }
  }
  async function ask(id:number,svc:VoicePractice) {
    stopSound(); question=''; paint(); status('OpenAI가 다음 질문을 준비하고 있습니다.');
    const fact=brief.approved()[turns.length];
    const q=fact?.question ?? await request(s=>svc.ask([...turns],s));
    if(id!==epoch) return;
    if(q.length>240 || agendaPackProblem(q)) throw new Error('unsafe');
    question=q; paint(); await speak(id,svc);
  }
  const askError='OpenAI 질문을 받지 못했습니다. 키와 네트워크를 확인하고 다시 시도하세요.';
  consent.onchange=paint;
  btn('start').onclick=()=>{
    if(api || busy || !consent.checked) return;
    if(brief.pending() || brief.unfinished()) return status('먼저 자료를 연결하거나 지워 주세요.');
    const o=input('openai-api-key').value.trim(),a=input('anthropic-api-key').value.trim();
    if(!o || !a) return status('Setup의 API keys에서 OpenAI와 Anthropic 키를 모두 입력하세요.');
    if(!host.beginPractice(()=>void end())) return status('회의를 먼저 종료하고 마이크가 꺼진 뒤 다시 시작하세요.');
    api=make(o,a); epoch++; void run(ask,askError);
  };
  btn('retry').onclick=()=>void run(ask,askError);
  btn('replay').onclick=()=>{if(audio) {audio.currentTime=0; void audio.play().catch(()=>status('기기에서 음성 재생을 허용하세요.'));} else void run(speak,askError);};
  btn('record').onclick=()=>void run(async(id,svc)=>{
    stopSound();
    if(!recording) {
      status('휴대폰 마이크를 여는 중입니다.');
      await host.recordPractice(()=>{if(id===epoch && recording) btn('record').click();});
      if(id!==epoch) return;
      recording=true; el('voice-check').hidden=true; status(`녹음 중 · 최대 ${PRACTICE_SECONDS}초. 말을 마치면 답변 끝내기를 누르세요.`); return;
    }
    recording=false; status('OpenAI가 한국어 답변을 받아쓰고 있습니다.');
    el('voice-check').hidden=!reply.value;
    const pcm=await host.finishPracticeReply();
    try {
      if(id!==epoch) return;
      if(pcm.length<3200 || !pcm.some(n=>Math.abs(n)>60)) return status('목소리가 들리지 않았습니다. 마이크 권한을 확인하고 다시 말해 주세요.');
      const text=await request(s=>svc.transcribe(pcm,s));
      if(id!==epoch) return;
      if(!text.trim() || text.length>1600 || agendaPackProblem(text)) return status('입력이 너무 길거나 비어 있거나 인증 정보처럼 보입니다. 다시 말해 주세요.');
      reply.value=text; el('voice-check').hidden=false;
      status('받아쓴 내용을 확인하세요. 확인하면 이 문답을 Claude에도 보냅니다.');
    } finally { pcm.fill(0); }
  },'마이크 또는 받아쓰기가 실패했습니다. 권한과 OpenAI 키를 확인하세요.');
  btn('next').onclick=()=>{
    const answer=reply.value.trim();
    if(!api || busy || recording || !question || !answer || answer.length>1600 || agendaPackProblem(answer)) return status('인증 정보가 없는 답변을 확인해 주세요.');
    const turn={question,reply:answer}; turns.push(turn); reply.value=''; el('voice-check').hidden=true;
    const id=epoch,svc=api; el('voice-advice').hidden=false;
    el('voice-tip').textContent='직전 답변을 검토하고 있습니다.';
    void request(s=>svc.coach(turn,s),20000).then(t=>{
      if(epoch===id && turns.at(-1)===turn) el('voice-tip').textContent=agendaPackProblem(t)?'표시할 수 없는 조언입니다.':t;
    },()=>{if(epoch===id && turns.at(-1)===turn) el('voice-tip').textContent='조언을 받지 못했습니다. Anthropic 키를 확인하세요. 연습은 계속됩니다.';});
    if(turns.length>=20){question='';paint();status('20개 답변을 확인했습니다. 발언을 정리해 주세요.');btn('retry').hidden=true;return;}
    void run(ask,askError);
  };
  btn('summary').onclick=()=>void run(async(id,svc)=>{
    stopSound(); status('확인한 답변만 모아 영어 발언과 후속 질문을 만들고 있습니다.');
    const cards=await request(s=>svc.summarize([...turns],s),45000);
    if(id!==epoch) return;
    if(!cards.length) return status('아직 확정할 입장이 없습니다. 연습을 계속하세요.');
    el('voice-cards').replaceChildren(); reviewers=cards.map(card=>renderReview(el('voice-cards'),card,turns[card.source-1]!));
    el('voice-talk').hidden=true; el('voice-review').hidden=false; status(`발언 검토 · ${cards.length}건`);
  },'발언을 정리하지 못했습니다. 확인한 답변은 남아 있습니다. 다시 시도하세요.');
  btn('back').onclick=()=>{el('voice-review').hidden=true; el('voice-talk').hidden=false; status('질문에 이어서 답해 주세요.');};
  btn('apply').onclick=()=>void run(async()=>{
    const previous=host.agendaPackText().text;
    if(el<HTMLTextAreaElement>('agenda-pack').value.trim()!==previous.trim()) return status('기존 Meeting prep에서 변경한 내용을 먼저 저장하세요.');
    const selected=reviewers.flatMap(read=>read()??[]);
    if(!selected.length) return status('회의에 쓸 항목을 하나 이상 선택하세요.');
    const text=mergeOpinions(previous,selected,turns.length);
    saving=true;paint();
    try {
      const result=await host.setAgendaPack(text);
      if(!result.saved || result.errors.length) { refresh();status('저장을 확인하지 못했습니다. 연결 전에 Meeting prep을 확인하세요.');return; }
      refresh();
    } finally {saving=false;}
    await end(`${selected.length}건 저장 완료. Meeting 모드에서 Connect 후 Listen을 누르세요. 다음 회의 전에는 Meeting prep을 비우세요.`);
  },'저장하지 못했습니다. 항목 길이, 구분 기호, 중복과 기존 안건 형식을 확인하세요.');
  btn('end').onclick=()=>void end();
  paint();
  const panel=root.querySelector<HTMLElement>('#panel-setup');
  if(panel && typeof MutationObserver!=='undefined') new MutationObserver(()=>{if(panel.hidden)void end();}).observe(panel,{attributes:true,attributeFilter:['hidden']});
  return {lock:brief.lock,ready:()=>!brief.pending()&&!brief.unfinished(),hide:()=>{brief.cancel();void end('화면을 벗어나 녹음과 리허설을 종료했습니다.');}};
}
function renderReview(root:HTMLElement, card:PracticeCard, source:PracticeTurn) {
  const group=document.createElement('fieldset');root.append(group);
  const heading=document.createElement('legend');heading.textContent=`${card.source}번째 답변 · ${card.topic}`;group.append(heading);
  const original=document.createElement('p'); original.textContent=`내가 한 말: ${source.reply}`;group.append(original);
  const label=document.createElement('label'); label.className='toggle';
  const check=document.createElement('input');check.type='checkbox';label.append(check,'회의에서 이 발언과 질문 사용');
  function field(title:string,text:string,max:number) {
    const l=document.createElement('label'), box=document.createElement('textarea');box.rows=2;box.maxLength=max;box.value=text;box.spellcheck=false;box.autocomplete='off';
    box.oninput=()=>{check.checked=false;};l.append(title,box);group.append(l);return box;
  }
  const kw=field('인식할 표현 · 쉼표로 구분',card.keywords.join(', '),250);
  const ko=field('내 입장과 이유',card.ko,200), en=field('영어로 할 말',card.en,140);
  const followKo=field('상대가 반대하면',card.followKo,200), followEn=field('영어로 되물을 말',card.followEn,140);
  group.append(label);
  return ()=>check.checked ? {...card,keywords:kw.value.split(',').map(k=>k.trim()),ko:ko.value.trim(),en:en.value.trim(),followKo:followKo.value.trim(),followEn:followEn.value.trim()} : undefined;
}
