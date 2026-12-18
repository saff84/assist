import { expect, it } from "vitest";
import { resolveProductAlias } from "../shared/productAliases";
import { defaultQueryRouting, resolveQueryRoute } from "../shared/queryRouting";

const products = ["Труба SANEXT Стабил", "Труба SANEXT Тёплый пол"];
const aliases = [{id:"pipes",name:"Трубы SANEXT",phrases:["PE-Xa","пекс"],products}];

it("offers the purpose first for a material name", () => {
  const first = resolveProductAlias("Труба PE–XA", aliases);
  expect(first?.clarification).toMatchObject({step:"task",choices:["Характеристики","Подбор","Монтаж","Гарантия"]});
  const second = resolveProductAlias("Характеристики", aliases, first?.clarification);
  expect(second?.clarification).toMatchObject({step:"product",choices:products});
  const answer = resolveProductAlias("стабил", aliases, second?.clarification);
  expect(answer?.searchQuery).toContain(products[0]);
  expect(answer?.searchQuery).toContain("Характеристики");
});
it("offers warranty as a task while preserving the selected catalog pipe",()=>{
  const result=resolveProductAlias("Труба SANEXT PE-Xa без кислородного барьера",[
    {id:"pex",name:"Трубы Pe-Xa",phrases:["PE-Xa"],products:["Труба SANEXT PE-Xa без кислородного барьера"]},
  ]);
  expect(result?.clarification?.choices).toEqual(["Характеристики","Подбор","Монтаж","Гарантия"]);
});

it("keeps the original question during product choice and allows a scoped rule", () => {
  const first = resolveProductAlias("Какая гарантия на пекс?", aliases);
  const result = resolveProductAlias(products[1], aliases, first?.clarification);
  const config = {...defaultQueryRouting, productAliases:aliases, rules:[{
    id:"warranty", name:"Гарантия труб", enabled:true, target:"passport_content" as const,
    terms:["гарант*"], productAliasId:"pipes",
  }]};
  expect(resolveQueryRoute(result!.question, config, result)?.ruleId).toBe("warranty");
  expect(resolveQueryRoute("Какая гарантия на клапан?", config)).toBeNull();
  expect(result?.searchQuery).toContain("Какая гарантия");
  expect(result?.searchQuery).toContain(products[1]);
});

it("uses the explicitly named product and does not match inside a word", () => {
  expect(resolveProductAlias("Гарантия на пекс Стабил", aliases)?.product).toBe(products[0]);
  expect(resolveProductAlias("Гарантия на суперпекс", aliases)).toBeUndefined();
  expect(resolveProductAlias("Характеристики клапана DPV для пекс", aliases)?.productAliasIds).toEqual([]);
});
