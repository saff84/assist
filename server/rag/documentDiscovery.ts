import { and, eq, or, desc, like, sql } from "drizzle-orm";
import { documents } from "../../drizzle/schema";
import { getDb } from "../db";
import type { DocumentType } from "./types";
import { tokenize } from "./textProcessing";

export type BasicDocumentHit = {
  id: number;
  filename: string;
  title: string | null;
  fileType: string;
  docType: DocumentType;
  chunksCount: number;
  downloadFilename?: string | null;
};

export function buildDocumentAttachment(
  doc: BasicDocumentHit,
  options?: { publicBaseUrl?: string | null }
) {
  const hasCompanion =
    typeof doc.downloadFilename === "string" && doc.downloadFilename.trim().length > 0;
  const prefix = (options?.publicBaseUrl || "").trim().replace(/\/+$/, "");
  const withBase = (path: string) => (prefix ? `${prefix}${path}` : path);

  if (hasCompanion) {
    const name = doc.downloadFilename!.trim();
    const base = withBase(`/api/documents/${doc.id}/companion`);
    return {
      type: "document" as const,
      documentId: doc.id,
      filename: name,
      title: doc.title,
      fileType: pathExt(name) || "pdf",
      docType: doc.docType,
      previewUrl: base,
      downloadUrl: `${base}?download=1`,
    };
  }

  const base = withBase(`/api/documents/${doc.id}/file`);
  return {
    type: "document" as const,
    documentId: doc.id,
    filename: doc.filename,
    title: doc.title,
    fileType: doc.fileType,
    docType: doc.docType,
    previewUrl: base,
    downloadUrl: `${base}?download=1`,
  };
}

function pathExt(filename: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(filename);
  return m ? m[1].toLowerCase() : "";
}

function scoreQueryToText(queryTokens: string[], queryNormalized: string, text: string): number {
  const hay = text.toLowerCase().replace(/ё/g, "е");
  if (!hay) return 0;

  let score = 0;
  for (const token of queryTokens) {
    if (token.length < 2) continue;
    if (hay.includes(token)) {
      // Prefer longer / alphanumeric model tokens
      score += token.length >= 4 ? 3 : 2;
      if (/[a-z]/i.test(token) && /\d/.test(token)) score += 2;
    }
  }
  if (hay.includes(queryNormalized)) score += 4;

  const compactHay = hay.replace(/[^a-z0-9а-яё]+/gi, "");
  const compactQuery = queryNormalized.replace(/[^a-z0-9а-яё]+/gi, "");
  if (compactQuery.length >= 5 && compactHay.includes(compactQuery)) score += 4;

  return score;
}

const productWord = /^(труб|фитинг|редуктор|клапан|коллектор|радиатор|насос|кран|заглушк|муфт|тройник|переходник|термостат|счетчик|фильтр|водонагревател|бак|термоголовк|воздухоотводчик)(?:а|у|е|о|ы|и|я|ю|ь|ов|ей|ом|ем|ой|ою|ам|ям|ами|ями|ах|ях)?$/u;
const passportWord = /^(?:тех)?паспорт[аыуе]?$/;
const applicationWords = new Set(["для", "к", "под", "с", "на", "в", "по", "при", "от"]);

