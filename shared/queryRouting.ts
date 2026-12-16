import { z } from "zod";

export const routeLabels = {
  installation: "Монтаж и совместимость (MD паспортов + инструкции)",
  instruction: "Инструкции",
  mounting_instruction: "Ответ из инструкции по монтажу",
  certificate: "Сертификаты",
  passport: "Паспорта (поиск PDF для скачивания)",
  passport_content: "Ответ из паспорта товара",
  catalog: "Товары / каталоги",
  warranty_faq: "Гарантия / FAQ",
  company: "О компании",
} as const;
export const routeTargetSchema = z.enum(["installation", "instruction", "mounting_instruction", "certificate", "passport", "passport_content", "catalog", "warranty_faq", "company"]);
const httpUrl = z.string().trim().max(2048).url("Укажите полный адрес ссылки").refine(value =>
  /^https?:\/\/[^\s<>]+$/i.test(value), "Укажите ссылку с http:// или https://");
const linkReplySchema = z.object({
  url: httpUrl,
  text: z.string().trim().max(1000).optional(),
});
const priceReplySchema = z.object({
  wholesaleUrl: httpUrl,
  stores: z.array(z.object({
    name: z.string().trim().min(1, "Укажите название магазина").max(120)
      .regex(/^[^\r\n]+$/, "Укажите название магазина в одной строке"),
    url: httpUrl,
    logoUrl: z.union([z.literal(""), httpUrl]).optional(),
  })).min(1, "Добавьте хотя бы один магазин").max(20),
});
export const documentSourceLabels = {
  catalog: "Каталоги",
  instruction: "Инструкции по монтажу",
  installation: "Монтажные разделы (MD)",
  passport: "Паспорта",
  certificate: "Сертификаты",
  warranty_faq: "Гарантия / FAQ",
  company: "О компании",
} as const;
const documentSourceSchema = z.enum(["catalog", "instruction", "installation", "passport", "certificate", "warranty_faq", "company"]);
const searchRuleSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("answer"),
    sources: z.array(documentSourceSchema).min(1, "Выберите хотя бы один источник").max(7),
    bindProduct: z.boolean(),
    onMissing: z.enum(["clarify", "report"]).optional(),
  }),
  z.object({action: z.literal("file"), sources: z.tuple([z.enum(["passport", "certificate"])])}),
]).superRefine((search, ctx) => {
  if (search.action !== "answer") return;
  const {sources, bindProduct} = search;
  if (sources.includes("company") && sources.length > 1) {
    ctx.addIssue({code: "custom", path: ["sources"], message: "База «О компании» используется отдельно"});
  }
  if (bindProduct && !sources.every(canBindProductSource)) {
    ctx.addIssue({code: "custom", path: ["bindProduct"], message: "Привязка документа к товару доступна для паспортов и инструкций"});
  }
});
const ruleTermsSchema = z.array(z.string().trim().min(1).max(100)).max(100);
export const routingRuleSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  target: routeTargetSchema,
  terms: ruleTermsSchema.min(1),
  additionalGroups: z.array(ruleTermsSchema.min(1)).max(10).optional(),
  excludedTerms: ruleTermsSchema.optional(),
  matchMode: z.enum(["any", "all"]).optional(),
  linkReply: linkReplySchema.optional(),
  priceReply: priceReplySchema.optional(),
  additionalTargets: z.array(routeTargetSchema).max(6).optional(),
  search: searchRuleSchema.optional(),
  productAliasId: z.string().min(1).max(80).optional(),
}).refine(rule => !rule.additionalTargets?.length ||
  (["catalog","instruction","installation","warranty_faq"].includes(rule.target) &&
   rule.additionalTargets.every(target=>["catalog","instruction","installation","warranty_faq"].includes(target))),
  {message:"Несколько баз поддерживаются для каталога, монтажа, инструкций и гарантии. Для поиска PDF или компании выберите один раздел."});
export const queryRoutingSchema = z.object({
  enabled: z.boolean(),
  fallback: z.enum(["llm","company"]).default("llm"),
  productAnswersFromCatalogOnly: z.boolean().optional(),
  productAliases: z.array(z.object({
    id: z.string().min(1).max(80),
    name: z.string().trim().min(1).max(120),
    phrases: ruleTermsSchema.min(1).max(30),
    products: z.array(z.string().trim().min(2).max(160)).min(1).max(20),
  })).max(100).optional(),
  competitorBrands: z.array(z.string().trim().min(1).max(80)
    .regex(/[\p{L}\p{N}]/u, "Укажите название бренда буквами или цифрами"))
    .max(200).optional(),
  rules: z.array(routingRuleSchema).max(50),
}).refine(value => new Set(value.rules.map(rule => rule.id)).size === value.rules.length,
  {message: "Идентификаторы правил должны быть уникальными"})
  .refine(value => {
    const aliases = value.productAliases ?? [];
    const ids = new Set(aliases.map(alias => alias.id));
    return ids.size === aliases.length && value.rules.every(rule => !rule.productAliasId || ids.has(rule.productAliasId));
  }, {path:["productAliases"], message:"Проверьте группы синонимов, выбранные в правилах"});
export type QueryRoutingConfig = z.infer<typeof queryRoutingSchema>;
export type RouteTarget = z.infer<typeof routeTargetSchema>;
export type RuleSearch = z.infer<typeof searchRuleSchema>;
export type DocumentSource = keyof typeof documentSourceLabels;

export function canBindProductSource(source: DocumentSource): source is "passport" | "instruction" {
  return source === "passport" || source === "instruction";
}

