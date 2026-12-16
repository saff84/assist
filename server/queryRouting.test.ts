import { describe, expect, it } from "vitest";
import { defaultQueryRouting, matchRouteTerm, queryRoutingSchema, resolveQueryRoute, routeDocumentTypes } from "../shared/queryRouting";

describe("query routing",()=>{
  it("uses the passport file route even when a text rule matches the same question",()=>{
    const config=queryRoutingSchema.parse({...defaultQueryRouting,rules:[{
      id:"warranty", name:"Гарантия", enabled:true, target:"passport_content",
      terms:["гарант*"], search:{action:"answer",sources:["passport"],bindProduct:true},
    }]});
    expect(resolveQueryRoute("Скачать паспорт трубы, чтобы проверить гарантию",config)?.search)
      .toEqual({action:"file",sources:["passport"]});
    expect(resolveQueryRoute("Какая гарантия указана в паспорте трубы?",config)?.search?.action).toBe("answer");
  });
  it.each(["монтаж трубы теплый пол", "условия монтажа труб", "монтажные требования"])("routes installation word forms: %s",query=>{
    expect(resolveQueryRoute(query,defaultQueryRouting)?.target).toBe("installation");
  });
  it.each([["Нужны СЕРТИФИКАТЫ на трубы!","certificate"],["номер сертификата","certificate"],["скачать паспорта","passport"],["техпаспорт трубы","passport"]])("routes document requests: %s",(query,target)=>{
    expect(resolveQueryRoute(query,defaultQueryRouting)?.target).toBe(target);
  });
  it("uses first enabled rule for mixed intents and respects ordering",()=>{
    const config=structuredClone(defaultQueryRouting);
    expect(resolveQueryRoute("монтаж трубы по паспорту",config)?.target).toBe("installation");
    config.rules.reverse();
    expect(resolveQueryRoute("монтаж трубы по паспорту",config)?.target).toBe("passport");
    config.rules[0].enabled=false;
    expect(resolveQueryRoute("монтаж трубы по паспорту",config)?.target).toBe("installation");
    config.enabled=false;
    expect(resolveQueryRoute("монтаж",config)).toBeNull();
  });
  it("matches whole words, phrases and trailing prefixes, not arbitrary substrings",()=>{
    expect(matchRouteTerm("демонтаж трубы","монтаж*")).toBe(false);
    expect(matchRouteTerm("монтажа трубы","монтаж")).toBe(false);
    expect(matchRouteTerm("тёплого пола","теплого пола")).toBe(true);
    expect(matchRouteTerm("условия монтажа теплого пола","теплого пол*")).toBe(true);
    expect(matchRouteTerm("теплого водяного пола","теплого пола")).toBe(false);
    expect(resolveQueryRoute("кто производит трубу",defaultQueryRouting)).toBeNull();
  });
  it("limits installation search to derived Markdown and instructions",()=>{
    expect(routeDocumentTypes("installation")).toEqual(["installation","instruction"]);
    expect(routeDocumentTypes("certificate")).toEqual(["certificate"]);
    expect(routeDocumentTypes("passport")).toEqual(["passport"]);
  });
  it("supports link rules with all or any trigger conditions", () => {
    const config = queryRoutingSchema.parse({
      ...defaultQueryRouting,
      rules: [{
        ...defaultQueryRouting.rules[0], terms: ["сколько стоит", "кран*"],
        matchMode: "all", linkReply: { url: "https://example.com/prices" },
      }],
    });
    expect(resolveQueryRoute("Сколько стоит этот кран?", config)?.linkReply?.url)
      .toBe("https://example.com/prices");
    expect(resolveQueryRoute("Сколько стоит труба?", config)).toBeNull();
    config.rules[0].matchMode = "any";
    expect(resolveQueryRoute("Сколько стоит труба?", config)?.linkReply?.url)
      .toBe("https://example.com/prices");
    config.rules[0].linkReply = { url: "javascript:alert(1)" };
    expect(queryRoutingSchema.safeParse(config).success).toBe(false);
  });
  it("rejects empty rules, unknown targets and duplicate ids",()=>{
    const config=structuredClone(defaultQueryRouting);
    expect(queryRoutingSchema.safeParse(config).success).toBe(true);
    expect(queryRoutingSchema.safeParse({...config,rules:[{...config.rules[0],terms:[]}]}).success).toBe(false);
    expect(queryRoutingSchema.safeParse({...config,rules:[{...config.rules[0],target:"all"}]}).success).toBe(false);
    expect(queryRoutingSchema.safeParse({...config,rules:[config.rules[0],config.rules[0]]}).success).toBe(false);
  });
  it("upgrades existing settings and allows multiple knowledge bases only for content answers",()=>{
    const {fallback,...legacy}=defaultQueryRouting;
    expect(queryRoutingSchema.parse(legacy).fallback).toBe("llm");
    expect(queryRoutingSchema.safeParse({...defaultQueryRouting,rules:[{...defaultQueryRouting.rules[0],additionalTargets:["catalog"]}]}).success).toBe(true);
    expect(queryRoutingSchema.safeParse({...defaultQueryRouting,rules:[{...defaultQueryRouting.rules[1],additionalTargets:["catalog"]}]}).success).toBe(false);
  });
});
