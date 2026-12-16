import { modelCodes } from "../../shared/productScope";
import { extractDocumentSkus, lookupDocumentsForSku } from "../skuDocumentLookup";
import { documentProductKind, findBestDocumentsByTitle, findDocumentsByExactSku, productKind, type BasicDocumentHit } from "./documentDiscovery";
import { tokenize } from "./textProcessing";

const genericTerm = /^(?:санекст|sanext|паспорт|техпаспорт|инструкц|руководств|пособи|монтаж|уклад|установ|гарант|срок|температур|минимальн|максимальн|услов|разреш|допуст|мож|как|скольк|товар|оборудован|издели|модел|сер$|сери|линейк|артикул|предыдущ|контекст|вопрос|уточн|скача|скачив|пришл|отправ|прикреп|выда|покаж|получ|ссылк|файл|пдф$|pdf$|пожалуйст|нуж|подскажи)/i;

export async function resolveProductDocument(
  query: string,
  type: "passport" | "instruction",
  stopwords: Set<string>
): Promise<{document: BasicDocumentHit} | {document?: undefined; message: string}> {
  const label = type === "passport" ? "паспорт товара" : "инструкцию по монтажу";
  const clarification = `Уточните модель, артикул или серию изделия, чтобы выбрать ${label}.`;
  const skus = extractDocumentSkus(query);
  const models = modelCodes(query);
  if (skus.length > 1 || (!skus.length && models.length > 1)) return {message: clarification};

  let candidates: BasicDocumentHit[];
  if (skus.length === 1) {
    if (type === "passport") {
      const result = await lookupDocumentsForSku(skus[0], type, stopwords);
      candidates = result.status === "resolved" && (result.matchKind === "sku" || result.matchKind === "binding")
        ? result.documents : [];
    } else {
      candidates = await findDocumentsByExactSku(skus[0], type);
    }
  } else {
    const kind = productKind(query);
    const identityTerms = tokenize(query, stopwords)
      .filter(term => term.length >= 3 && !genericTerm.test(term) && !productKind(term));
    if (!models.length && !identityTerms.length) return {message: clarification};
    const titleQuery = models[0] ?? [kind, ...identityTerms].filter(Boolean).join(" ");
    const hits = await findBestDocumentsByTitle(titleQuery, type, stopwords, 500);
    candidates = hits.flatMap(document => {
      const title = `${document.title ?? ""} ${document.filename}`;
      if (models.length) return modelCodes(title).includes(models[0]) ? [document] : [];
      const documentKind = documentProductKind(document.title ?? "", type) ?? documentProductKind(document.filename, type);
      if (kind && kind !== documentKind) return [];
      const titleTerms = new Set(tokenize(title, stopwords));
      return identityTerms.every(term => titleTerms.has(term)) ? [document] : [];
    });
  }
  if (type === "passport") candidates = candidates.filter(doc => doc.fileType === "pdf");
  if (candidates.length === 1) return {document: candidates[0]};
  if (candidates.length > 1) {
    const names = candidates.slice(0, 5).map(doc => `- ${doc.title ?? doc.filename}`).join("\n");
    return {message: `Найдено несколько подходящих документов:\n\n${names}\n\n${clarification}`};
  }
  return {message: `Не удалось подобрать ${label} для указанного изделия. ${clarification}`};
}
