import { beforeEach, expect, it, vi } from "vitest";
vi.mock("./catalogDesignationLookup",()=>({lookupCatalogDesignation:vi.fn().mockResolvedValue({})}));
import { lookupCatalogDesignation } from "./catalogDesignationLookup";
it("answers a designation before classification and model-heading rejection",async()=>{
  vi.mocked(lookupCatalogDesignation).mockResolvedValueOnce({reply:{response:"SAWH — Квартирный водомерный узел",sources:[],tokensUsed:0,responseTime:0}});
  const execute=vi.fn();
  expect((await runIntentPipeline(input("Что означает SAWH?"),undefined,execute)).response).toContain("водомерный узел");
  expect(execute).not.toHaveBeenCalled();expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("searches the owning product section for designation characteristics",async()=>{
  const scope={name:"Квартирный водомерный узел SANEXT",sections:[{documentId:13,sectionPath:"1"}]};
  vi.mocked(lookupCatalogDesignation).mockResolvedValueOnce({scope});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("характеристики SAWH"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("SAWH")}),expect.objectContaining({forceDocumentType:"catalog",productScope:scope}));
  expect(resolveCatalogProductScope).not.toHaveBeenCalled();
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
vi.mock("./catalogArticleAnswer",()=>({catalogArticleAnswer:vi.fn().mockResolvedValue(null)}));
import { catalogArticleAnswer } from "./catalogArticleAnswer";
it("answers an exact article before classification and general retrieval",async()=>{
  vi.mocked(catalogArticleAnswer).mockResolvedValueOnce({response:"Артикул 5902: L, мм: 55",sources:[{documentId:2,filename:"Фитинги.md",chunkIndex:10,relevance:1}],tokensUsed:0,responseTime:0});
  const execute=vi.fn();
  const response=await runIntentPipeline(input("Какая длина у 5902?"),undefined,execute);
  expect(response.response).toContain("55");expect(response.sources[0].documentId).toBe(2);
  expect(execute).not.toHaveBeenCalled();expect(classifyQueryIntent).not.toHaveBeenCalled();
});
vi.mock("./catalogProductScope",()=>({resolveCatalogProductScope:vi.fn().mockResolvedValue({})}));
import { resolveCatalogProductScope } from "./catalogProductScope";
const dpvScope={name:"Автоматический балансировочный клапан DPV",model:"DPV",sections:[{documentId:10,sectionPath:"1.1"}]};
it("binds a warranty click to the latest product clarification before the keyword rule runs",async()=>{
  const product="Труба SANEXT PE-Xa без кислородного барьера";
  vi.mocked(readQueryRouting).mockResolvedValue({...defaultQueryRouting,
    rules:[{id:"warranty",name:"Гарантия",enabled:true,terms:["гарант*"],target:"passport_content"}],
  });
  const execute=vi.fn().mockResolvedValue(result);
  const menu=await runIntentPipeline(input(product),undefined,execute);
  expect(menu.clarificationOptions).toContain("Гарантия");
  const previous=vi.mocked(saveIntentTrace).mock.calls.at(-1)![0];
  const older=createIntentTrace("характеристики коллектора","test","a");
  older.outcome="answer";older.product={name:"Коллектор SANEXT",sections:[]};
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous,older]);
  await runIntentPipeline(input("Гарантия"),undefined,execute);
  const [query,options]=execute.mock.calls[0];
  expect(query.query).toBe(`Гарантия на ${product}`);
  expect(query.query).not.toContain("Коллектор");
  expect(options).toMatchObject({forceDocumentType:"passport",productDocumentType:"passport"});
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("does not depend on a warranty rule to offer warranty as a task",async()=>{
  vi.mocked(readQueryRouting).mockResolvedValue({...defaultQueryRouting,productAliases:[
    {id:"pipes",name:"Трубы PE-Xa",phrases:["пекс"],products:["Труба SANEXT Стабил"]},
  ]});
  const menu=await runIntentPipeline(input("пекс"),undefined,vi.fn());
  expect(menu.clarificationOptions).toContain("Гарантия");
});
it("offers warranty through a configured passport rule and preserves the exact selected pipe on click",async()=>{
  const product="Труба SANEXT PE-Xa без кислородного барьера";
  const routing={...defaultQueryRouting,
    productAliases:[{id:"pex",name:"Трубы Pe-Xa",phrases:["PE-Xa"],products:[product]}],
    rules:[{id:"warranty",name:"Гарантия",enabled:true,terms:["гарант*"],target:"passport_content" as const,productAliasId:"pex"}],
  };
  vi.mocked(readQueryRouting).mockResolvedValue(routing);
  const execute=vi.fn().mockResolvedValue(result);
  const question=await runIntentPipeline(input(product),undefined,execute);
  expect(question.clarificationOptions).toContain("Гарантия");
  const previous=vi.mocked(saveIntentTrace).mock.calls.at(-1)![0];
  expect(previous.productAlias?.pending?.choices).toContain("Гарантия");
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  await runIntentPipeline(input("Гарантия"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining(product)}),
    expect.objectContaining({forceDocumentType:"passport",productDocumentType:"passport"}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("offers product buttons for a synonym and resumes the warranty rule on selection", async () => {
  const products=["Труба SANEXT Стабил","Труба SANEXT Тёплый пол"];
  const routing={
    ...defaultQueryRouting,
    productAliases:[{id:"pipes",name:"Трубы PE-Xa",phrases:["пекс"],products}],
    rules:[{id:"warranty",name:"Гарантия",enabled:true,terms:["гарант*"],target:"passport_content" as const,productAliasId:"pipes"}],
  };
  vi.mocked(readQueryRouting).mockResolvedValueOnce(routing).mockResolvedValueOnce(routing);
  const execute=vi.fn().mockResolvedValue(result);
  const clarification=await runIntentPipeline(input("Какая гарантия на пекс?"),undefined,execute);
  expect(clarification.clarificationOptions).toEqual(products);
  expect(execute).not.toHaveBeenCalled();
  const previous=vi.mocked(saveIntentTrace).mock.calls.at(-1)![0];
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  await runIntentPipeline(input(products[0]),undefined,execute);
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({query:expect.stringMatching(/Какая гарантия[\s\S]*Труба SANEXT Стабил/)}),
    expect.objectContaining({forceDocumentType:"passport",productDocumentType:"passport"}),
  );
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("uses the explicitly selected sources, including standalone installation markdown", async () => {
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting,
    rules:[{id:"configurable",name:"Монтаж",enabled:true,terms:["температур*"],target:"catalog",
      search:{action:"answer",sources:["installation"],bindProduct:false}}]});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("При какой температуре укладывается труба?"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
    forceDocumentType:"installation",allowedDocumentTypes:["installation"],searchDocumentText:true,bindProductDocuments:false,
  }));
});

it("can combine product-bound passports and instructions", async () => {
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting,
    rules:[{id:"configurable",name:"Правило DPV",enabled:true,terms:["гарант*"],target:"company",
      search:{action:"answer",sources:["passport","instruction"],bindProduct:true}}]});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("Какая гарантия на DPV?"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
    allowedDocumentTypes:["passport","instruction"],searchDocumentText:true,bindProductDocuments:true,
  }));
});
it.each([
  ["passport_content", "passport", "гарант*", "Какая гарантия на DPV?"],
  ["mounting_instruction", "instruction", "уклад*", "При какой температуре укладывается труба?"],
] as const)("routes %s to one document type", async (target, docType, term, query) => {
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting,
    rules:[{id:target,name:target,enabled:true,terms:[term],target}]});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input(query),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
    forceDocumentType:docType,allowedDocumentTypes:[docType],productDocumentType:docType,requireSynthesis:true,
  }));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});

