import { modelCodes } from "./productScope";
import type { QueryRoutingConfig } from "./queryRouting";

type AliasGroup = NonNullable<QueryRoutingConfig["productAliases"]>[number];
export type AliasClarification = {question: string; step: "task" | "product"; choices: string[]};
type AliasResolution = {
  question: string;
  productAliasIds: string[];
  matchedSynonyms?: string[];
  searchQuery?: string;
  product?: string;
  clarification?: AliasClarification;
  prompt?: string;
};
export const productTaskChoices = ["Характеристики", "Подбор", "Монтаж", "Гарантия", "Скачать паспорт"];

const words = (value: string): string[] => value.normalize("NFKC").toLowerCase().replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) ?? [];
const key = (value: string) => words(value).join(" ");
const contains = (value: string, phrase: string) => ` ${value} `.includes(` ${phrase} `);
const unique = (values: string[]) => [...new Map(values.map(value => [key(value), value])).values()];

export function resolveProductAlias(query: string, groups: AliasGroup[], pending?: AliasClarification): AliasResolution | undefined {
  const choiceKey = key(query);
  const selected = pending && (pending.choices.find(choice => key(choice) === choiceKey) ?? (
    pending.step === "product" && choiceKey.length >= 3
      ? (() => {
          const matches = pending.choices.filter(choice => contains(key(choice), choiceKey));
          return matches.length === 1 ? matches[0] : undefined;
        })()
      : undefined
  ));
  const question = selected && pending
    ? pending.step === "task" ? `${pending.question} ${selected}` : pending.question
    : query;
  const normalized = key(question);
  const hits = groups.flatMap(group => group.phrases
    .map(phrase => ({group, phrase:key(phrase)}))
    .filter(hit => hit.phrase && contains(normalized, hit.phrase)));
  if (!hits.length) {
    const productAliasIds = groups.filter(group => group.products.some(product => contains(normalized,key(product)))).map(group => group.id);
    return productAliasIds.length ? {question, productAliasIds, searchQuery:question} : undefined;
  }
  const matches = hits.filter(hit => !hits.some(other => other.phrase !== hit.phrase && contains(other.phrase,hit.phrase)));
  const productAliasIds = [...new Set(matches.map(hit => hit.group.id))];
  const products = unique(matches.flatMap(hit => hit.group.products));
  const matchedSynonyms = [...new Set(matches.map(hit => hit.phrase))];
  // Remove only complete synonym phrases, retaining the original question and its units.
  const fragments = [...question.matchAll(/[\p{L}\p{N}]+/gu)];
  const removed = new Set<number>();
  const normalizedWords = fragments.map(fragment => key(fragment[0]));
  for (const phrase of matchedSynonyms) {
    const parts = phrase.split(" ");
    for (let i=0; i<=fragments.length-parts.length; i++) {
      if (parts.every((part,offset) => normalizedWords[i+offset]===part)) {
        for (let offset=0; offset<parts.length; offset++) removed.add(i+offset);
      }
    }
  }
  let remainder = question;
  for (let i=fragments.length-1;i>=0;i--) {
    if (!removed.has(i)) continue;
    const end = fragments[i].index + fragments[i][0].length;
    while (removed.has(i-1)) i--;
    remainder = remainder.slice(0,fragments[i].index) + " " + remainder.slice(end);
  }
  remainder = remainder.trim();
  const remainderKey = key(remainder);
  const direct = products.filter(product => contains(normalized,key(product)));
  const partial = products.filter(product => words(product).some(word => word.length >= 3 &&
    contains(remainderKey,word) && !products.some(other => other !== product && words(other).includes(word))));
  const explicit = direct.length ? direct : partial;
  const picked = pending?.step === "product" && selected
    ? products.find(product => key(product) === key(selected))
    : explicit.length === 1 ? explicit[0] : products.length === 1 ? products[0] : undefined;
  const base = {question, productAliasIds, matchedSynonyms};
  if (!selected && (modelCodes(remainder).length || /(?:^|[^\p{L}\p{N}])\d{4,8}(?![\p{L}\p{N}])/u.test(remainder)) &&
      !direct.length) {
    return {...base, productAliasIds:[], searchQuery:remainder};
  }
  const noTask = !selected && words(remainder).every(word => word === "sanext" || word === "санекст" ||
    words(`${matches.map(hit => hit.group.name).join(" ")} ${picked ?? ""}`).some(nameWord => nameWord === word ||
      (word.length >= 4 && nameWord.length >= 4 && word.slice(0,-1) === nameWord.slice(0,-1))));
  if (noTask || !picked) {
    const step = noTask ? "task" : "product";
    const choices = noTask ? productTaskChoices : explicit.length > 1 ? explicit : products;
    const groupsLabel = unique(matches.map(hit => hit.group.name)).map(name => `«${name}»`).join(", ");
    return {...base, clarification:{question, step, choices} satisfies AliasClarification,
      prompt:noTask ? `Что вас интересует по ${groupsLabel}?` : "Уточните, какое изделие вас интересует."};
  }
  return {...base, product:picked, searchQuery:`${remainder}\n${picked}`,
    productAliasIds:[...new Set(matches.filter(hit => hit.group.products.some(product => key(product) === key(picked))).map(hit => hit.group.id))]};
}
