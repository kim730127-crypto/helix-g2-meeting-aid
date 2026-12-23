import { describe, expect, it, vi } from 'vitest';
import { VoicePractice, verifyFact, type BriefingFact } from '../src/voice-practice.js';
import { PracticeCues, HOLD_LINE } from '../src/practice-cues.js';
import { parseAgendaPack } from '../src/agenda.js';
const page={page:3,text:'The studio opened in 2020.\nWe design desks.'};
const fact:BriefingFact={page:3,quote:'The studio opened in 2020.',en:'Our studio opened in 2020.',question:'스튜디오는 언제 열었나요?'};
const signal=new AbortController().signal;
const reply=(data:unknown)=>Response.json({status:'completed',output_text:JSON.stringify(data)});
describe('reviewed briefing',()=>{
 it('constrains extraction to selected text and returns a cited, reviewed question',async()=>{
  const fetcher=vi.fn(async(_url:string,_init?:RequestInit)=>reply({facts:[fact]}));
  const api=new VoicePractice('fake','',fetcher);
  expect(await api.prepare([page],signal)).toEqual([fact]);
  const body=JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
  expect(JSON.parse(body.input)).toEqual({pages:[page]}); expect(body.store).toBe(false); expect(body.tools).toBeUndefined();
 });
 it.each([{page:4},{quote:'opened in 2020.'},{en:'We opened in 2030.'},{question:'2030년에 열었나요?'},{en:'We guarantee delivery.'},{quote:''},{page:0},{en:'We opened in 2020.\nBonus.'},{question:'Why?'},{en:'We opened in 2020%.'}])('rejects unsafe briefing %o',change=>{
   expect(()=>verifyFact({...fact,...change},[page])).toThrow();
 });
 it('allows the selector to see only English snippets and the current query, never generated words on the HUD',async()=>{
  const fetcher=vi.fn(async(_url:string,_init?:RequestInit)=>reply({ids:[1]}));
  const api=new VoicePractice('fake','',fetcher);
  expect(await api.match('When did you open?',[fact],signal)).toBe('[p.3] '+fact.en);
  const input=JSON.parse(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).input);
  expect(input).toEqual({question:'When did you open?',lines:[{id:1,en:fact.en}]});
  for(const ids of [[],[0],[1,1],[2],['1'],[1,2,3],null]){fetcher.mockResolvedValueOnce(reply({ids}));expect(await api.match('What is the address?',[fact],signal)).toBeUndefined();}
 });
 it('matches both languages and defers ambiguous or new commitments',()=>{
  const cues=new PracticeCues(parseAgendaPack('OPINION | Pilot | kw: 시범 운영 | a: Try a pilot. | ka: 시범 운영을 해요. | q: What concerns you? | ko: 어떤 우려가 있나요?').pack);
  expect(cues.select('시범 운영은요?',true)).toBe('Try a pilot.');expect(cues.select('Why?',true)).toBe('What concerns you?');
  expect(cues.select('How about a pilot?',true)).toBe('Try a pilot.');expect(cues.select('Can you promise a pilot?',true)).toBe(HOLD_LINE);
 });
});
