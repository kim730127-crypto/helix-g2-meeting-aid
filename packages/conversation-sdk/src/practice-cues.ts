import type { AgendaEntry, AgendaPack } from './agenda.js';

// Lookup decisions must never depend on the wording of an approved answer.
export const HOLD_LINE = Symbol('hold');
export const HOLD_LINES: readonly string[] = Object.freeze([
  'Let me double-check that.',
  'I’d rather not guess on that one.',
  'Can we come back to that?',
  'I’d need to check the details first.',
  'Let me make sure I have that right.',
  'I don’t have a firm answer just yet.',
  'Could I get back to you on that?',
  'I want to be sure before I answer.',
  'That’s something I’d need to verify.',
  'Let me take a closer look at that.',
]);

/** Draw without replacement. Exclude the previous cycle's last line on refill. */
export class HoldRotation {
  private remaining: string[] = [];
  private last?: string;

  next(random = Math.random): string {
    if (!this.remaining.length) this.remaining = [...HOLD_LINES];
    const excluded = this.last === undefined ? -1 : this.remaining.indexOf(this.last);
    const count = this.remaining.length - (excluded < 0 ? 0 : 1);
    let index = Math.floor(random() * count);
    if (excluded >= 0 && index >= excluded) index++;
    this.last = this.remaining.splice(index, 1)[0]!;
    return this.last;
  }
}
const normalized = (s: string) => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function matches(text: string, phrase: string) {
  const key = normalized(phrase);
  if (!key) return false;
  return /[가-힣]/u.test(key) ? text.includes(key) : ` ${text} `.includes(` ${key} `);
}
const challenge = /\b(?:but|however|instead|why|what if|disagree|not work|doesn.t work|can.t|too (?:long|late|slow|expensive)|unacceptable|concern|could you explain|not (?:sure|possible)|not enough|push back|alternative)\b|그런데|하지만|어렵|왜|동의하지|반대|대신|우려/iu;
const follow = /^(?:why(?: not)?|how so|what do you mean|can you elaborate|could you elaborate|what about that|why is that|tell me more|왜요|무슨 뜻인가요)$/iu;
const factualRequest = /\b(?:how much|how many|price|amount|cost|budget|funding|how long|how soon|what date|when|where|revenue|salary|rate|percentage|forecast|quantity|volume|profit|margin)\b|금액|비용|가격|얼마|언제|몇 명|수량|매출|일정|기간/iu;
const newTerms = /\p{N}|\b(?:promise|guarantee|commit|agree to|accept|sign|confirm by|discount|exclusive|deadline)\b|확약|보장|약속|동의합|서명/iu;
/** Voice mode never asks a model to invent a line on the wearer's behalf. */
export class PracticeCues {
  private last?: { entry:AgendaEntry; at:number };
  constructor(private readonly pack: AgendaPack) {}
  select(raw: string, needsAnswer: boolean, now = Date.now()): string | typeof HOLD_LINE | undefined {
    const text = normalized(raw);
    const hits = this.pack.entries.filter(e => e.kind !== 'raise' && e.answerEn &&
      (e.keywords.some(k => matches(text,k)) || (e.kind === 'qa' ? normalized(e.askEn ?? '') === text : matches(text,e.topic))));
    const recent = this.last && now - this.last.at < 45000 ? this.last.entry : undefined;
    const hit = hits.length === 1 ? hits[0] : undefined;
    const feedback = challenge.test(raw) || follow.test(text);
    if (hits.length > 1 || newTerms.test(raw) || (needsAnswer && hit?.kind==='opinion' && factualRequest.test(raw))) {
      this.last = undefined;
      return needsAnswer || hits.length || feedback ? HOLD_LINE : undefined;
    }
    if (hit) {
      this.last = {entry:hit,at:now};
      if (hit.kind === 'opinion' && feedback) return hit.askEn ?? HOLD_LINE;
      if (recent === hit && !needsAnswer) return undefined;
      return hit.answerEn;
    }
    if (recent?.kind === 'opinion' && (follow.test(text) || (!needsAnswer && feedback && /\b(?:it|this|that|your proposal)\b|그건|그렇게|그 제안/iu.test(raw)))) {
      this.last = undefined;
      return recent.askEn ?? HOLD_LINE;
    }
    if (!/^(?:ok|okay|thanks|yes|right|네|예)$/iu.test(text)) this.last = undefined;
    return needsAnswer ? HOLD_LINE : undefined;
  }
}