function documentWords(text: string): string[] {
  return text.toLowerCase().replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function productKind(text: string): string | undefined {
  for (const word of documentWords(text)) {
    const kind = productWord.exec(word)?.[1];
    if (kind) return kind;
  }
}

export function documentProductKind(title: string, type: "passport" | "instruction"): string | undefined {
  const words = documentWords(title);
  if (type === "passport" && words.some(word => passportWord.test(word))) {
    return namedProduct(words);
  }
  return productKind(title);
}

function namedProduct(words: string[]): string | undefined {
  const passportAt = words.findIndex(word => passportWord.test(word));
  if (passportAt === -1) return undefined;
  const start = passportAt + (words[passportAt + 1] === "на" ? 2 : 1);
  for (const word of words.slice(start)) {
    if (applicationWords.has(word)) return undefined;
    const product = productWord.exec(word);
    if (product) return product[1];
  }
}

function namesUnderfloorHeating(words: string[]): boolean {
  return words.some((word, index) =>
    /^тепл(?:ый|ого|ому|ом|ым)$/.test(word) &&
    /^пол(?:а|у|е|ом)?$/.test(words[index + 1])
  );
}

export async function findBestDocumentsByTitle(
  query: string,
  docType: DocumentType,
  stopwords: Set<string>,
  limit = 3
): Promise<BasicDocumentHit[]> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const queryNormalized = query.trim().toLowerCase().replace(/ё/g, "е");
  const queryWords = documentWords(queryNormalized);
  const product = docType === "passport"
    ? queryWords.some(word => passportWord.test(word)) ? namedProduct(queryWords) : productKind(query)
    : undefined;
  const underfloorHeating = product && namesUnderfloorHeating(queryWords);
  const productPattern = `%${product}%`;
  const queryTokens = tokenize(queryNormalized, stopwords);
  // Keep short model/SKU-like tokens (STP, CM-1, 1181)
  const extraTokens = queryNormalized
    .split(/[^a-z0-9а-яё]+/i)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2 && !stopwords.has(t));
  const allTokens = Array.from(new Set([...queryTokens, ...extraTokens]));

  const candidateQuery = db
    .select({
      id: documents.id,
      filename: documents.filename,
      title: documents.title,
      fileType: documents.fileType,
      docType: documents.docType,
      chunksCount: documents.chunksCount,
      downloadFilename: documents.downloadFilename,
    })
    .from(documents)
    .where(and(
      eq(documents.status, "indexed"),
      eq(documents.docType, docType),
      product ? or(
        like(sql`replace(lower(${documents.title}), 'ё', 'е')`, productPattern),
        like(sql`replace(lower(${documents.filename}), 'ё', 'е')`, productPattern)
      ) : undefined
    ))
    .orderBy(desc(documents.createdAt));

  const candidates = await (product ? candidateQuery : candidateQuery.limit(500));
  return candidates
    .filter((d) => {
      if (!product) return true;
      const titleWords = documentWords(d.title ?? "");
      const filenameWords = documentWords(d.filename);
      return (namedProduct(titleWords) ?? namedProduct(filenameWords)) === product &&
        (!underfloorHeating || namesUnderfloorHeating(titleWords) || namesUnderfloorHeating(filenameWords));
    })
    .map((d) => {
      const title = d.title ?? "";
      const name = `${title} ${d.filename}`.trim();
      const score = scoreQueryToText(allTokens, queryNormalized, name);
      return { doc: d as BasicDocumentHit, score };
    })
    .filter((x) => product || x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.doc);
}

/** Explicit SKU in a file title is stronger evidence than a group-name match. */
export function exactDocumentSkuPattern(sku:string):string {
  if(!/^\d{4,8}$/.test(sku))throw new Error("Invalid numeric SKU");
  return `(^|[^0-9A-Za-zА-Яа-яЁё])${sku}([^0-9A-Za-zА-Яа-яЁё]|$)`;
}
export async function findDocumentsByExactSku(sku:string,docType:"passport"|"certificate"|"instruction"):Promise<BasicDocumentHit[]> {
  const pattern=exactDocumentSkuPattern(sku);
  const db=await getDb();if(!db)throw new Error("Database not available");
  return await db.select({id:documents.id,filename:documents.filename,title:documents.title,
    fileType:documents.fileType,docType:documents.docType,chunksCount:documents.chunksCount,downloadFilename:documents.downloadFilename})
    .from(documents).where(and(eq(documents.status,"indexed"),eq(documents.docType,docType),
      or(sql`${documents.title} REGEXP ${pattern}`,sql`${documents.filename} REGEXP ${pattern}`)))
    .orderBy(desc(documents.createdAt)).limit(30) as BasicDocumentHit[];
}