export function getRuleSearch(rule: Pick<QueryRoutingConfig["rules"][number], "target" | "additionalTargets" | "search">): RuleSearch {
  if (rule.search) return rule.search;
  if (rule.target === "passport" || rule.target === "certificate") {
    return {action: "file", sources: [rule.target]};
  }
  const sources = [...new Set([rule.target, ...(rule.additionalTargets ?? [])].flatMap(routeDocumentTypes))] as DocumentSource[];
  return {action: "answer", sources, bindProduct: isProductDocumentRoute(rule.target)};
}
export const defaultCompetitorBrands = ["REHAU", "Рехау", "Uponor", "Упонор", "VALTEC", "Валтек", "STOUT", "Стаут"] as const;
export const defaultQueryRouting: QueryRoutingConfig = {
  enabled: true,
  fallback: "llm",
  competitorBrands: [...defaultCompetitorBrands],
  rules: [
    {id:"installation", name:"Вопросы о монтаже", enabled:true, target:"installation", terms:["монтаж*", "установк*", "подключени*"]},
    {id:"certificates", name:"Поиск сертификатов", enabled:true, target:"certificate", terms:["сертификат*", "сертификаци*"]},
    {id:"passports", name:"Поиск паспортов", enabled:true, target:"passport", terms:["паспорт*", "техпаспорт*"]},
  ],
};
const tokens = (value: string) => value.normalize("NFKC").toLowerCase().replace(/ё/g,"е").match(/[а-яa-z0-9]+/g) ?? [];
export function matchRouteTerm(query: string, term: string): boolean {
  const words = tokens(query), parts = tokens(term);
  if (!parts.length) return false;
  const prefix = term.trim().endsWith("*");
  return words.some((_, start) => parts.every((part, offset) => {
    const word = words[start + offset];
    return word !== undefined && (prefix && offset === parts.length - 1 ? word.startsWith(part) : word === part);
  }));
}
export function resolveQueryRoute(query: string, config: QueryRoutingConfig, context?: {
  productAliasIds?: string[];
  searchQuery?: string;
}) {
  if (!config.enabled) return null;
  const words = tokens(query);
  const matchesTerm = (term: string) => matchRouteTerm(query, term) ||
    Boolean(context?.searchQuery && matchRouteTerm(context.searchQuery, term));
  const passportDownload = words.some(word => /^(?:тех)?паспорт/.test(word)) &&
    words.some(word => /^(?:скача|скачив|пришл|отправ|прикрепи|выдай)/.test(word));
  for (const rule of config.rules) {
    if (!rule.enabled) continue;
    if (rule.productAliasId && !context?.productAliasIds?.includes(rule.productAliasId)) continue;
    if (passportDownload && !rule.linkReply && !rule.priceReply) {
      const search = getRuleSearch(rule);
      if (search.action !== "file" || search.sources[0] !== "passport") continue;
    }
    if (rule.excludedTerms?.some(matchesTerm)) continue;
    const matches = rule.terms.filter(matchesTerm);
    if (!matches.length || (rule.matchMode === "all" && matches.length !== rule.terms.length)) continue;
    const additionalMatches = rule.additionalGroups?.map(group => group.find(matchesTerm)) ?? [];
    if (additionalMatches.some(term => term === undefined)) continue;
    return {ruleId:rule.id, ruleName:rule.name, target:rule.target, additionalTargets:rule.additionalTargets ?? [],
      term: [...(rule.matchMode === "all" ? matches : matches.slice(0, 1)), ...additionalMatches].join(", "),
      linkReply: rule.linkReply, priceReply: rule.priceReply, search: rule.search};
  }
  if (passportDownload) {
    const search: RuleSearch = {action:"file", sources:["passport"]};
    return {ruleId:"passport-download", ruleName:"Скачивание паспорта", target:"passport" as const,
      additionalTargets:[], term:"запрос на скачивание паспорта", linkReply:undefined, priceReply:undefined, search};
  }
  return null;
}
export function formatLinkReply(reply: z.infer<typeof linkReplySchema>): string {
  const link = `<${new URL(reply.url).href}>`;
  return reply.text ? `${reply.text}\n\n${link}` : link;
}
function formatPriceReply(reply: z.infer<typeof priceReplySchema>): string {
  const destination = (url: string) => `<${new URL(url).href.replace(/\\/g, "%5C").replace(/&/g, "&amp;")}>`;
  const stores = reply.stores.map(store => {
    const name = store.name.replace(/[&\\\[\]<>*_~`!]/g, "\\$&");
    const logo = store.logoUrl ? `![](${destination(store.logoUrl)}) ` : "";
    return `- [${logo}${name}](${destination(store.url)})`;
  });
  return [
    "### Оптовые цены",
    `[Посмотреть оптовые цены](${destination(reply.wholesaleUrl)})`,
    "### Розничные цены",
    stores.join("\n"),
  ].join("\n\n");
}
export function formatRuleReply(rule: ReturnType<typeof resolveQueryRoute>): string | undefined {
  if (rule?.priceReply) return formatPriceReply(rule.priceReply);
  if (rule?.linkReply) return formatLinkReply(rule.linkReply);
}
export function isProductDocumentRoute(target: string): boolean {
  return target === "passport_content" || target === "mounting_instruction";
}

export function routeDocumentTypes(target: RouteTarget | "general"): Array<Exclude<RouteTarget, "passport_content" | "mounting_instruction"> | "general"> {
  if (target === "passport_content") return ["passport"];
  if (target === "mounting_instruction") return ["instruction"];
  return target === "installation" ? ["installation", "instruction"] : [target];
}
