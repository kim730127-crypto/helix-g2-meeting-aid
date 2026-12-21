import type { AgendaNotice, CopilotCue } from "@helix/conversation-sdk";

/**
 * A topic the wearer settled in prep, as a light live cue ("OK · topic" with the prep note). It rides the
 * existing cue pop-up path of the glasses and the phone Cues list; it is not archived as a model cue.
 */
export function agendaNoticeCue(notice: AgendaNotice, seq: number): CopilotCue {
  const topic = notice.topic.replace(/\s+/gu, " ").trim().slice(0, 40);
  return {
    id: `agenda-ok-${seq}`, type: "background", title: `OK · ${topic}`, body: notice.note.replace(/\s+/gu, " ").trim().slice(0, 180),
    trigger: "", spokenAt: notice.at, createdAt: new Date(notice.at).toISOString(), latencyMs: 0, grounded: "model", sources: [], priority: 2,
    model: "meeting-prep", promptVersion: "agenda-v1",
  };
}
