import type { RAGResponse } from "./ragModule";

export function normalizeChoices(choices:string[]):string[] {
  return Array.from(new Set(choices.map(choice=>choice.trim()).filter(choice=>choice.length>0&&choice.length<=200))).slice(0,20);
}

/** Use declared choices or an explicit list in a clarification; never invent products. */
export function withClarificationChoices(reply:RAGResponse):RAGResponse {
  if(reply.moderated)return reply;
  const explicit=normalizeChoices(reply.clarificationOptions??[]);
  if(explicit.length)return {...reply,clarificationOptions:explicit};
  if(!/уточните|выберите|какой нужен|какая нужна|какое нужно/i.test(reply.response))return reply;
  if(!/несколько\s+(?:подходящих|товарных)|уточните[^\n]*нужн|выберите|варианты\s*:/i.test(reply.response))return reply;
  const listed=reply.response.split(/\r?\n/).flatMap(line=>{
    const match=/^\s*(?:[-*]|\d+[.)])\s+(?:\d+\)\s*)?(.+?)\s*$/.exec(line);
    return match?[match[1].replace(/\*\*/g,"")]:[];
  });
  const choices=normalizeChoices(listed);
  return choices.length>=2?{...reply,needsClarification:true,clarificationOptions:choices}:reply;
}
