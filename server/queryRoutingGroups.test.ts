import { expect, it } from "vitest";
import { defaultQueryRouting, queryRoutingSchema, resolveQueryRoute } from "../shared/queryRouting";

it("requires a match from each group and skips excluded queries", () => {
  const rule = {
    id: "mounting-temperature", name: "Температура укладки", enabled: true, target: "instruction" as const,
    terms: ["температур*"], additionalGroups: [["уклад*", "монтаж*"]], excludedTerms: ["эксплуатац*"],
  };
  const config = queryRoutingSchema.parse({...defaultQueryRouting, rules:[rule, ...defaultQueryRouting.rules]});
  expect(resolveQueryRoute("Температура укладки трубы", config)).toMatchObject({ruleId:rule.id, term:"температур*, уклад*"});
  expect(resolveQueryRoute("Температура трубы", config)).toBeNull();
  expect(resolveQueryRoute("Температура монтажа и эксплуатации", config)?.ruleId).toBe("installation");
});
