import { expect, it, vi } from "vitest";
vi.mock("./_core/llm",()=>({invokeLLM:vi.fn()}));
import { invokeLLM } from "./_core/llm";
import { classifyQueryIntent } from "./intentClassifier";
const decision={targets:["catalog"],confidence:0.9,searchQuery:"размеры 5905",clarification:"",suggestedTerms:["размеры","5905","выдуманная фраза"],reason:"Характеристики"};
const respond=(value:unknown)=>vi.mocked(invokeLLM).mockResolvedValue({choices:[{message:{content:JSON.stringify(value)}}]} as any);
it("only accepts clarification buttons actually present in the question",async()=>{
  respond({...decision,confidence:0.5,clarification:"Вам нужны характеристики или монтаж?",clarificationOptions:["характеристики","монтаж","выдуманный товар"]});
  expect((await classifyQueryIntent("расскажи подробнее")).clarificationOptions).toEqual(["характеристики","монтаж"]);
});
it("removes stale choices if source validation replaces the clarification question",async()=>{
  respond({...decision,targets:["company","catalog"],clarification:"Рабочее давление или монтаж?",clarificationOptions:["Рабочее давление","монтаж"]});
  const result=await classifyQueryIntent("расскажи подробнее");
  expect(result.clarification).toContain("информация о компании");
  expect(result.clarificationOptions).toEqual([]);
});
it("validates structured classification and recommends only phrases present in the request",async()=>{
  respond(decision);
  expect(await classifyQueryIntent("размеры 5905")).toMatchObject({suggestedTerms:["размеры"],targets:["catalog"]});
});
it("preserves user numbers when a rewritten query loses them",async()=>{
  respond({...decision,searchQuery:"размеры трубы"});
  expect((await classifyQueryIntent("размеры 5905")).searchQuery).toBe("размеры 5905");
});
it("preserves the exact model when classification rewrites DPV as DPV-C",async()=>{
  respond({...decision,searchQuery:"характеристики DPV-C"});
  expect((await classifyQueryIntent("характеристики DPV")).searchQuery).toBe("характеристики DPV");
});
it("rejects invented databases and malformed output",async()=>{
  respond({...decision,targets:["internet"]});
  await expect(classifyQueryIntent("размеры")).rejects.toThrow();
  vi.mocked(invokeLLM).mockResolvedValue({choices:[{message:{content:"not JSON"}}]} as any);
  await expect(classifyQueryIntent("размеры")).rejects.toThrow();
});
it("asks for clarification when file search is mixed with answer generation",async()=>{
  respond({...decision,targets:["passport","catalog"]});
  expect(await classifyQueryIntent("размеры 5905")).toMatchObject({confidence:0,clarification:expect.stringContaining("PDF")});
});