it("keeps the passport search when the user replies with a model", async () => {
  const previous=createIntentTrace("Какая гарантия?","test","a");
  previous.targets=["passport_content"];
  previous.outcome="clarification";
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting,
    rules:[{id:"warranty",name:"Гарантия",enabled:true,terms:["гарант*"],target:"passport_content"}]});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("DPV"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:"Какая гарантия?\nDPV"}),
    expect.objectContaining({allowedDocumentTypes:["passport"],productDocumentType:"passport"}));
});
it("honors an explicit source comparison instead of the passport download rule",async()=>{
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("сравни характеристики DPV в каталоге и паспорте"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({allowedDocumentTypes:["catalog","installation","instruction"]}));
});
it("restricts old multi-base characteristic rules to the catalog and exact DPV section",async()=>{
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting,rules:[{id:"old",name:"Характеристики",enabled:true,terms:["характеристик*"],target:"installation",additionalTargets:["catalog"]}]});
  vi.mocked(resolveCatalogProductScope).mockResolvedValueOnce({scope:dpvScope});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("характеристики DPV"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({forceDocumentType:"catalog",allowedDocumentTypes:["catalog"],productScope:dpvScope}));
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({product:dpvScope,sourcePolicy:expect.stringContaining("только база товаров")}));
});
it("retains the exact selected model for a one-word characteristic follow-up",async()=>{
  const previous=createIntentTrace("DPV","test","a");previous.product=dpvScope;previous.outcome="clarification";
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("характеристики"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("DPV")}),expect.objectContaining({allowedDocumentTypes:["catalog"],productScope:dpvScope}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("asks for the precise model instead of answering from DPV-C or a passport",async()=>{
  vi.mocked(resolveCatalogProductScope).mockResolvedValueOnce({clarification:"Уточните модель DPV"});
  vi.mocked(classifyQueryIntent).mockResolvedValueOnce({...decision,targets:["catalog"],searchQuery:"характеристики DPV"});
  const execute=vi.fn();const response=await runIntentPipeline(input("характеристики DPV"),undefined,execute);
  expect(response.needsClarification).toBe(true);expect(execute).not.toHaveBeenCalled();
});
vi.mock("./catalogSubject",()=>({resolveCatalogSubject:vi.fn().mockResolvedValue(null)}));
import { resolveCatalogSubject } from "./catalogSubject";
it("answers characteristics of a uniquely resolved catalog line without redundant clarification",async()=>{
  vi.mocked(resolveCatalogSubject).mockResolvedValueOnce("Труба SANEXT «Стабил»");
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("характеристики стабила"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("Труба SANEXT «Стабил»")}),expect.objectContaining({forceDocumentType:"catalog",requireSynthesis:true}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("retains the requested characteristics when the user supplies the missing product name",async()=>{
  const previous=createIntentTrace("характеристики стабила","test","a");
  previous.outcome="clarification";previous.clarificationQuestion="О каком товаре идёт речь?";
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("Труба SANEXT «Стабил»"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("характеристики стабила")}),expect.objectContaining({forceDocumentType:"catalog"}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("continues a characteristics request when the user specifies the water meter assembly",async()=>{
  const previous=createIntentTrace("характеристики узла","test","a");
  previous.outcome="clarification";previous.clarificationQuestion="О каком товаре идет речь?";
  vi.mocked(listIntentTraces).mockResolvedValueOnce([previous]);
  vi.mocked(resolveCatalogProductScope).mockResolvedValueOnce({scope:{name:"Квартирный водомерный узел SANEXT",sections:[{documentId:13,sectionPath:"1"}]}});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("квартирный водомерный узел"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("характеристики узла")}),
    expect.objectContaining({forceDocumentType:"catalog",productScope:expect.objectContaining({name:"Квартирный водомерный узел SANEXT"})}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
vi.mock("./catalogAssortment",async original=>({...await original<typeof import("./catalogAssortment")>(),catalogAssortmentResponse:vi.fn().mockResolvedValue(null)}));
import { catalogAssortmentResponse } from "./catalogAssortment";
it("keeps assortment buttons and follows a product choice with task buttons",async()=>{
  const name="Труба SANEXT «Стабил»";
  vi.mocked(catalogAssortmentResponse).mockResolvedValueOnce({response:"Найдены трубы",clarificationOptions:[name],sources:[],tokensUsed:0,responseTime:0});
  const execute=vi.fn();
  expect((await runIntentPipeline(input("какие трубы есть"),undefined,execute)).clarificationOptions).toEqual([name]);
  const selected=await runIntentPipeline(input(name),undefined,execute);
  expect(selected.clarificationOptions).toEqual(["Характеристики","Подбор","Монтаж","Гарантия"]);
  expect(selected.response).toContain(name);
  expect(execute).not.toHaveBeenCalled();
});
it("forwards classifier clarification choices to the widget",async()=>{
  vi.mocked(classifyQueryIntent).mockResolvedValueOnce({...decision,confidence:0.5,clarification:"Рабочее давление или давление опрессовки?",clarificationOptions:["Рабочее давление","давление опрессовки"]});
  const execute=vi.fn();
  const response=await runIntentPipeline(input("какое давление"),undefined,execute);
  expect(response.clarificationOptions).toEqual(["Рабочее давление","давление опрессовки"]);
  expect(execute).not.toHaveBeenCalled();
});
it("answers a catalog assortment query without single-chunk search or classification",async()=>{
  vi.mocked(catalogAssortmentResponse).mockResolvedValueOnce({response:"Линейки труб из каталогов",sources:[],tokensUsed:0,responseTime:0});
  const execute=vi.fn();
  const response=await runIntentPipeline(input("какие трубы есть у Sanext"),undefined,execute);
  expect(response.response).toContain("Линейки труб");
  expect(execute).not.toHaveBeenCalled();expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("keeps an empty product assortment lookup in the product base and records clarification",async()=>{
  vi.mocked(catalogAssortmentResponse).mockResolvedValueOnce({response:"Уточните категорию товара",needsClarification:true,sources:[],tokensUsed:0,responseTime:0});
  const execute=vi.fn();
  await runIntentPipeline(input("какие есть редукционные клапаны"),undefined,execute);
  expect(execute).not.toHaveBeenCalled();expect(classifyQueryIntent).not.toHaveBeenCalled();
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({outcome:"clarification",targets:["catalog"]}));
});
vi.mock("./queryRoutingStore",()=>({readQueryRouting:vi.fn()}));
vi.mock("./intentClassifier",()=>({classifyQueryIntent:vi.fn()}));
vi.mock("./intentTrace",async original=>({...await original<typeof import("./intentTrace")>(),listIntentTraces:vi.fn().mockResolvedValue([]),saveIntentTrace:vi.fn().mockResolvedValue(undefined),saveIntentTraceAnswer:vi.fn().mockResolvedValue(undefined)}));
import { runIntentPipeline } from "./intentPipeline";
import { competitorAlternativeReply } from "./competitorAlternatives";
import { classifyQueryIntent } from "./intentClassifier";
import { readQueryRouting } from "./queryRoutingStore";
import { saveIntentTrace, saveIntentTraceAnswer, listIntentTraces, trackIntentStage, createIntentTrace } from "./intentTrace";
import { defaultQueryRouting } from "../shared/queryRouting";
import type { IntentTrace } from "../shared/intentProcessing";
const input=(query:string,sessionId="a")=>({query,sessionId,source:"test" as const});
const result={response:"Ответ по теме",sources:[],responseTime:1,tokensUsed:1};
it("uses the first matching link rule before document search", async () => {
  vi.mocked(readQueryRouting).mockResolvedValueOnce({
    ...defaultQueryRouting,
    rules: [
      { id: "warranty-link", name: "Гарантия", enabled: true, target: "warranty_faq",
        terms: ["потек*", "кран*"], matchMode: "all", linkReply: { url: "https://example.com/warranty" } },
      ...defaultQueryRouting.rules,
    ],
  });
  const execute = vi.fn();
  const reply = await runIntentPipeline(input("Потёк кран после монтажа"), undefined, execute);
  expect(reply.response).toBe("<https://example.com/warranty>");
  expect(execute).not.toHaveBeenCalled();
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("returns one wholesale link and multiple retail links with optional logos", async () => {
  vi.mocked(readQueryRouting).mockResolvedValueOnce({
    ...defaultQueryRouting,
    rules: [{
      id: "prices", name: "Цены", enabled: true, target: "catalog",
      terms: ["сколько стоит"],
      priceReply: {
        wholesaleUrl: "https://example.com/wholesale",
        stores: [
          { name: "Магазин А", url: "https://example.com/store-a", logoUrl: "https://example.com/logo.png" },
          { name: "Магазин Б", url: "https://example.com/store-b" },
        ],
      },
    }],
  });
  const execute = vi.fn();
  const reply = await runIntentPipeline(input("Сколько стоит этот кран?"), undefined, execute);
  expect(reply.response).toBe([
    "### Оптовые цены",
    "[Посмотреть оптовые цены](<https://example.com/wholesale>)",
    "### Розничные цены",
    "- [![](<https://example.com/logo.png>) Магазин А](<https://example.com/store-a>)\n- [Магазин Б](<https://example.com/store-b>)",
  ].join("\n\n"));
  expect(execute).not.toHaveBeenCalled();
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("stores the final reply after moderation for early responses", async () => {
  const safe = { ...result, response: "Ответ после модерации", moderated: true };
  const execute = vi.fn();
  const finalize = vi.fn().mockResolvedValue(safe);
  const reply = await runIntentPipeline(input("Есть ли аналог SANEXT Стабил у REHAU?"), undefined, execute, finalize);
  expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ response: competitorAlternativeReply }));
  expect(execute).not.toHaveBeenCalled();
  expect(reply).toBe(safe);
  const [[trace]] = vi.mocked(saveIntentTrace).mock.calls;
  expect(saveIntentTraceAnswer).toHaveBeenCalledTimes(1);
  expect(saveIntentTraceAnswer).toHaveBeenCalledWith(trace.id, safe.response);
});
const decision={targets:["installation","catalog"] as Array<"installation"|"catalog">,confidence:0.9,clarification:"",searchQuery:"совместимость трубы Теплый пол",suggestedTerms:["совместимость"],reason:"Подбор соединения"};
beforeEach(()=>{vi.clearAllMocks();vi.mocked(readQueryRouting).mockResolvedValue(structuredClone(defaultQueryRouting));vi.mocked(listIntentTraces).mockResolvedValue([]);vi.mocked(classifyQueryIntent).mockResolvedValue(structuredClone(decision));});
it.each([
  "подскажи аналоги других производителей на трубу стабил",
  "предложи аналоги других производителей трубы стабил SANEXT",
  "Чем заменить трубу от SANEXT из ассортимента конкурентов?",
  "Есть ли аналог SANEXT Стабил у REHAU?",
  "А у других производителей?",
])("declines competitor alternatives before catalog lookup or clarification: %s", async query => {
  const execute = vi.fn();
  const reply = await runIntentPipeline(input(query), undefined, execute);
  expect(reply).toMatchObject({ response: competitorAlternativeReply, sources: [], tokensUsed: 0 });
  expect(reply.needsClarification).toBeFalsy();
  expect(resolveCatalogSubject).not.toHaveBeenCalled();
  expect(classifyQueryIntent).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({
    method: "rule",
    outcome: "answer",
    stages: expect.arrayContaining([expect.objectContaining({ stage: "retrieval", status: "skipped" })]),
  }));
});

it("uses the saved brand list for new chat requests", async () => {
  const query = input("Есть ли аналог трубы Стабил у NORD-PIPE?");
  const execute = vi.fn().mockResolvedValue(result);
  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting, competitorBrands:["Nord Pipe"]});
  expect(await runIntentPipeline(query, undefined, execute)).toMatchObject({response:competitorAlternativeReply});
  expect(execute).not.toHaveBeenCalled();

  vi.mocked(readQueryRouting).mockResolvedValueOnce({...defaultQueryRouting, competitorBrands:[]});
  const reply = await runIntentPipeline(query, undefined, execute);
  expect(reply.response).not.toBe(competitorAlternativeReply);
});

it.each([
  "Подбери замену SANEXT Стабил из каталога SANEXT",
  "Подбери аналог REHAU из каталога SANEXT",
  "Совместима ли труба SANEXT с фитингами REHAU?",
  "Труба Стабил, характеристики и артикулы",
])("keeps regular product requests in the routing pipeline: %s", async query => {
  const execute = vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input(query), undefined, execute);
  expect(execute).toHaveBeenCalled();
});
it("uses rules first and does not call the classifier",async()=>{
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("монтаж по паспорту"),undefined,execute);
  expect(classifyQueryIntent).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({forceDocumentType:"installation",allowedDocumentTypes:["installation","instruction"]}));
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({method:"rule",outcome:"answer"}));
});
it("classifies unmatched requests and searches only the selected databases",async()=>{
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("подойдет ли это соединение"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:decision.searchQuery}),expect.objectContaining({requireSynthesis:true,allowedDocumentTypes:["installation","instruction","catalog"]}));
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({method:"llm",classification:decision}));
});
it("asks for clarification without performing retrieval or generating an answer",async()=>{
  vi.mocked(classifyQueryIntent).mockResolvedValue({...decision,confidence:0.4,clarification:"Рабочее давление или давление опрессовки?"});
  const execute=vi.fn();
  const response=await runIntentPipeline(input("какое давление"),undefined,execute);
  expect(response.response).toContain("опрессовки");expect(execute).not.toHaveBeenCalled();
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({outcome:"clarification",stages:expect.arrayContaining([expect.objectContaining({stage:"retrieval",status:"skipped"})])}));
});
it("keeps classifier failures visible and asks a question instead of searching every base",async()=>{
  vi.mocked(classifyQueryIntent).mockRejectedValueOnce(new Error("invalid JSON"));
  const execute=vi.fn();
  const response=await runIntentPipeline(input("помогите"),undefined,execute);
  expect(response.response).toContain("Уточните");expect(execute).not.toHaveBeenCalled();
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({method:"llm",stages:expect.arrayContaining([expect.objectContaining({stage:"classification",status:"error"})])}));
});
it("uses only the same session as context for an answer to a clarification",async()=>{
  const previous=createIntentTrace("какое давление","test","a");
  const other=createIntentTrace("вопрос другого посетителя","test","b");
  vi.mocked(listIntentTraces).mockResolvedValue([other,previous]);
  await runIntentPipeline(input("для опрессовки"),undefined,vi.fn().mockResolvedValue(result));
  expect(classifyQueryIntent).toHaveBeenCalledWith("для опрессовки",[previous]);
});
it("keeps product context for a follow-up that matches an explicit rule",async()=>{
  vi.mocked(listIntentTraces).mockResolvedValue([createIntentTrace("Труба Теплый пол 2182","test","a")]);
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("а ее монтаж?"),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("Труба Теплый пол 2182")}),expect.objectContaining({forceDocumentType:"installation"}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("supports disabling AI fallback and preserves manual administrator selection",async()=>{
  vi.mocked(readQueryRouting).mockResolvedValue({...defaultQueryRouting,fallback:"company"});
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input("неизвестный вопрос"),undefined,execute);
  expect(execute).toHaveBeenLastCalledWith(expect.anything(),expect.objectContaining({forceDocumentType:"company"}));
  await runIntentPipeline(input("неизвестный вопрос"),{forceDocumentType:"catalog"},execute);
  expect(execute).toHaveBeenLastCalledWith(expect.anything(),expect.objectContaining({forceDocumentType:"catalog"}));
  expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("persists errors and isolates concurrent request stages",async()=>{
  const execute=vi.fn(async(query:any)=>trackIntentStage("retrieval",query.query,async()=>{await Promise.resolve();return result;}));
  await Promise.all([runIntentPipeline(input("монтаж A","a"),undefined,execute),runIntentPipeline(input("монтаж B","b"),undefined,execute)]);
  const saved=vi.mocked(saveIntentTrace).mock.calls.map(call=>call[0]);
  for(const trace of saved)expect(trace.stages.filter(stage=>stage.stage==="retrieval").map(stage=>stage.detail)).toEqual([trace.query]);
  await expect(runIntentPipeline(input("монтаж"),undefined,async()=>{throw new Error("offline");})).rejects.toThrow("offline");
  expect(saveIntentTrace).toHaveBeenLastCalledWith(expect.objectContaining({outcome:"error"}));
});
it.each(["труба для теплого пола","поршневой редуктор","аксиальные фитинги"])("clarifies the task before searching a product-only query: %s",async query=>{
  const execute=vi.fn();
  const reply=await runIntentPipeline(input(query),undefined,execute);
  expect(reply.response).toContain("Что вас интересует");expect(reply.response).not.toContain("нет информации");
  expect(execute).not.toHaveBeenCalled();expect(classifyQueryIntent).not.toHaveBeenCalled();
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({outcome:"clarification",clarificationQuestion:reply.response}));
});
it.each(["характеристики","подбор","монтаж","общее описание"])("keeps the product when the user answers the task clarification: %s",async task=>{
  const previous={...createIntentTrace("труба для теплого пола","test","a"),outcome:"clarification" as const,clarificationQuestion:"Что вас интересует?"};
  vi.mocked(listIntentTraces).mockResolvedValue([previous]);
  const execute=vi.fn().mockResolvedValue(result);
  await runIntentPipeline(input(task),undefined,execute);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({query:expect.stringContaining("труба для теплого пола")}),expect.objectContaining({requireSynthesis:true}));
  expect(execute.mock.calls[0][0].query).toContain(task);expect(classifyQueryIntent).not.toHaveBeenCalled();
});
it("records a retrieval clarification so the next short answer can use it as context",async()=>{
  await runIntentPipeline(input("монтаж трубы"),undefined,vi.fn().mockResolvedValue({...result,needsClarification:true,response:"Уточните линейку трубы?"}));
  expect(saveIntentTrace).toHaveBeenCalledWith(expect.objectContaining({outcome:"clarification",clarificationQuestion:"Уточните линейку трубы?"}));
});
