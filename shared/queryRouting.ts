import { z } from "zod";

export const routeLabels = {
  installation: "Монтаж и совместимость (MD паспортов + инструкции)",
  instruction: "Инструкции",
  certificate: "Сертификаты",
  passport: "Паспорта (поиск PDF для скачивания)",
  catalog: "Товары / каталоги",
  warranty_faq: "Гарантия / FAQ",
  company: "О компании",
} as const;
export const routeTargetSchema = z.enum(["installation", "instruction", "certificate", "passport", "catalog", "warranty_faq", "company"]);
const linkReplySchema = z.object({
  url: z.string().trim().max(2048).url("Укажите полный адрес ссылки").refine(value =>
    /^https?:\/\/[^\s<>]+$/i.test(value), "Укажите ссылку с http:// или https://"),
  text: z.string().trim().max(1000).optional(),
});
export const routingRuleSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  target: routeTargetSchema,
  terms: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
  matchMode: z.enum(["any", "all"]).optional(),
  linkReply: linkReplySchema.optional(),
  additionalTargets: z.array(routeTargetSchema).max(6).optional(),
}).refine(rule => !rule.additionalTargets?.length ||
  (["catalog","instruction","installation","warranty_faq"].includes(rule.target) &&
   rule.additionalTargets.every(target=>["catalog","instruction","installation","warranty_faq"].includes(target))),
  {message:"Несколько баз поддерживаются для каталога, монтажа, инструкций и гарантии. Для поиска PDF или компании выберите один раздел."});
export const queryRoutingSchema = z.object({
  enabled: z.boolean(),
  fallback: z.enum(["llm","company"]).default("llm"),
  productAnswersFromCatalogOnly: z.boolean().optional(),
  competitorBrands: z.array(z.string().trim().min(1).max(80)
    .regex(/[\p{L}\p{N}]/u, "Укажите название бренда буквами или цифрами"))
    .max(200).optional(),
  rules: z.array(routingRuleSchema).max(50),
}).refine(value => new Set(value.rules.map(rule => rule.id)).size === value.rules.length,
  {message: "Идентификаторы правил должны быть уникальными"});
export type QueryRoutingConfig = z.infer<typeof queryRoutingSchema>;
export type RouteTarget = z.infer<typeof routeTargetSchema>;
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
export function resolveQueryRoute(query: string, config: QueryRoutingConfig) {
  if (!config.enabled) return null;
  for (const rule of config.rules) {
    if (!rule.enabled) continue;
    const matches = rule.terms.filter(term => matchRouteTerm(query, term));
    if (!matches.length || (rule.matchMode === "all" && matches.length !== rule.terms.length)) continue;
    return {ruleId:rule.id, ruleName:rule.name, target:rule.target, additionalTargets:rule.additionalTargets ?? [],
      term: rule.matchMode === "all" ? matches.join(", ") : matches[0], linkReply: rule.linkReply};
  }
  return null;
}
export function formatLinkReply(reply: z.infer<typeof linkReplySchema>): string {
  const link = `<${new URL(reply.url).href}>`;
  return reply.text ? `${reply.text}\n\n${link}` : link;
}
export function routeDocumentTypes(target: RouteTarget): RouteTarget[] {
  return target === "installation" ? ["installation", "instruction"] : [target];
}
