import { expect, it } from "vitest";
import { withClarificationChoices } from "./clarificationChoices";
import type { RAGResponse } from "./ragModule";
const reply=(response:string):RAGResponse=>({response,sources:[],responseTime:0,tokensUsed:0});
it("adds buttons for an explicit group selection",()=>{
  expect(withClarificationChoices(reply("Артикул найден у нескольких товарных групп. Уточните нужную:\n\n- Фитинги\n- Трубы")).clarificationOptions).toEqual(["Фитинги","Трубы"]);
});
it("turns numbered document alternatives into clean button labels",()=>{
  const result=withClarificationChoices(reply("Нашёл несколько подходящих сертификатов. Уточните, какой нужен:\n- 1) Сертификат трубы\n- 2) Сертификат фитинги"));
  expect(result.clarificationOptions).toEqual(["Сертификат трубы","Сертификат фитинги"]);
  expect(result.needsClarification).toBe(true);
});
it("does not offer technical facts or a missing article as choices",()=>{
  for(const text of ["Уточните артикул или размеры.","В каталоге найдены разные значения; уточните исполнение.\n- L, мм: 55\n- L, мм: 60","Характеристики:\n- Давление: 10 бар\n- Температура: 80 °C"])
    expect(withClarificationChoices(reply(text)).clarificationOptions).toBeUndefined();
});
it("keeps existing choices, removes duplicates and leaves moderated replies unchanged",()=>{
  expect(withClarificationChoices({...reply("Выберите товар"),clarificationOptions:[" Труба ","Труба","Фитинг"]}).clarificationOptions).toEqual(["Труба","Фитинг"]);
  const moderated={...reply("Выберите:\n- Труба\n- Фитинг"),moderated:true};
  expect(withClarificationChoices(moderated)).toBe(moderated);
});
