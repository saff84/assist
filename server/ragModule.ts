import { generateEmbeddingVector } from "./embeddingClient";
import { moderateAssistantResponse } from "./responseModeration";
import type { InsertChatHistoryRecord } from "../drizzle/schema";
import { getCachedSectionChunks } from "./rag/sectionCache";
import { extractDocumentSkus, lookupDocumentsForSku } from "./skuDocumentLookup";
import { trackIntentStage } from "./intentTrace";
import { clarifySearchFailure, hasProductSubject } from "./productQuestion";
import { runIntentPipeline } from "./intentPipeline";
import { composeAnswerSystemPrompt } from "./rag/answerSourcePolicy";
import { scopeInstallationModel } from "./rag/installationModelScope";
import { resolveProductDocument } from "./rag/productDocumentScope";
import { canBindProductSource, type DocumentSource } from "../shared/queryRouting";
import { retrievalScopeWhere, scopedProductBundle } from "./rag/sourceScope";
import { chunkInProductScope, hasSiblingModel, modelCodes } from "../shared/productScope";
import { and, eq, desc, sql } from "drizzle-orm";

import {
  chatHistory,
  documentChunks,
  documents,
  products,
  systemPrompts,
  faqEntries,
} from "../drizzle/schema";
import { getDb } from "./db";
import * as documentDb from "./documentDb";
import { invokeLLM as invokeBaseLLM } from "./_core/llm";
const invokeLLM = (input:Parameters<typeof invokeBaseLLM>[0]) => trackIntentStage("generation","Формирование ответа моделью",()=>invokeBaseLLM(input));
import { getLlmSettingsForInvoke } from "./llmSettingsDb";
import { getRagConfig } from "./rag/config";
import { getSystemPromptTemplate } from "./rag/promptLoader";
import {
  buildTermFrequency,
  createStopwordSet,
  extractSkuCandidates,
  hasCatalogIntent,
  hasInstallationIntent,
  normalizeToken,
  tokenize,
  truncateContent,
} from "./rag/textProcessing";
import { buildContext } from "./rag/contextBuilder";
import { rerankChunks } from "./rag/reranker";
import {
  buildDocumentAttachment,
  findBestDocumentsByTitle,
} from "./rag/documentDiscovery";
import * as companyKnowledge from "./companyKnowledge";

function publicAppBaseUrl(): string | null {
  const fromEnv = process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  return fromEnv || null;
}

function toDocumentAttachment(
  doc: Parameters<typeof buildDocumentAttachment>[0]
) {
  return buildDocumentAttachment(doc, { publicBaseUrl: publicAppBaseUrl() });
}
import type {
  ContextSourceEntry,
  ContextTableEntry,
  DocumentType,
  RAGConfig,
  RAGOptions,
  RetrievalDiagnostics,
  RetrieverChunk,
  ScoredChunk,
} from "./rag/types";

export interface RAGQuery {
  query: string;
  sessionId?: string;
  userId?: number;
  source: "website" | "bitrix24" | "test";
  topK?: number;
}

export interface RAGResponse {
  moderated?: boolean;
  needsClarification?: boolean;
  clarificationOptions?: import("../shared/intentProcessing").ClarificationOptions;
  response: string;
  sources: Array<{
    documentId: number;
    filename: string;
    chunkIndex: number;
    relevance: number;
    pageNumber?: number;
    sectionPath?: string;
    chunkContent?: string;
  }>;
  attachments?: Array<{
    type: "document";
    documentId: number;
    filename: string;
    title?: string | null;
    fileType: string;
    docType: DocumentType;
    previewUrl: string;
    downloadUrl: string;
  }>;
  chunks?: Array<{
    documentId: number;
    chunkIndex: number;
    sectionPath: string;
    pageNumber: number;
    elementType: string;
    filename: string;
    relevance: number;
    hasTable: boolean;
    chunkContent?: string;
  }>;
  responseTime: number;
  tokensUsed: number;
  suggestedTopics?: Array<
    "products" | "instructions" | "installation" | "certificates" | "passports" | "warranty"
  >;
  mode?: "company" | "scoped";
  diagnostics?: {
    retrieval: RetrievalDiagnostics;
    context: string;
    usedSources: ContextSourceEntry[];
  };
}

interface DocumentMeta {
  id: number;
  filename: string;
  docType: DocumentType;
  processingType: string;
  title?: string | null;
}

interface RetrievalResult {
  chunks: ScoredChunk[];
  diagnostics: RetrievalDiagnostics;
  documentMeta: Map<number, DocumentMeta>;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const TOKEN_CHAR_RATIO = 4;

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const magnitude = Math.sqrt(normA) * Math.sqrt(normB);
  if (magnitude === 0) {
    return 0;
  }

  return dot / magnitude;
}

function normalizeVector(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    return vector.slice();
  }
  return vector.map((value) => value / norm);
}

async function generateEmbedding(
  text: string,
  config: RAGConfig,
  dimensionsHint?: number
): Promise<number[] | null> {
  const result = await generateEmbeddingVector(text, {
    model: config.retrieval.embeddingModel,
    maxChars: 4000,
    retries: 1,
  });
  if (!result.embedding) {
    console.error(`[RAG] Embedding failed: ${result.error || "unknown"}`);
    return null;
  }
  // dimensionsHint kept for API compat; Ollama model defines size.
  void dimensionsHint;
  return result.embedding;
}

function computeBm25Score(
  queryTerms: string[],
  termFrequency: Map<string, number>,
  docLength: number,
  avgDocLength: number,
  docFrequency: Map<string, number>,
  totalDocs: number
): number {
  if (!queryTerms.length) {
    return 0;
  }

  let score = 0;

  for (const term of queryTerms) {
    const tf = termFrequency.get(term) ?? 0;
    if (tf === 0) continue;

    const df = docFrequency.get(term) ?? 0.5;
    const idf = Math.log((totalDocs - df + 0.5) / (df + 0.5) + 1);

    const numerator = tf * (BM25_K1 + 1);
    const denominator =
      tf +
      BM25_K1 *
        (1 -
          BM25_B +
          (BM25_B * docLength) / (avgDocLength <= 0 ? 1 : avgDocLength));

    score += idf * (numerator / denominator);
  }

  return score;
}

function applyMmr(
  candidates: ScoredChunk[],
  lambda: number,
  targetSize: number
): ScoredChunk[] {
  const selected: ScoredChunk[] = [];
  const remaining = [...candidates];

  while (selected.length < targetSize && remaining.length > 0) {
    let bestIndex = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i];

      let diversity = 0;
      if (selected.length > 0) {
        diversity = Math.max(
          ...selected.map((item) =>
            cosineSimilarity(
              candidate.embeddingVector ?? [],
              item.embeddingVector ?? []
            )
          )
        );
      }

      const mmrScore = lambda * candidate.relevance - (1 - lambda) * diversity;
      if (mmrScore > bestScore) {
        bestScore = mmrScore;
        bestIndex = i;
      }
    }

    const [chosen] = remaining.splice(bestIndex, 1);
    selected.push(chosen);
  }

  return selected;
}

async function fetchRawChunks(
  config: RAGConfig, options?:RAGOptions, installationQuery?: string
): Promise<{
  chunks: Array<{
    id: number;
    documentId: number;
    content: string;
    chunkIndex: number;
    embedding: string | null;
    bm25Terms: string | null;
    pageNumber: number | null;
    sectionPath: string | null;
    metadata: any;
    tableJson: Array<Record<string, string | number | null>> | null | undefined;
    docType: DocumentType;
    processingType: string;
    filename: string;
    title: string | null;
  }>;
  documentMeta: Map<number, DocumentMeta>;
}> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database not available");
  }

  const requestedModels = installationQuery ? modelCodes(installationQuery) : [];
  const modelTitlePriority = requestedModels.length === 1
    ? [sql`CASE WHEN LOCATE(${requestedModels[0].toLowerCase()}, LOWER(COALESCE(${documents.title}, ${documents.filename}))) > 0 THEN 0 ELSE 1 END`]
    : [];
  const chunkColumns = {
      id: documentChunks.id,
      documentId: documentChunks.documentId,
      content: documentChunks.content,
      chunkIndex: documentChunks.chunkIndex,
      embedding: documentChunks.embedding,
      bm25Terms: documentChunks.bm25Terms,
      pageNumber: documentChunks.pageNumber,
      sectionPath: documentChunks.sectionPath,
      metadata: documentChunks.chunkMetadata,
      tableJson: documentChunks.tableJson,
      docType: documents.docType,
      processingType: documents.processingType,
      filename: documents.filename,
      title: documents.title,
  };
  const rows = await db
    .select(chunkColumns)
    .from(documentChunks)
    .innerJoin(documents, eq(documentChunks.documentId, documents.id))
    .where(retrievalScopeWhere(options))
    // Prefer newer chunks; avoid arbitrary slice of unordered corpus
    .orderBy(...modelTitlePriority, desc(documentChunks.id))
    .limit(Math.max(config.retrieval.maxInitialChunks, 500));

  const includeFaq=!options?.productScope&&(!options?.allowedDocumentTypes||options.allowedDocumentTypes.includes("warranty_faq"))&&(!options?.forceDocumentType||options.forceDocumentType==="warranty_faq"||options.allowedDocumentTypes?.includes("warranty_faq"));
  const faqRows = includeFaq?await db
    .select({
      id: faqEntries.id,
      title: faqEntries.title,
      content: faqEntries.content,
      embedding: faqEntries.embedding,
      bm25Terms: faqEntries.bm25Terms,
      images: faqEntries.images,
      tags: faqEntries.tags,
    })
    .from(faqEntries)
    .limit(5000):[];

  const meta = new Map<number, DocumentMeta>();

  rows.forEach((row) => {
    if (!meta.has(row.documentId)) {
      meta.set(row.documentId, {
        id: row.documentId,
        filename: row.filename,
        docType: row.docType,
        processingType: row.processingType,
        title: row.title,
      });
    }
  });

  // Merge FAQ entries as pseudo-chunks under a single virtual "document"
  const FAQ_DOC_ID = 0;
  if (faqRows.length > 0) {
    meta.set(FAQ_DOC_ID, {
      id: FAQ_DOC_ID,
      filename: "FAQ (ручной ввод)",
      docType: "warranty_faq",
      processingType: "warranty_faq",
      title: "FAQ (ручной ввод)",
    });
  }

  const faqAsChunks = faqRows.map((f) => ({
    id: 1_000_000_000 + f.id, // avoid collisions with document_chunks ids
    documentId: FAQ_DOC_ID,
    content: f.content,
    chunkIndex: f.id,
    embedding: f.embedding,
    bm25Terms: f.bm25Terms,
    pageNumber: null,
    sectionPath: `FAQ: ${f.title}`.slice(0, 512),
    metadata: {
      source: "faq_entry",
      faqEntryId: f.id,
      title: f.title,
      images: f.images ?? [],
      tags: f.tags ?? [],
    },
    tableJson: null,
    docType: "warranty_faq" as const,
    processingType: "warranty_faq",
    filename: "FAQ (ручной ввод)",
    title: f.title,
  }));

  const supplementalChunks: typeof rows = [];
  const passportWithIndexedMarkdown = new Set<number>();
  let supplementalChunkId = 0;
  for (const id of options?.supplementalPdfIds ?? options?.documentIds ?? []) {
    if (rows.some(row => row.documentId === id && row.docType !== "passport")) continue;
    const doc = await documentDb.getDocumentById(id);
    if (doc?.status === "indexed" && doc.docType === "passport" && doc.fileType === "pdf") {
      try {
        const { matchesPassportSource, installationPath, passportSourceHash } = await import("./installationKnowledge");
        const [derived] = await db.select({
          id: documents.id,
          downloadFilename: documents.downloadFilename,
          contentHash: documents.contentHash,
          documentMetadata: documents.documentMetadata,
        }).from(documents).where(and(
          eq(documents.filename, `passport-${id}.md`),
          eq(documents.docType, "installation"),
          eq(documents.fileType, "md"),
          eq(documents.status, "indexed"),
        )).limit(1);
        if (derived && matchesPassportSource(derived, passportSourceHash(doc))) {
          const chunks = await db.select(chunkColumns).from(documentChunks)
            .innerJoin(documents, eq(documentChunks.documentId, documents.id))
            .where(and(eq(documents.id, derived.id), eq(documents.status, "indexed")))
            .orderBy(documentChunks.chunkIndex)
            .limit(Math.max(config.retrieval.maxInitialChunks, 500));
          if (chunks.length) {
            passportWithIndexedMarkdown.add(id);
            meta.set(id, {id, filename:doc.filename, title:doc.title, docType:"passport", processingType:"passport"});
            supplementalChunks.push(...chunks.map(chunk => ({
              ...chunk, id:--supplementalChunkId, documentId:id, filename:doc.filename, title:doc.title,
              docType:"passport" as const, processingType:"passport" as const,
            })));
            continue;
          }
        }
        if (rows.some(row => row.documentId === id)) continue;
        const { pdfToMarkdown } = await import("./pdfMarkdown");
        const markdown = await pdfToMarkdown(installationPath(doc.id, doc.filename), doc.title ?? doc.filename);
        const chunks = markdown.split(/^## Страница (\d+)\s*$/m).slice(1);
        meta.set(doc.id, {id:doc.id, filename:doc.filename, title:doc.title, docType:"passport", processingType:"passport"});
        supplementalChunks.push(...chunks.flatMap((page, index) => {
            if (index % 2 !== 0) return [];
            const content = chunks[index + 1].trim();
            if (content.startsWith("> На странице нет извлекаемого текста")) return [];
            return [{
              id: --supplementalChunkId, documentId: doc.id, content, chunkIndex: Number(page) - 1,
              embedding: null, bm25Terms: null, pageNumber: Number(page), sectionPath: null,
              metadata: null, tableJson: null, docType: "passport" as const,
              processingType: "passport" as const, filename: doc.filename, title: doc.title,
            }];
        }));
      } catch (error) {
        console.warn("[RAG] Unable to read passport text", doc.id, error);
      }
    }
  }

  return {
    chunks: [...rows.filter(row => !passportWithIndexedMarkdown.has(row.documentId)), ...supplementalChunks, ...faqAsChunks],
    documentMeta: meta,
  };
}

function prepareRetrieverChunks(
  rows: Awaited<ReturnType<typeof fetchRawChunks>>["chunks"],
  stopwords: Set<string>
): {
  chunkStats: RetrieverChunk[];
  docFrequency: Map<string, number>;
  avgDocLength: number;
} {
  const docFrequency = new Map<string, number>();
  const chunkStats: RetrieverChunk[] = rows.map((row) => {
    let parsedEmbedding: number[] | null = null;
    if (row.embedding) {
      try {
        const parsed = JSON.parse(row.embedding);
        if (Array.isArray(parsed)) {
          parsedEmbedding = parsed;
        }
      } catch {
        parsedEmbedding = null;
      }
    }

    let metadata: Record<string, any> | null = null;
    if (row.metadata) {
      if (typeof row.metadata === "string") {
        try {
          metadata = JSON.parse(row.metadata);
        } catch {
          metadata = { raw: row.metadata };
        }
      } else {
        metadata = row.metadata;
      }
    }

    // Prefer precomputed lexical terms when available (avoids re-tokenizing)
    let termFrequency: Map<string, number>;
    if (typeof row.bm25Terms === "string" && row.bm25Terms.trim().length > 0) {
      termFrequency = new Map();
      for (const term of row.bm25Terms.split(/\s+/).filter(Boolean)) {
        termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);
      }
    } else {
      termFrequency = buildTermFrequency(row.content, stopwords);
    }

    termFrequency.forEach((_, term) => {
      docFrequency.set(term, (docFrequency.get(term) ?? 0) + 1);
    });

    const termCount = Array.from(termFrequency.values()).reduce(
      (sum, value) => sum + value,
      0
    );

    // Merge tableJson into metadata if available
    if (row.tableJson && Array.isArray(row.tableJson) && row.tableJson.length > 0) {
      if (!metadata) {
        metadata = {};
      }
      metadata.tableJson = row.tableJson;
    }

    return {
      id: row.id,
      documentId: row.documentId,
      content: row.content,
      chunkIndex: row.chunkIndex,
      embeddingVector: parsedEmbedding
        ? normalizeVector(parsedEmbedding)
        : null,
      termFrequency,
      termCount: termCount || 1,
      pageNumber: row.pageNumber,
      sectionPath: row.sectionPath,
      metadata,
      docType: row.docType,
      processingType: row.processingType,
      filename: row.filename,
      heading: metadata?.heading ?? metadata?.section ?? null,
      tags: Array.isArray(metadata?.tags)
        ? metadata?.tags.map((tag: string) => tag.toString())
        : undefined,
    };
  });

  const avgDocLength =
    chunkStats.reduce((sum, chunk) => sum + chunk.termCount, 0) /
      (chunkStats.length || 1) || 1;

  return { chunkStats, docFrequency, avgDocLength };
}

async function computeProductBoosts(
  querySkuTokens: string[]
): Promise<Map<number, number>> {
  if (!querySkuTokens.length) {
    return new Map();
  }

  const db = await getDb();
  if (!db) {
    return new Map();
  }

  const rows = await db
    .select({
      documentId: products.documentId,
      sku: products.sku,
    })
    .from(products);

  const normalizedTokens = new Set(
    querySkuTokens.map((token) => token.replace(/[-–]/g, "").toUpperCase())
  );

  const matches = new Map<number, number>();
  rows.forEach((row) => {
    const token = row.sku.replace(/[-–]/g, "").toUpperCase();
    if (normalizedTokens.has(token)) {
      matches.set(row.documentId, (matches.get(row.documentId) ?? 0) + 1);
    }
  });

  return matches;
}

/** Stems that are too common to identify a specific catalog product alone. */
const GENERIC_PRODUCT_STEMS = new Set([
  "труб",
  "фитинг",
  "издели",
  "систем",
  "sanext",
  "санекст",
  "каталог",
  "характеристик",
  "параметр",
  "описан",
  "применен",
  // Intent / boilerplate — not product identity
  "монтаж",
  "монтир",
  "монтировать",
  "смонтировать",
  "установ",
  "устанавливать",
  "установить",
  "подключ",
  "подключать",
  "подключить",
  "инструкц",
  "номенклатур",
  "раздел",
  "документ",
  "баз",
  "знан",
]);

/** Product/topic stems from the query (excludes intent fluff). */
function extractDistinctiveQueryTokens(queryTokens: string[]): string[] {
  return queryTokens.filter(
    (token) => !GENERIC_PRODUCT_STEMS.has(token) && token.length >= 4
  );
}

function chunkHitsDistinctiveTerms(
  distinctiveQuery: string[],
  titleTokens: string[],
  chunk: RetrieverChunk
): { hitInTitle: boolean; hitInContent: boolean } {
  const hitInTitle = distinctiveQuery.some((token) => titleTokens.includes(token));
  const hitInContent = distinctiveQuery.some((token) => {
    if (chunk.termFrequency?.has(token)) return true;
    if (token.length < 4) return false;
    const content = chunk.content.toLowerCase();
    if (content.includes(token)) return true;
    // Soft prefix: теплосчетчик ↔ теплосчётчик / теплосчетчик*
    return Array.from(chunk.termFrequency?.keys() ?? []).some(
      (term) =>
        term.startsWith(token.slice(0, Math.min(6, token.length))) ||
        token.startsWith(term.slice(0, Math.min(6, term.length)))
    );
  });
  return { hitInTitle, hitInContent };
}
function resolveDocumentTitleTokens(
  document: DocumentMeta,
  stopwords: Set<string>
): string[] {
  const rawTitle =
    (typeof document.title === "string" && document.title.trim()) ||
    (typeof document.filename === "string"
      ? document.filename.replace(/\.[^.]+$/i, "").replace(/[_-]+/g, " ")
      : "");
  return rawTitle ? tokenize(rawTitle, stopwords) : [];
}

function computeBoosts(
  chunk: RetrieverChunk,
  queryNormalized: string,
  queryTokens: string[],
  stopwords: Set<string>,
  document: DocumentMeta,
  skuTokens: string[],
  matchesByDoc: Map<number, number>,
  config: RAGConfig,
  intents: { installation: boolean; catalog: boolean }
): { totalBoost: number; reasons: string[] } {
  const boosts = config.retrieval.boosts;
  const reasons: string[] = [];
  let total = 0;
  const queryTokenSet = new Set(queryTokens);
  if (document.docType === "passport" && /гарант/i.test(queryNormalized) &&
      /гаранти(?:я|и|ю)|гарантий|гаранти[йи]н/i.test(chunk.content)) {
    total += 0.3;
    reasons.push("passport_warranty");
  }

  // Lightweight synonym expansion for better section matching (esp. passports)
  const manufacturerQuery =
    queryNormalized.includes("производ") || queryNormalized.includes("изготов");
  if (manufacturerQuery) {
    // Add both base/stem forms to maximize overlap with tokenizers
    ["производител", "производитель", "изготовител", "изготовитель"].forEach(
      (t) => queryTokenSet.add(t)
    );
  }

  const sectionCandidate =
    chunk.metadata?.section ?? chunk.heading ?? chunk.sectionPath ?? null;
  if (
    typeof sectionCandidate === "string" &&
    tokenize(sectionCandidate, stopwords).some((token) =>
      queryTokenSet.has(token)
    )
  ) {
    total += boosts.sectionMatch;
    reasons.push("section_match");
  }

  // Avoid misrouting "производитель/изготовитель" questions into warranty sections.
  if (manufacturerQuery) {
    const queryAsksWarranty = queryNormalized.includes("гарант");
    const sectionLower =
      typeof chunk.sectionPath === "string" ? chunk.sectionPath.toLowerCase() : "";
    const contentLower = chunk.content.toLowerCase();

    // Stronger heuristics for passports/certificates: "производитель" often appears in warranty text
    // ("Производитель гарантирует...") and should not win manufacturer queries.
    if (!queryAsksWarranty && sectionLower.includes("гарант")) {
      total -= 0.7;
      reasons.push("manufacturer_guarantee_penalty");
    }
    if (!queryAsksWarranty && contentLower.includes("производитель гарантирует")) {
      total -= 0.4;
      reasons.push("manufacturer_guarantee_phrase_penalty");
    }

    if (sectionLower.includes("изготов")) {
      total += 0.8;
      reasons.push("manufacturer_section_bonus");
    } else if (
      sectionLower.includes("производ") &&
      !sectionLower.includes("гарант")
    ) {
      total += 0.35;
      reasons.push("manufacturer_section_soft_bonus");
    }
  }

  const titleTokens = resolveDocumentTitleTokens(document, stopwords);
  if (titleTokens.length > 0) {
    const titleOverlap = titleTokens.filter((token) => queryTokenSet.has(token));
    if (titleOverlap.length > 0) {
      total += boosts.titleMatch;
      reasons.push("title_match");

      const coverage = titleOverlap.length / titleTokens.length;
      const queryCoverage = titleOverlap.length / Math.max(queryTokens.length, 1);
      // Prefer the product whose title is largely covered by the query
      // ("Труба Теплый пол" vs generic "Труба ... без барьера").
      if (coverage >= 0.5 || (titleOverlap.length >= 2 && queryCoverage >= 0.4)) {
        const coverageBoost =
          (boosts.titleCoverage ?? 0.32) *
          Math.min(1, Math.max(coverage, queryCoverage));
        total += coverageBoost;
        reasons.push("title_coverage");
      }
      if (coverage >= 0.75 && titleOverlap.length >= 2) {
        total += 0.2;
        reasons.push("title_strong_match");
      }
    }
  }

  // Product/topic gate: demote chunks that miss distinctive query terms
  // (e.g. "теплосчетчики" must not pull STP_B nomenclature).
  const distinctiveQuery = extractDistinctiveQueryTokens(queryTokens);
  if (distinctiveQuery.length > 0) {
    const { hitInTitle, hitInContent } = chunkHitsDistinctiveTerms(
      distinctiveQuery,
      titleTokens,
      chunk
    );
    const applyGate =
      (intents.catalog && document.docType === "catalog") ||
      (intents.installation && document.docType === "instruction") ||
      document.docType === "instruction";

    if (applyGate && !hitInTitle && !hitInContent) {
      total -= intents.installation ? 0.55 : 0.35;
      reasons.push("missing_distinctive_terms");
    } else if (hitInTitle) {
      total += intents.installation ? 0.28 : 0.18;
      reasons.push("distinctive_title_hit");
    } else if (hitInContent && intents.installation) {
      total += 0.12;
      reasons.push("distinctive_content_hit");
    }
  }

  // Installation Q&A: nomenclature/SKU tables are not mounting steps
  if (intents.installation && document.docType === "instruction") {
    const sectionBlob = `${chunk.sectionPath ?? ""} ${
      chunk.metadata?.section ?? ""
    } ${chunk.heading ?? ""}`.toLowerCase();
    const head = chunk.content.slice(0, 400).toLowerCase();
    const looksLikeNomenclature =
      sectionBlob.includes("номенклатур") ||
      head.includes("[таблица номенклатуры") ||
      (head.includes("артикул") &&
        !/монтаж|установ|подключ|креплен/.test(head));
    if (looksLikeNomenclature) {
      total -= 0.4;
      reasons.push("installation_nomenclature_penalty");
    }
  }

  if (chunk.tags && chunk.tags.length > 0) {
    const hasTagMatch = chunk.tags.some((tag) =>
      tokenize(tag, stopwords).some((token) => queryTokenSet.has(token))
    );
    if (hasTagMatch) {
      total += boosts.tagMatch;
      reasons.push("tag_match");
    }
  }

  const variantNormalized =
    typeof (chunk.metadata as any)?.productVariantNormalized === "string"
      ? ((chunk.metadata as any).productVariantNormalized as string)
      : typeof (chunk.metadata as any)?.variantNormalized === "string"
      ? ((chunk.metadata as any).variantNormalized as string)
      : typeof (chunk.metadata as any)?.productItemName === "string"
      ? ((chunk.metadata as any).productItemName as string)
      : typeof (chunk.metadata as any)?.itemName === "string"
      ? ((chunk.metadata as any).itemName as string)
      : null;
  if (boosts.variantMatch > 0 && variantNormalized) {
    const variantTokens = tokenize(variantNormalized, stopwords);
    const matchedVariant = variantTokens.filter((token) =>
      queryTokenSet.has(token)
    );
    if (matchedVariant.length > 0) {
      total += boosts.variantMatch;
      reasons.push("variant_match");
      const vCoverage = matchedVariant.length / Math.max(variantTokens.length, 1);
      if (vCoverage >= 0.5 && matchedVariant.length >= 2) {
        total += boosts.variantMatch * 0.5;
        reasons.push("variant_strong_match");
      }
    }
  }

  if (skuTokens.length > 0) {
    const normalizedContent = chunk.content.replace(/[-–]/g, "").toUpperCase();
    const skuMatch = skuTokens.some((sku) =>
      normalizedContent.includes(sku.toUpperCase())
    );
    if (skuMatch) {
      total += boosts.skuMatch;
      reasons.push("sku_match_chunk");
    }
    const docMatchCount = matchesByDoc.get(chunk.documentId);
    if (docMatchCount && docMatchCount > 0) {
      total += Math.min(boosts.skuMatch * docMatchCount, boosts.skuMatch * 2);
      reasons.push("sku_match_document");
    }
  }

  if (intents.installation) {
    if (chunk.docType === "instruction") {
      total += boosts.instructionPriority;
      reasons.push("installation_instruction_priority");
    } else if (chunk.docType === "catalog") {
      total -= boosts.catalogPriority / 2;
      reasons.push("installation_catalog_penalty");
    }
  }

  if (intents.catalog) {
    if (chunk.docType === "catalog") {
      total += boosts.catalogPriority;
      reasons.push("catalog_priority");
    } else if (chunk.docType === "instruction") {
      total -= boosts.catalogPriority / 2;
      reasons.push("catalog_instruction_penalty");
    }
  }

  const overlapTokens = new Set<string>();
  queryTokens.forEach((token) => {
    if (chunk.termFrequency?.has(token)) {
      overlapTokens.add(token);
    }
  });

  if (overlapTokens.size > 0 && boosts.termOverlap > 0) {
    const capped =
      boosts.termOverlap * Math.min(overlapTokens.size, 4);
    total += capped;
    reasons.push("term_overlap");
  }

  const radiatorQuery =
    intents.installation &&
    (queryNormalized.includes("радиатор") ||
      queryTokens.some((token) => token.startsWith("радиатор")));

  if (radiatorQuery && boosts.radiatorSectionPriority > 0) {
    const chunkHasRadiator =
      chunk.termFrequency?.has("радиатор") ||
      chunk.content.toLowerCase().includes("радиатор");
    if (chunkHasRadiator) {
      total += boosts.radiatorSectionPriority;
      reasons.push("radiator_keyword");
    }

    const sectionString =
      typeof chunk.metadata?.section === "string"
        ? chunk.metadata.section.toLowerCase()
        : "";
    if (
      (chunk.sectionPath && chunk.sectionPath.startsWith("1.5")) ||
      sectionString.includes("радиатор")
    ) {
      total += boosts.radiatorSectionPriority / 2;
      reasons.push("radiator_section");
    }
  }

  // Heat meters (теплосчётчики) — same pattern as radiators
  const heatMeterQuery =
    intents.installation &&
    (queryNormalized.includes("теплосчет") ||
      queryNormalized.includes("теплосчёт") ||
      queryTokens.some(
        (token) =>
          token.startsWith("теплосчет") || token.startsWith("теплосчёт")
      ));
  if (heatMeterQuery) {
    const contentLower = chunk.content.toLowerCase();
    const titleHit = titleTokens.some(
      (t) => t.startsWith("теплосчет") || t.startsWith("теплосчёт")
    );
    const contentHit =
      contentLower.includes("теплосчет") ||
      contentLower.includes("теплосчёт") ||
      chunk.termFrequency?.has("теплосчетчик") ||
      Array.from(chunk.termFrequency?.keys() ?? []).some((t) =>
        t.startsWith("теплосчет")
      );
    if (titleHit || contentHit) {
      total += boosts.radiatorSectionPriority ?? 0.35;
      reasons.push("heat_meter_keyword");
    } else if (document.docType === "instruction") {
      total -= 0.25;
      reasons.push("heat_meter_mismatch");
    }
  }

  return { totalBoost: total, reasons };
}

async function retrieveAndScoreChunks(
  query: string,
  config: RAGConfig,
  options: RAGOptions | undefined
): Promise<RetrievalResult> {
  const stopwords = createStopwordSet(config.retrieval.stopwords.extra);
  const queryTokens = tokenize(query, stopwords);
  const queryNormalized = normalizeToken(query);
  const skuTokens = extractSkuCandidates(query);
  const intents = {
    installation:
      hasInstallationIntent(query) ||
      options?.forceDocumentType === "instruction" ||
      options?.forceDocumentType === "installation",
    catalog:
      hasCatalogIntent(query) || options?.forceDocumentType === "catalog",
  };

  const { chunks: allRawChunks, documentMeta } = await fetchRawChunks(config,options,intents.installation ? query : undefined);
  const typedChunks = options?.allowedDocumentTypes
    ? allRawChunks.filter(chunk => options.allowedDocumentTypes!.includes(chunk.docType))
    : allRawChunks;
  const modelChunks = intents.installation && !options?.productScope && !options?.searchDocumentText
    ? scopeInstallationModel(query, typedChunks)
    : typedChunks;
  const rawChunks=options?.productScope?modelChunks.filter(chunk=>chunkInProductScope(chunk,options.productScope!)):modelChunks;
  if (!rawChunks.length) {
    return {
      chunks: [],
      diagnostics: {
        topOriginal: [],
        topAfterMmr: [],
        appliedBoosts: {},
        rerankerApplied: false,
      },
      documentMeta,
    };
  }

  const queryEmbedding = await generateEmbedding(query, config);

  const { chunkStats, docFrequency, avgDocLength } = prepareRetrieverChunks(
    rawChunks,
    stopwords
  );

  const matchesByDoc = await computeProductBoosts(skuTokens);

  const rawBm25Scores: number[] = [];
  const scoredBase = chunkStats.map((chunk) => {
    const bm25 = computeBm25Score(
      queryTokens,
      chunk.termFrequency,
      chunk.termCount,
      avgDocLength,
      docFrequency,
      chunkStats.length
    );
    rawBm25Scores.push(bm25);
    return { chunk, bm25 };
  });

  const maxBm25 = Math.max(...rawBm25Scores, 0.0001);

  const chunksWithScores: ScoredChunk[] = scoredBase.map(({ chunk, bm25 }) => {
    const embeddingVector = chunk.embeddingVector;
    const embeddingScore =
      queryEmbedding && embeddingVector
        ? cosineSimilarity(queryEmbedding, embeddingVector)
        : 0;

    const docInfo =
      documentMeta.get(chunk.documentId) ??
        ({
          id: chunk.documentId,
          filename: chunk.filename,
          docType: chunk.docType,
          processingType: chunk.processingType,
        } as DocumentMeta);

    const { totalBoost, reasons } = computeBoosts(
      { ...chunk, embeddingVector },
      queryNormalized,
      queryTokens,
      stopwords,
      docInfo,
      skuTokens,
      matchesByDoc,
      config,
      intents
    );

    // Cap boosts so they cannot fully dominate similarity
    const cappedBoost = Math.max(-0.5, Math.min(totalBoost, 0.85));
    const bm25Norm = bm25 / maxBm25;

    const weights = config.retrieval.hybridWeights;
    // If no query embedding, lean on BM25 more
    const useEmbedding = queryEmbedding && (!options?.productDocumentType && !options?.searchDocumentText || embeddingVector);
    const embW = useEmbedding ? weights.embedding : 0.15;
    const bm25W = useEmbedding ? weights.bm25 : 0.85;
    const hybrid = embW * embeddingScore + bm25W * bm25Norm + cappedBoost;

    return {
      ...chunk,
      // Never invent fake embeddings for scoring — BM25 covers missing vectors
      embeddingVector: embeddingVector ?? null,
      bm25Score: bm25Norm,
      embeddingScore,
      boostedScore: cappedBoost,
      hybridScore: hybrid,
      relevance: hybrid,
      boostsApplied: reasons,
    };
  });

  let candidateChunks = chunksWithScores;
  if (options?.allowedDocumentTypes) {
    candidateChunks = candidateChunks.filter(chunk => options.allowedDocumentTypes!.includes(chunk.docType));
  } else if (options?.forceDocumentType) {
    candidateChunks = candidateChunks.filter(
      (chunk) => chunk.docType === options.forceDocumentType
    );
  }
  const hasVariantPreference = chunksWithScores.some((chunk) =>
    chunk.boostsApplied.includes("variant_match")
  );

  // Soft preference: variant boost already in score; keep variant chunks ahead on ties,
  // but do NOT hard-filter. Final sort must preserve this (not wipe with pure relevance).
  const sorted = [...candidateChunks]
    .sort((a, b) => {
      if (hasVariantPreference) {
        const aVar = a.boostsApplied.includes("variant_match") ? 1 : 0;
        const bVar = b.boostsApplied.includes("variant_match") ? 1 : 0;
        if (aVar !== bVar) return bVar - aVar;
      }
      return b.relevance - a.relevance;
    })
    .slice(
      0,
      options?.topK ?? config.retrieval.mmr.candidatePoolSize
    );

  const mmrSelected = options?.productScope?scopedProductBundle(candidateChunks,query,config.retrieval.answerThreshold):applyMmr(
    sorted,
    config.retrieval.mmr.lambda,
    config.retrieval.mmr.resultCount
  );

  const diag: RetrievalDiagnostics = {
    topOriginal: sorted.slice(0, 10).map((chunk) => ({
      id: chunk.id,
      relevance: chunk.relevance,
      filename: chunk.filename,
    })),
    topAfterMmr: mmrSelected.slice(0, 10).map((chunk) => ({
      id: chunk.id,
      relevance: chunk.relevance,
      filename: chunk.filename,
    })),
    appliedBoosts: Object.fromEntries(
      mmrSelected.map((chunk) => [
        chunk.id,
        chunk.boostsApplied.slice(),
      ])
    ),
    rerankerApplied: false,
  };

  return {
    chunks: mmrSelected,
    diagnostics: diag,
    documentMeta,
  };
}

function enforceContextCaps(
  chunks: ScoredChunk[],
  _documentMeta: Map<number, DocumentMeta>,
  config: RAGConfig,
  options?: {
    queryTokens?: string[];
    installation?: boolean;
    preserveOrder?: boolean;
  }
): { limited: ScoredChunk[]; selectedDocs: Map<number, ScoredChunk[]> } {
  const caps = config.retrieval.contextCaps;
  if (!chunks.length) {
    return { limited: [], selectedDocs: new Map() };
  }

  const distinctive = extractDistinctiveQueryTokens(options?.queryTokens ?? []);
  const stopwords = createStopwordSet(config.retrieval.stopwords.extra);

  const grouped = new Map<number, ScoredChunk[]>();
  chunks.forEach((chunk) => {
    if (!grouped.has(chunk.documentId)) {
      grouped.set(chunk.documentId, []);
    }
    grouped.get(chunk.documentId)!.push(chunk);
  });

  if(!options?.preserveOrder)grouped.forEach((list) =>
    list.sort((a, b) => b.relevance - a.relevance)
  );

  const docAverages = Array.from(grouped.entries()).map(
    ([documentId, list]) => {
      const avg =
        list.reduce((sum, chunk) => sum + chunk.relevance, 0) /
        (list.length || 1);
      const titleTokens = resolveDocumentTitleTokens(
        {
          id: documentId,
          filename: list[0]?.filename ?? "",
          docType: list[0]?.docType ?? "general",
          processingType: list[0]?.processingType ?? "general",
          title: null,
        },
        stopwords
      );
      // Prefer filename/title tokens from first chunk's known fields
      const fileTokens = tokenize(
        (list[0]?.filename ?? "").replace(/\.[^.]+$/i, "").replace(/[_-]+/g, " "),
        stopwords
      );
      const hitsDistinctive =
        distinctive.length === 0 ||
        list.some((chunk) => {
          const { hitInTitle, hitInContent } = chunkHitsDistinctiveTerms(
            distinctive,
            [...titleTokens, ...fileTokens],
            chunk
          );
          return hitInTitle || hitInContent;
        });
      return { documentId, avg, list, hitsDistinctive };
    }
  );

  docAverages.sort((a, b) => {
    // Prefer docs that match product terms when available
    if (a.hitsDistinctive !== b.hitsDistinctive) {
      return a.hitsDistinctive ? -1 : 1;
    }
    return b.avg - a.avg;
  });

  const selected: ScoredChunk[] = [];
  const selectedPerDoc = new Map<number, ScoredChunk[]>();

  if (!docAverages.length) {
    return { limited: selected, selectedDocs: selectedPerDoc };
  }

  const primaryDoc = docAverages[0];
  const primaryLimit = Math.min(
    caps.maxChunksPerDoc,
    Math.max(1, Math.round(caps.maxChunks * 0.8))
  );

  const secondaryLimit = Math.max(1, caps.maxChunks - primaryLimit);

  const addChunks = (
    list: ScoredChunk[],
    limit: number,
    docId: number
  ) => {
    if (!limit) return;
    const toAdd = list.slice(0, limit);
    toAdd.forEach((chunk) => {
      if (selected.length < caps.maxChunks) {
        selected.push(chunk);
        if (!selectedPerDoc.has(docId)) {
          selectedPerDoc.set(docId, []);
        }
        selectedPerDoc.get(docId)!.push(chunk);
      }
    });
  };

  addChunks(primaryDoc.list, primaryLimit, primaryDoc.documentId);

  // Stricter secondary gate for installation: only product-matching docs,
  // and only if scores are close to primary.
  const maxSecondaryDocs = options?.installation ? 1 : 3;
  let secondaryAdded = 0;
  for (let i = 1; i < docAverages.length; i += 1) {
    const doc = docAverages[i];
    if (selected.length >= caps.maxChunks) break;
    if (secondaryAdded >= maxSecondaryDocs) break;

    if (options?.installation && distinctive.length > 0 && !doc.hitsDistinctive) {
      continue;
    }

    const difference = Math.abs(primaryDoc.avg - doc.avg);
    const scoreGate = options?.installation ? 0.08 : 0.15;
    if (difference > scoreGate) continue;

    const limit = Math.min(caps.maxChunksPerDoc, secondaryLimit);
    addChunks(doc.list, limit, doc.documentId);
    secondaryAdded += 1;
  }

  return { limited: selected, selectedDocs: selectedPerDoc };
}
async function expandCatalogChunksWithNeighbors(
  chunks: ScoredChunk[],
  documentMeta: Map<number, DocumentMeta>
): Promise<ScoredChunk[]> {
  if (!chunks.length) return chunks;

  const augmented = [...chunks];
  const seen = new Set(chunks.map((chunk) => `${chunk.documentId}:${chunk.chunkIndex}`));

  for (const chunk of chunks) {
    const meta = documentMeta.get(chunk.documentId);
    if (!meta || meta.docType !== "catalog") {
      continue;
    }

    if (chunk.sectionPath) {
      const sectionChunks = await getSectionChunks(chunk.documentId, chunk.sectionPath);
      if (sectionChunks.length > 1) {
        const sorted = sectionChunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
        const basePos = sorted.findIndex((info) => info.chunkIndex === chunk.chunkIndex);
        const includeRange = 2;
        for (
          let i = Math.max(0, basePos - includeRange);
          i <= Math.min(sorted.length - 1, basePos + includeRange);
          i += 1
        ) {
          const info = sorted[i];
          if (info.chunkIndex === chunk.chunkIndex) continue;
          if (!shouldIncludeNeighbor(chunk, info)) continue;
          const cacheKey = `${chunk.documentId}:${info.chunkIndex}`;
          if (seen.has(cacheKey)) continue;
          seen.add(cacheKey);
          augmented.push(buildNeighborChunk(chunk, info, true));
        }
        continue;
      }
    }

    const prev = await fetchNeighborChunk(chunk, -1);
    if (prev?.info && prev.shouldInclude) {
      const prevKey = `${chunk.documentId}:${prev.info.chunkIndex}`;
      if (!seen.has(prevKey)) {
        seen.add(prevKey);
        augmented.push(buildNeighborChunk(chunk, prev.info));
      }
    }

    const next = await fetchNeighborChunk(chunk, 1);
    if (next?.info && next.shouldInclude) {
      const nextKey = `${chunk.documentId}:${next.info.chunkIndex}`;
      if (!seen.has(nextKey)) {
        seen.add(nextKey);
        augmented.push(buildNeighborChunk(chunk, next.info));
      }
    }
  }

  return augmented;
}

async function fetchNeighborChunk(
  source: ScoredChunk,
  offset: number
): Promise<{ info: documentDb.ChunkBaseInfo; shouldInclude: boolean } | null> {
  const neighborIndex = source.chunkIndex + offset;
  if (neighborIndex < 0) return null;
  try {
    const info = await documentDb.getChunkBaseInfo(
      source.documentId,
      neighborIndex
    );
    if (!info) return null;
    const shouldInclude = shouldIncludeNeighbor(source, info);
    return { info, shouldInclude };
  } catch (error) {
    console.warn(
      `[RAG] Failed to fetch neighbor chunk ${source.documentId}#${neighborIndex}:`,
      error
    );
    return null;
  }
}

function buildNeighborChunk(
  source: ScoredChunk,
  neighbor: documentDb.ChunkBaseInfo,
  bridge = false
): ScoredChunk {
  const multiplier = bridge ? 0.6 : 0.75;
  let mergedMetadata: Record<string, any> | null = null;
  if (source.metadata || neighbor.metadata || neighbor.tableJson) {
    mergedMetadata = {
      ...(source.metadata ?? {}),
      ...(neighbor.metadata ?? {}),
    };
    if (
      neighbor.tableJson &&
      (!mergedMetadata.tableJson || mergedMetadata.tableJson.length === 0)
    ) {
      mergedMetadata.tableJson = neighbor.tableJson;
    }
  }
  return {
    ...source,
    id: neighbor.id,
    chunkIndex: neighbor.chunkIndex,
    content: neighbor.content,
    pageNumber: neighbor.pageNumber,
    sectionPath: neighbor.sectionPath ?? source.sectionPath,
    metadata: mergedMetadata ?? source.metadata,
    boostsApplied: Array.from(
      new Set([...source.boostsApplied, bridge ? "neighbor_bridge" : "neighbor_chunk"])
    ),
    bm25Score: source.bm25Score * multiplier,
    embeddingScore: source.embeddingScore * multiplier,
    boostedScore: source.boostedScore * multiplier,
    hybridScore: source.hybridScore * multiplier,
    relevance: source.relevance * multiplier,
  };
}

function shouldIncludeNeighbor(
  source: ScoredChunk,
  neighbor: documentDb.ChunkBaseInfo
): boolean {
  const sourceVariant = getVariantKeyFromChunk(source);
  const neighborVariant = getVariantKey(neighbor.metadata, neighbor.sectionPath);

  if (
    sourceVariant &&
    neighborVariant &&
    sourceVariant.length > 0 &&
    neighborVariant.length > 0 &&
    sourceVariant !== neighborVariant
  ) {
    return false;
  }

  if (
    source.sectionPath &&
    neighbor.sectionPath &&
    source.sectionPath !== neighbor.sectionPath &&
    !(sourceVariant && neighborVariant && sourceVariant === neighborVariant)
  ) {
    return false;
  }

  return true;
}

async function getSectionChunks(documentId: number, sectionPath: string) {
  return getCachedSectionChunks(documentId, sectionPath, () => documentDb.getChunksInSection(documentId, sectionPath));
}

function getVariantKey(
  metadata: Record<string, any> | null | undefined,
  sectionPath?: string | null
): string | null {
  const candidates: Array<string | undefined | null> = [
    metadata?.productVariantNormalized,
    metadata?.variantNormalized,
    metadata?.productVariantName,
    metadata?.variantName,
    metadata?.section,
    sectionPath,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return normalizeVariant(candidate);
    }
  }

  return null;
}

function normalizeVariant(value: string): string {
  return value
    .toLowerCase()
    .replace(/[«»"'`]/g, " ")
    .replace(/[^a-z0-9а-яё\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getVariantKeyFromChunk(chunk: ScoredChunk): string | null {
  return getVariantKey(chunk.metadata, chunk.sectionPath);
}

interface TableRenderSection {
  label?: string;
  markdown: string;
  headerLine: string;
  introLine: string;
}

type RawAnswerOptions = {
  allowTables?: boolean;
};

interface RequestedCatalogAttribute {
  name: string;
  terms: string[];
}

type CatalogQuickResponseMode =
  | "description"
  | "technical_characteristics"
  | "product_only";
type CatalogBlockIntent =
  | "description"
  | "technical_characteristics"
  | "articles"
  | "coil_sizes";

const CATALOG_ATTRIBUTE_PATTERNS: Array<{
  name: string;
  terms: string[];
}> = [
  { name: "толщина стенки", terms: ["толщина стенки", "толщина", "стенка"] },
  { name: "диаметр", terms: ["диаметр", "наружный диаметр", "внутренний диаметр"] },
  { name: "рабочее давление", terms: ["рабочее давление", "давление"] },
  { name: "максимальное давление", terms: ["максимальное давление", "предельное давление"] },
  { name: "температура", terms: ["температура", "рабочая температура"] },
  { name: "материал", terms: ["материал"] },
  { name: "срок службы", terms: ["срок службы"] },
  { name: "длина бухты", terms: ["длина бухты", "длина бухт"] },
  { name: "длина", terms: ["длина"] },
  { name: "вес бухты", terms: ["вес бухты", "вес"] },
];

/** Артикул товара: 4–6 цифр, опционально дефис и цифра (напр. 1182, 1615-2). */
const ARTICLE_PATTERN = /\b\d{4,6}(-\d)?\b/;

function hasExplicitArticleInQuery(query: string): boolean {
  return ARTICLE_PATTERN.test(query || "");
}

function extractRequestedCatalogAttribute(
  query: string
): RequestedCatalogAttribute | null {
  const normalized = normalizeToken(query || "");
  if (!normalized) return null;
  for (const candidate of CATALOG_ATTRIBUTE_PATTERNS) {
    const hasMatch = candidate.terms.some((term) =>
      normalized.includes(normalizeToken(term))
    );
    if (hasMatch) {
      return {
        name: candidate.name,
        terms: candidate.terms.map((term) => normalizeToken(term)),
      };
    }
  }
  return null;
}

function sanitizeTableLabel(label?: string | null): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim().replace(/[:.：]+$/, "");
  if (!trimmed) return undefined;
  return trimmed;
}

function inferTableLabel(columns: string[]): string | undefined {
  const lowerColumns = columns.map((col) => col.toLowerCase());
  if (lowerColumns.some((col) => col.includes("артикул"))) {
    return "Номенклатура";
  }
  if (lowerColumns.some((col) => col.includes("характерист"))) {
    return "Технические характеристики";
  }
  if (lowerColumns.some((col) => col.includes("размер"))) {
    return "Размеры";
  }
  return undefined;
}

function normalizeTableColumnDisplay(raw: string): string {
  const normalized = raw
    .replace(/\s+/g, " ")
    .replace(/[«»]/g, "")
    .trim();
  if (!normalized) return normalized;

  // OCR/manual markup often merges caption + real column title in one key.
  // Keep the last segment, then map common catalog headers to canonical titles.
  const parts = normalized
    .split(/\s*\/\s*|(?<=\S)\s{2,}(?=\S)/)
    .map((part) => part.trim())
    .filter(Boolean);
  const tail = (parts[parts.length - 1] || normalized).toLowerCase();

  if (tail.includes("артикул")) return "Артикул";
  if (tail.includes("наименование")) return "Наименование";
  if (tail.includes("диаметр наруж")) return "Диаметр наружный, мм";
  if (tail.includes("внешний диаметр бухт")) return "Внешний диаметр бухты, мм";
  if (tail.includes("внутренний диаметр")) return "Внутренний диаметр бухты, мм";
  if (tail.includes("высота бухт")) return "Высота бухты, мм";
  if (tail.includes("толщина стен")) return "Толщина стенки, мм";
  if (tail.includes("длина бухт")) return "Длина бухты, м";
  if (tail.includes("диаметр") && tail.includes("мм")) return "Диаметр трубы, мм";
  if (tail.includes("характерист")) return "Характеристика";
  if (tail.includes("ед") && tail.includes("изм")) return "Единица измерения";
  if (tail.includes("значен")) return "Значение";

  return parts.length > 1 ? parts[parts.length - 1] : normalized;
}

function tableRowsToMarkdown(
  rows: Array<Record<string, any>>,
  preferredLabel?: string | null
): TableRenderSection | null {
  if (!rows.length) return null;
  const normalizeCell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/\r\n/g, "\n")
      .replace(/\n+/g, " / ")
      .replace(/[ \t]+/g, " ")
      .replace(/\|/g, "\\|")
      .trim();
  };

  const rawColumns: string[] = [];
  rows.forEach((row) => {
    Object.keys(row || {}).forEach((key) => {
      if (key && !rawColumns.includes(key)) {
        rawColumns.push(key);
      }
    });
  });
  const skipColumn = (k: string) => {
    const t = k.trim();
    if (!t) return true;
    if (/^\d+$/.test(t)) return true;
    if (t.length <= 2 && /^[\d\-]+$/.test(t)) return true;
    return false;
  };
  const columns = rawColumns
    .map((original) => ({
      original,
      display: normalizeTableColumnDisplay(normalizeCell(original)),
    }))
    .filter((entry) => !skipColumn(entry.display));
  if (!columns.length) return null;
  const charCol = columns.find((c) => /характеристик/i.test(c.display))?.original;
  const valueCol = columns.find((c) => /значение/i.test(c.display))?.original;
  const unitCol = columns.find((c) => /ед\.?\s*изм|единиц/i.test(c.display))?.original;
  const preferredOrder = [charCol, unitCol, valueCol].filter((column): column is string => Boolean(column));
  const ordered =
    preferredOrder.length >= 2
      ? [
          ...preferredOrder,
          ...columns
            .map((c) => c.original)
            .filter((c) => !preferredOrder.includes(c)),
        ]
      : columns.map((c) => c.original);
  const displayByOriginal = new Map(columns.map((entry) => [entry.original, entry.display]));
  const header = `| ${ordered.map((col) => displayByOriginal.get(col) || normalizeCell(col)).join(" | ")} |`;
  const divider = `| ${ordered.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => {
    const cells = ordered.map((col) => {
      const value = row?.[col];
      return normalizeCell(value);
    });
    return `| ${cells.join(" | ")} |`;
  });

  const label =
    sanitizeTableLabel(preferredLabel) ??
    inferTableLabel(ordered.map((col) => displayByOriginal.get(col) || col)) ??
    undefined;
  const introLine = label
    ? `${label} (таблица)`
    : "[Таблица технических характеристик]";

  return {
    label,
    markdown: [header, divider, ...body].join("\n"),
    headerLine: header,
    introLine,
  };
}

function detectTableHeading(rawContent?: string | null): string | null {
  if (!rawContent) return null;
  const lines = rawContent.split("\n").map((line) => line.trim());
  let inspected = 0;
  for (let i = lines.length - 1; i >= 0 && inspected < 8; i -= 1) {
    const line = lines[i];
    if (!line) continue;
    inspected += 1;
    if (/таблиц|номенклатур|размер|характеристик/i.test(line)) {
      return line;
    }
    if (line.endsWith(":") && line.length <= 80) {
      return line;
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertTableIntoContent(
  content: string,
  tableSection: TableRenderSection
): string {
  if (!content) {
    return `${tableSection.introLine}\n${tableSection.markdown}`.trim();
  }
  const label = tableSection.label;
  if (label) {
    const pattern = new RegExp(`(${escapeRegExp(label)}\\s*:?)`, "i");
    const match = content.match(pattern);
    if (match) {
      const insertPosition = content.indexOf(match[0]) + match[0].length;
      const before = content.slice(0, insertPosition).replace(/\s+$/, "");
      const after = content.slice(insertPosition).replace(/^\s+/, "");
      return `${before}\n\n${tableSection.markdown}\n${after}`.trim();
    }
  }

  return `${content.trim()}\n\n${tableSection.introLine}\n${tableSection.markdown}`.trim();
}

function normalizeAnswerSpacing(text: string): string {
  if (!text) return text;
  return text
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripMarkdownTables(text: string): string {
  if (!text) return text;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const result: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // Remove common "table intro" lines for passports/certificates raw answers
    if (
      /^\[таблица/i.test(trimmed) ||
      /таблиц/i.test(trimmed) ||
      /техническ.*характерист.*\(таблица\)/i.test(trimmed)
    ) {
      // Keep the line only if it's not a standalone table marker
      // In our chunks it often precedes a markdown table and adds noise.
      i += 1;
      continue;
    }

    // Remove markdown tables (| header | ... then | --- | ...)
    const isPipeRow = trimmed.startsWith("|") && trimmed.includes("|");
    const next = (lines[i + 1] ?? "").trim();
    const nextLooksDivider =
      next.startsWith("|") && /\|\s*---/.test(next);
    if (isPipeRow && nextLooksDivider) {
      // Skip until table ends (non-pipe row)
      i += 2;
      while (i < lines.length) {
        const row = (lines[i] ?? "").trim();
        if (!row.startsWith("|")) break;
        i += 1;
      }
      continue;
    }

    result.push(line);
    i += 1;
  }

  return normalizeAnswerSpacing(result.join("\n"));
}

function formatRawChunkContent(
  source: ContextSourceEntry,
  options?: RawAnswerOptions
): string {
  const allowTables = options?.allowTables !== false;
  const manualContent = formatManualRegionAwareContent(source, { allowTables });
  if (manualContent) {
    return manualContent;
  }
  const hasStructuredTables = allowTables && (source.tables?.length ?? 0) > 0;
  let content = (source.chunkContent ?? "").replace(/\r\n/g, "\n").trim();
  if (!allowTables) {
    content = stripMarkdownTables(content);
  }

  // Keep prose even when structured tables exist (MD instructions often have both).
  if (hasStructuredTables && !content) {
    const title = source.sectionTitle || source.sectionPath || "";
    return title ? `**${title}**` : "";
  }

  if (!content) return "";

  const segments = splitIntoSegments(content);
  const formatted: string[] = [];

  const preferTable = allowTables ? inferTablePreference(source) : false;
  const preferList = inferListPreference(source);

  segments.forEach((segment) => {
    const trimmed = segment.trim();
    if (!trimmed) return;

    const table = allowTables
      ? (convertWhitespaceTableSegment(trimmed, preferTable) ||
        convertKeyValueSegment(trimmed, preferTable))
      : null;
    if (table) {
      formatted.push(table);
      return;
    }

    const list = convertBulletSegment(trimmed, preferList);
    if (list) {
      formatted.push(list);
      return;
    }

    formatted.push(formatParagraphSegment(trimmed));
  });

  return formatted.join("\n\n").trim();
}

function buildRawAnswerFromSources(
  sources: ContextSourceEntry[],
  options?: RawAnswerOptions
): string | null {
  const allowTables = options?.allowTables !== false;
  const formattedText = sources
    .map((source) => formatRawChunkContent(source, { allowTables }))
    .filter((text) => text.length > 0);

  if (!formattedText.length) {
    return null;
  }

  if (!allowTables) {
    return normalizeAnswerSpacing(formattedText.join("\n\n"));
  }

  const tableBlocks: string[] = [];
  const seenTables = new Set<string>();

  sources.forEach((source) => {
    source.tables?.forEach((table, idx) => {
      const key = `${table.headerLine}|${table.markdown}`;
      if (seenTables.has(key)) return;
      seenTables.add(key);

      const intro =
        table.introLine ??
        table.label ??
        `Таблица #${idx + 1}`;
      tableBlocks.push(
        `${intro ? `**${intro}**\n` : ""}${table.markdown}`.trim()
      );
    });
  });

  const combined = [
    ...formattedText,
    ...tableBlocks.filter((block) => block.length > 0),
  ].join("\n\n");

  return normalizeAnswerSpacing(combined);
}

function mapSourcesForResponse(
  entries: ContextSourceEntry[],
  limit?: number
) {
  const list =
    typeof limit === "number" ? entries.slice(0, limit) : entries;

  const mappedSources = list.map((source) => ({
    documentId: source.documentId,
    filename: source.filename,
    chunkIndex: source.chunkIndex,
    relevance: source.relevance,
    pageNumber: source.pageStart ?? undefined,
    sectionPath: source.sectionPath,
    chunkContent: source.chunkContent,
  }));

  const mappedChunks = list.map((source) => ({
    documentId: source.documentId,
    chunkIndex: source.chunkIndex,
    sectionPath: source.sectionPath ?? "не указан",
    pageNumber: source.pageStart ?? 0,
    elementType: source.elementType ?? "text",
    filename: source.filename,
    relevance: source.relevance,
    hasTable:
      source.chunkContent?.includes("[Таблица технических характеристик]") ??
      false,
    chunkContent: source.chunkContent,
  }));

  return { sources: mappedSources, chunks: mappedChunks };
}

async function buildAttachmentsForSources(
  entries: ContextSourceEntry[],
  documentMeta: Map<number, DocumentMeta>
): Promise<NonNullable<RAGResponse["attachments"]>> {
  // Rank docs by how many / how strong chunks they contributed; attach at most 2.
  const byDoc = new Map<
    number,
    { entry: ContextSourceEntry; score: number; count: number }
  >();
  for (const entry of entries) {
    const prev = byDoc.get(entry.documentId);
    const score = (entry.relevance ?? 0) + (prev?.score ?? 0);
    const count = (prev?.count ?? 0) + 1;
    byDoc.set(entry.documentId, {
      entry: prev?.entry ?? entry,
      score,
      count,
    });
  }

  const ranked = Array.from(byDoc.entries())
    .sort((a, b) => b[1].score - a[1].score || b[1].count - a[1].count)
    .slice(0, 2);

  const attachments: NonNullable<RAGResponse["attachments"]> = [];

  for (const [documentId, { entry }] of ranked) {
    let downloadFilename: string | null =
      ((documentMeta.get(documentId) as any)?.downloadFilename as
        | string
        | null
        | undefined) ?? null;
    let title = documentMeta.get(documentId)?.title ?? null;
    let fileType = "pdf";
    let docType = (entry.documentType ??
      documentMeta.get(documentId)?.docType ??
      "general") as DocumentType;
    let filename = entry.filename;

    try {
      const doc = await documentDb.getDocumentById(documentId);
      if (doc) {
        downloadFilename =
          (typeof (doc as any).downloadFilename === "string" &&
            (doc as any).downloadFilename) ||
          downloadFilename;
        title = doc.title ?? title;
        fileType = doc.fileType || fileType;
        docType = (doc.docType as DocumentType) || docType;
        filename = doc.filename || filename;
      }
    } catch {
      // keep meta fallbacks
    }

    // Prefer companion PDF for download when present (MD knowledge + PDF file).
    // Also attach instruction PDFs themselves for download.
    const shouldAttach =
      Boolean(downloadFilename) ||
      docType === "instruction" ||
      docType === "installation" ||
      docType === "certificate" ||
      docType === "passport";

    if (!shouldAttach) continue;

    attachments.push(
      toDocumentAttachment({
        id: documentId,
        filename,
        title,
        fileType,
        docType,
        chunksCount: 1,
        downloadFilename,
      })
    );
  }

  return attachments;
}

function splitIntoSegments(content: string): string[] {
  return content.split(/\n\s*\n/g);
}

function ensureUniqueHeaders(headers: string[]): string[] {
  const counts = new Map<string, number>();
  return headers.map((header) => {
    const key = header || "Колонка";
    const current = counts.get(key) ?? 0;
    counts.set(key, current + 1);
    if (current === 0) {
      return key;
    }
    return `${key} ${current + 1}`;
  });
}

function convertWhitespaceTableSegment(
  segment: string,
  force: boolean
): string | null {
  const lines = segment.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;

  const counts = lines.map((line) => countColumns(line));
  const maxColumns = Math.max(...counts);
  if (maxColumns < 2) return null;

  const linesWithColumns = counts.filter((count) => count >= 2).length;
  if (!force && linesWithColumns < Math.max(3, Math.floor(lines.length * 0.75))) {
    return null;
  }

  const isKeyValue =
    maxColumns === 2 &&
    lines.every((line) => !!line.match(/^([^:–—\-]+?)\s*[:–—-]\s*(.+)$/));

  const headerCells = isKeyValue
    ? ["Параметр", "Значение"]
    : splitLineIntoColumns(lines[0], maxColumns);
  if (!headerCells.length) return null;
  const uniqueHeader = ensureUniqueHeaders(headerCells.map((cell) => cell || "Колонка"));
  const header = `| ${uniqueHeader.join(" | ")} |`;
  const divider = `| ${uniqueHeader.map(() => "---").join(" | ")} |`;

  const body = lines.slice(isKeyValue ? 0 : 1).map((line) => {
    const cells = isKeyValue
      ? splitKeyValueLine(line)
      : splitLineIntoColumns(line, maxColumns);
    return `| ${cells.join(" | ")} |`;
  });

  return [header, divider, ...body].join("\n");
}

function countColumns(line: string): number {
  return line.split(/\s{2,}|\t+/).filter((cell) => cell.trim().length > 0).length;
}

function splitLineIntoColumns(line: string, expected: number): string[] {
  const parts = line.split(/\s{2,}|\t+/).map((cell) => cell.trim()).filter(Boolean);
  if (!parts.length) return [];
  const cells = parts.slice(0, expected);
  if (parts.length > expected) {
    const tail = parts.slice(expected - 1).join(" ").trim();
    cells[expected - 1] = cells[expected - 1]
      ? `${cells[expected - 1]} ${tail}`.trim()
      : tail;
  }
  while (cells.length < expected) {
    cells.push("");
  }
  return cells;
}

function splitKeyValueLine(line: string): string[] {
  const match = line.match(/^([^:–—\-]+?)\s*[:–—-]\s*(.+)$/);
  if (match) {
    return [match[1].trim(), match[2].trim()];
  }
  return [line.trim(), ""];
}

function convertKeyValueSegment(
  segment: string,
  force: boolean
): string | null {
  const lines = segment.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3) return null;

  const pairs = lines
    .map((line) => {
      const match = line.match(/^([^:–—\-]+?)\s*[:–—-]\s*(.+)$/);
      if (!match) return null;
      return { key: match[1].trim(), value: match[2].trim() };
    })
    .filter((pair): pair is { key: string; value: string } => Boolean(pair));

  if (pairs.length < 3) {
    return null;
  }

  if (!force) {
    const numericRatio =
      pairs.filter((pair) => /[\d%°]/.test(pair.value)).length / pairs.length;
    const avgKeyLength =
      pairs.reduce((sum, pair) => sum + pair.key.length, 0) / pairs.length;
    const avgValueLength =
      pairs.reduce((sum, pair) => sum + pair.value.length, 0) / pairs.length;
    if (numericRatio < 0.4) return null;
    if (avgKeyLength > 35) return null;
    if (avgValueLength > 90) return null;
  }

  const header = "| Параметр | Значение |";
  const divider = "| --- | --- |";
  const rows = pairs.map((pair) => `| ${pair.key} | ${pair.value} |`);
  return [header, divider, ...rows].join("\n");
}

function convertBulletSegment(
  segment: string,
  force: boolean
): string | null {
  const lines = segment.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;

  const bulletLines = lines.filter((line) => isBulletLine(line)).length;
  // Many PDF extracts wrap list items across multiple lines; accept looser ratios.
  const enoughBullets =
    bulletLines >= 2 &&
    (bulletLines >= Math.floor(lines.length * 0.3) || bulletLines >= 4);
  if (!force && !enoughBullets) {
    return null;
  }

  const items: Array<{ marker: string; text: string }> = [];
  let current: { marker: string; text: string } | null = null;

  for (const rawLine of lines) {
    if (isBulletLine(rawLine)) {
      if (current) {
        items.push({ marker: current.marker, text: current.text.trim() });
      }
      const match = rawLine.match(
        /^\s*(\d+[\.\)]|[\-\*\•●◦○■▪□◼◻◆♦◾]+)\s+(.*)$/
      );
      const marker = match?.[1] ?? "-";
      const text = (
        match?.[2] ??
        rawLine.replace(/^[\-\*\•●◦○■▪□◼◻◆♦◾\d\.\)\(]+/, "")
      ).trim();
      current = { marker, text };
      continue;
    }

    // Continuation line: attach to previous item if we are in a list.
    if (current) {
      current.text = `${current.text} ${rawLine}`.replace(/\s+/g, " ").trim();
    } else {
      // No current bullet yet; keep as-is (will be included as an item).
      current = { marker: "-", text: rawLine.trim() };
    }
  }

  if (current) {
    items.push({ marker: current.marker, text: current.text.trim() });
  }

  const normalized = items
    .map((item) => ({
      marker: item.marker,
      text: item.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((item) => item.text.length > 0)
    .map((item) => {
      const isNumbered = /^\d+[\.\)]$/.test(item.marker);
      if (isNumbered) {
        // Keep numbering, normalize to "N."
        const normalizedMarker = item.marker.endsWith(")") ? `${item.marker.slice(0, -1)}.` : item.marker;
        return `${normalizedMarker} ${item.text}`;
      }
      return `- ${item.text}`;
    });

  return normalized.join("\n");
}

function isBulletLine(line: string): boolean {
  // Include common PDF bullet glyphs (private use symbols like //)
  return /^[\s]*([\-\*\•●◦○■▪□◼◻◆♦◾]+|\d+\.|\d+\))\s+/.test(line);
}

function formatParagraphSegment(segment: string): string {
  let text = segment;
  text = text.replace(/([A-Za-zА-Яа-яЁё0-9])-\n([A-Za-zА-Яа-яЁё0-9])/g, "$1$2");

  // If it looks like a list/steps — keep it as list for readability.
  if (looksLikeList(text)) {
    const list = convertBulletSegment(text, true);
    if (list) {
      return list.trim();
    }
  }

  const lines = text
    .split(/\n+/)
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter(Boolean);

  if (!lines.length) return "";

  const avgLen =
    lines.reduce((sum, line) => sum + line.length, 0) / (lines.length || 1);

  // If text is already line-broken into reasonably short lines (common for PDF),
  // preserve line breaks instead of turning everything into one long paragraph.
  const preserveLineBreaks = lines.length >= 4 && avgLen <= 90;
  if (preserveLineBreaks) {
    return lines.join("\n").trim();
  }

  return lines.join(" ").trim();
}

function inferTablePreference(source: ContextSourceEntry): boolean {
  if ((source.tables?.length ?? 0) > 0) return true;
  const elementType = source.elementType?.toLowerCase();
  if (elementType === "table") return true;
  const title = `${source.sectionTitle ?? ""} ${source.sectionPath ?? ""}`.toLowerCase();
  if (/таблиц|номенклат|характерист|размер/.test(title)) return true;
  return false;
}

function inferListPreference(source: ContextSourceEntry): boolean {
  const elementType = source.elementType?.toLowerCase();
  if (elementType === "list") return true;
  const title = `${source.sectionTitle ?? ""} ${source.sectionPath ?? ""}`.toLowerCase();
  if (/преимуществ|особенност|услов|требован/.test(title)) return true;
  return false;
}

function formatManualRegionAwareContent(
  source: ContextSourceEntry,
  options?: RawAnswerOptions
): string | null {
  const allowTables = options?.allowTables !== false;
  const metadata = source.metadata as Record<string, any> | undefined;
  if (
    !metadata?.isManualRegion ||
    !Array.isArray(metadata.regions) ||
    metadata.regions.length === 0
  ) {
    return null;
  }

  const sorted = [...metadata.regions].sort((a, b) => {
    const pageDiff = (a.pageNumber ?? 0) - (b.pageNumber ?? 0);
    if (pageDiff !== 0) return pageDiff;
    return (a.regionId ?? 0) - (b.regionId ?? 0);
  });

  const blocks = sorted
    .map((region) =>
      formatManualRegionBlock(region, metadata, source, { allowTables })
    )
    .filter((block): block is string => Boolean(block));

  if (!blocks.length) {
    return null;
  }

  return blocks.join("\n\n").trim();
}

function formatManualRegionBlock(
  region: Record<string, any>,
  metadata: Record<string, any>,
  source: ContextSourceEntry,
  options?: RawAnswerOptions
): string | null {
  const allowTables = options?.allowTables !== false;
  const text =
    typeof region.text === "string" ? region.text.trim() : "";
  const type = String(region.type ?? "").toLowerCase();
  const label =
    region.notes ||
    metadata.subsection ||
    metadata.section ||
    metadata.title ||
    source.sectionTitle ||
    source.sectionPath ||
    source.filename;

  const tableData =
    Array.isArray(region.tableJson) && region.tableJson.length
      ? region.tableJson
      : undefined;
  const tableStructure =
    normalizeRegionTableStructure(
      region.tableStructure || region.table_structure
    ) || null;
  const tableTitle =
    region.tableTitle ||
    region.table_title ||
    region.notes ||
    metadata?.title ||
    label;

  const prefersTable =
    type.includes("table") ||
    region.isNomenclatureTable ||
    Boolean(tableData) ||
    Boolean(tableStructure);
  const prefersList = type.includes("list");

  if (prefersTable && allowTables) {
    if (tableStructure) {
      const heading = tableTitle ? `**${tableTitle}**\n` : "";
      return `${heading}${renderRegionTableStructure(tableStructure)}`.trim();
    }
    if (tableData) {
      const tableSection = tableRowsToMarkdown(tableData, label);
      if (tableSection) {
        const heading = tableSection.introLine
          ? `**${tableSection.introLine}**\n`
          : "";
        return `${heading}${tableSection.markdown}`.trim();
      }
    }
    const fromText =
      convertWhitespaceTableSegment(text, true) ||
      convertKeyValueSegment(text, true);
    if (fromText) {
      return fromText;
    }
  }

  if (prefersList || looksLikeList(text)) {
    const list = convertBulletSegment(text, true);
    if (list) {
      return list;
    }
  }

  if (!text) {
    return null;
  }

  return formatParagraphSegment(text);
}

function queryWantsTables(query: string): boolean {
  const q = query.toLowerCase();
  return /таблиц|таблица|размер|диаметр|толщин|характерист|давлен|температур|номенклатур/.test(
    q
  );
}

function hasProductSignalInQuery(query: string): boolean {
  const q = normalizeToken(query || "");
  if (!q) return false;
  if (/\b\d{3,}\b/.test(q)) return true;
  if (/\b\d{1,3}[xх*]\d{1,2}(?:[.,]\d)?\b/.test(q)) return true;
  return hasProductSubject(query) || /sanext|труб|фитинг|коллектор|радиатор|универсаль|stabil|серия|модель|артикул|sku/.test(
    q
  );
}

function detectCatalogQuickResponseMode(
  query: string,
  hasProductSignal: boolean
): CatalogQuickResponseMode | null {
  if (!hasProductSignal) return null;
  const q = normalizeToken(query || "");
  if (!q) return null;

  const asksDescription = /\bописан|что это|о товаре|для чего\b/.test(q);
  if (asksDescription) {
    return "description";
  }

  const asksTechChars =
    /техническ.*характерист|тех.*характерист|характеристик|параметр|таблиц/.test(
      q
    ) && !/толщин|диаметр|давлен|температур|материал|длин/.test(q);
  if (asksTechChars) {
    return "technical_characteristics";
  }

  const tokenCount = q.split(/\s+/).filter(Boolean).length;
  const hasQuestionIntent =
    /какой|какая|какие|сколько|как|почему|зачем|описан|характерист|таблиц|давлен|толщин|диаметр|температур|материал|длин/.test(
      q
    );
  if (!hasQuestionIntent && tokenCount <= 6) {
    return "product_only";
  }

  return null;
}

function detectCatalogBlockIntent(query: string): CatalogBlockIntent | null {
  const q = normalizeToken(query || "");
  if (!q) return null;
  if (/описан|о товаре|для чего|назначен/.test(q)) {
    return "description";
  }
  if (/техническ.*характерист|тех.*характерист/.test(q)) {
    return "technical_characteristics";
  }
  if (/артикул|номенклатур/.test(q)) {
    return "articles";
  }
  if (/размер.*бухт|вес.*бухт|высота.*бухт|внешн.*диаметр.*бухт/.test(q)) {
    return "coil_sizes";
  }
  return null;
}

function isLikelyProductOnlyQuery(query: string): boolean {
  const q = normalizeToken(query || "");
  if (!q) return false;
  const words = q.split(/\s+/).filter(Boolean);
  const hasQuestionWords =
    /какой|какая|какие|сколько|как|почему|зачем|описан|характерист|таблиц|толщин|диаметр|давлен|температур|материал|длин|вес/.test(
      q
    );
  return words.length <= 6 && !hasQuestionWords;
}

function hasConfidentProductMatch(
  query: string,
  source: ContextSourceEntry
): boolean {
  const queryNorm = normalizeToken(query || "");
  if (!queryNorm) return false;
  const titleNorm = normalizeToken(
    `${source.sectionTitle ?? ""} ${source.sectionPath ?? ""}`
  );
  if (!titleNorm) return false;

  // Strong signal: article/SKU id must match in title/section.
  const skuMatches = queryNorm.match(/\b\d{3,}\b/g) ?? [];
  if (skuMatches.length > 0) {
    return skuMatches.some((sku) => titleNorm.includes(sku));
  }

  const drop = new Set([
    "описание",
    "технические",
    "характеристики",
    "характеристика",
    "артикул",
    "артикулы",
    "номенклатура",
    "размеры",
    "бухты",
    "таблица",
    "таблицы",
    "санекст",
    "какая",
    "какой",
    "какие",
    "сколько",
    "вес",
    "толщина",
    "диаметр",
    "давление",
    "температура",
  ]);
  const productTokens = queryNorm
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !drop.has(t));
  if (!productTokens.length) return false;

  const overlap = productTokens.filter((t) => titleNorm.includes(t));
  return overlap.length >= Math.max(1, Math.ceil(productTokens.length * 0.5));
}

function extractCatalogBlockByIntent(
  source: ContextSourceEntry,
  intent: CatalogBlockIntent
): string | null {
  if (intent === "description") {
    return extractDescriptionBlockFromSource(source);
  }

  if (intent === "technical_characteristics") {
    return extractTechnicalTableFromSource(source);
  }

  const tables = source.tables ?? [];
  const byTable = tables.find((entry) => {
    const label = `${entry.label ?? ""} ${entry.introLine ?? ""}`.toLowerCase();
    const header = (entry.headerLine ?? "").toLowerCase();
    if (intent === "articles") {
      return /артикул|номенклатур/.test(label) || /артикул|наименование/.test(header);
    }
    if (intent === "coil_sizes") {
      return /размер.*бухт|вес.*бухт/.test(label) || /внешний диаметр бухты|высота бухты|вес бухты/.test(header);
    }
    return false;
  });
  if (byTable) {
    const heading = byTable.introLine || byTable.label || "Таблица";
    return `${heading ? `**${heading}**\n` : ""}${byTable.markdown}`.trim();
  }

  const content = normalizeAnswerSpacing(source.chunkContent || "");
  if (!content) return null;
  const patterns =
    intent === "articles"
      ? [/(артикул[ы]?|номенклатур[аы])/i]
      : [/(размеры?\s+бухт|вес\s+бухт)/i];
  const startMatch = patterns
    .map((p) => content.match(p))
    .find((m): m is RegExpMatchArray => Boolean(m));
  if (!startMatch || startMatch.index === undefined) return null;
  const tail = content.slice(startMatch.index);
  const nextHeading = tail.match(
    /\n\s*(описани[ея]|техническ[ие]+\s+характеристик|артикул[ы]?|номенклатур[аы]|размеры?\s+бухт)\s*\n/i
  );
  const section =
    nextHeading && (nextHeading.index ?? 0) > 0
      ? tail.slice(0, nextHeading.index)
      : tail;
  return section.trim() || null;
}

function extractDescriptionBlockFromSource(source: ContextSourceEntry): string | null {
  const cleaned = stripMarkdownTables((source.chunkContent ?? "").trim());
  if (!cleaned) return null;
  const normalized = normalizeAnswerSpacing(cleaned);
  const descMatch = normalized.match(/описани[ея][\s\S]*$/i);
  const base = descMatch ? descMatch[0].trim() : normalized;
  const sectionBreak = base.search(
    /(техническ[ие]+\s+характеристик|артикул[ы]?\b|номенклатур[аы]\b|размеры?\s+бухт\b)/i
  );
  const block = (sectionBreak >= 0 ? base.slice(0, sectionBreak) : base).trim();
  if (block) return block;

  const firstParagraph = normalized
    .split(/\n\s*\n/)
    .find((part) => part.trim().length > 0)
    ?.trim();
  return firstParagraph ? firstParagraph : null;
}

function extractTechnicalTableFromSource(source: ContextSourceEntry): string | null {
  const table = (source.tables ?? []).find((entry) => {
    const label = `${entry.label ?? ""} ${entry.introLine ?? ""}`.toLowerCase();
    const header = (entry.headerLine ?? "").toLowerCase();
    return (
      /техническ|характерист/.test(label) ||
      /характерист|значение|ед\.\s*изм/.test(header)
    );
  });
  if (table) {
    const heading = table.introLine || table.label || "Технические характеристики";
    return `${heading ? `**${heading}**\n` : ""}${table.markdown}`.trim();
  }

  // Fallback for plain text chunks: cut section between
  // "Технические характеристики" and next catalog section.
  const content = normalizeAnswerSpacing(source.chunkContent || "");
  if (!content) return null;
  const lower = content.toLowerCase();
  const startIdx = lower.indexOf("технические характеристики");
  if (startIdx === -1) return null;
  const tail = content.slice(startIdx);
  const endMatch = tail.match(
    /\n\s*(артикул[ы]?\b|номенклатур[аы]\b|размеры?\s+бухт\b)\s*/i
  );
  const section = endMatch
    ? tail.slice(0, endMatch.index ?? tail.length)
    : tail;
  const trimmed = section.trim();
  if (!trimmed) return null;
  return trimmed;
}

function filterMarkdownTableByAttribute(
  markdown: string,
  attribute: RequestedCatalogAttribute
): string | null {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.includes("|"));
  if (lines.length < 3) return null;

  const header = lines[0];
  const divider = lines[1];
  const body = lines.slice(2);
  const matchedRows = body.filter((row) => {
    const normalizedRow = normalizeToken(row.replace(/\|/g, " "));
    return attribute.terms.some((term) => normalizedRow.includes(term));
  });

  if (!matchedRows.length) return null;
  return [header, divider, ...matchedRows].join("\n");
}

function buildAttributeOnlyRawAnswer(
  source: ContextSourceEntry,
  attribute: RequestedCatalogAttribute
): string | null {
  const tableMatches = (source.tables ?? [])
    .map((table) => {
      const filtered = filterMarkdownTableByAttribute(table.markdown, attribute);
      if (!filtered) return null;
      const heading = table.introLine || table.label || "Технические характеристики";
      return `${heading ? `**${heading}**\n` : ""}${filtered}`.trim();
    })
    .filter((part): part is string => Boolean(part));

  if (tableMatches.length > 0) {
    return normalizeAnswerSpacing(
      `Запрошенный параметр: ${attribute.name}\n\n${tableMatches.join("\n\n")}`
    );
  }

  const content = source.chunkContent || "";
  const contentLines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const matchingLine = contentLines.find((line) => {
    const normalized = normalizeToken(line);
    return attribute.terms.some((term) => normalized.includes(term));
  });
  if (!matchingLine) return null;
  return normalizeAnswerSpacing(
    `Запрошенный параметр: ${attribute.name}\n\n${matchingLine}`
  );
}

function isTooGenericCatalogQuery(query: string): boolean {
  const q = query.toLowerCase().trim();
  if (!q) return false;
  const words = q.split(/\s+/).filter(Boolean);
  const hasGenericIntent =
    /характерист|параметр|свойств|данн|описан|таблиц|размер|диаметр|толщин|давлен|температур|материал|длин/.test(
      q
    );
  const hasSpecificSignals =
    hasProductSubject(query) || /(?:^|\s)[А-ЯЁA-Z]{2,8}(?:\s|$)/.test(query) ||
    /артикул|sku|sanext|универсаль|stabil|hp|модель|серия|труба|фитинг|\b\d{3,}\b/.test(
      q
    );
  return hasGenericIntent && !hasSpecificSignals && words.length <= 4;
}

function isObviousSingleChunkAnswer(
  chunks: ScoredChunk[],
  config: RAGConfig
): boolean {
  if (!chunks.length) return false;
  const top = chunks[0];
  const second = chunks[1];
  if (top.relevance < config.retrieval.answerThreshold) return false;
  if (!second) return true;
  const gap = top.relevance - second.relevance;
  return gap >= 0.12;
}

function extractFaqAnswer(content: string): string | null {
  const idx = content.toLowerCase().indexOf("\n\nответ:");
  if (idx === -1) return null;
  const answer = content.slice(idx).replace(/^\s*\n*\s*ответ:\s*/i, "").trim();
  return answer.length > 0 ? answer : null;
}

function looksLikeList(text: string): boolean {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  const bulletLines = lines.filter((line) => isBulletLine(line)).length;
  return bulletLines >= Math.max(2, Math.floor(lines.length * 0.6));
}

function convertInlineWhitespaceTables(content: string): string {
  const lines = content.split("\n");
  const result: string[] = [];
  let block: string[] = [];

  const flushBlock = () => {
    if (block.length >= 2 && block.some(isTableLikeLine)) {
      const table = buildMarkdownTableFromBlock(block);
      if (table) {
        result.push(table);
        block = [];
        return;
      }
    }
    result.push(...block);
    block = [];
  };

  lines.forEach((rawLine) => {
    const line = rawLine.trimEnd();
    if (isTableLikeLine(line)) {
      block.push(line.trim());
    } else {
      if (block.length) {
        flushBlock();
      }
      result.push(line);
    }
  });

  if (block.length) {
    flushBlock();
  }

  return result.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function isTableLikeLine(line: string): boolean {
  if (!line || !/\S/.test(line)) return false;
  return /\s{2,}/.test(line.replace(/\t/g, "    "));
}

function buildMarkdownTableFromBlock(block: string[]): string | null {
  if (!block.length) return null;
  const headerCells = splitTableLine(block[0]);
  if (headerCells.length < 2) {
    return null;
  }

  const rows = block
    .slice(1)
    .map((line) => splitTableLine(line))
    .filter((row) => row.some((cell) => cell.length > 0));

  if (!rows.length) {
    return null;
  }

  const normalizedRows = rows.map((row) => {
    const cells = row.slice(0, headerCells.length);
    while (cells.length < headerCells.length) {
      cells.push("");
    }
    return cells;
  });

  const header = `| ${headerCells.join(" | ")} |`;
  const divider = `| ${headerCells.map(() => "---").join(" | ")} |`;
  const body = normalizedRows.map(
    (row) => `| ${row.join(" | ")} |`
  );

  return [header, divider, ...body].join("\n");
}

function splitTableLine(line: string): string[] {
  return line
    .trim()
    .split(/\s{2,}|\t+/)
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0);
}

interface RegionTableStructure {
  headers: string[];
  rows: string[][];
}

function normalizeRegionTableStructure(raw: any): RegionTableStructure | null {
  if (!raw || !Array.isArray(raw.headers) || !Array.isArray(raw.rows)) {
    return null;
  }

  const headers = raw.headers
    .map((header: unknown) =>
      typeof header === "string" ? header.trim() : ""
    )
    .filter((_: string, idx: number) => idx >= 0);

  const rows = raw.rows
    .filter((row: unknown) => Array.isArray(row))
    .map((row: string[]) => row.map((cell) => (cell ?? "").trim()));

  if (!headers.length || !rows.length) {
    return null;
  }

  return { headers, rows };
}

function renderRegionTableStructure(structure: RegionTableStructure): string {
  const headers =
    structure.headers.length > 0
      ? structure.headers
      : structure.rows[0]
      ? structure.rows[0].map((_, idx) => `Колонка ${idx + 1}`)
      : [];

  const width = headers.length;
  const normalizedRows = structure.rows.map((row) => {
    const arr = row.map((cell) => cell?.trim() ?? "");
    while (arr.length < width) {
      arr.push("");
    }
    return arr;
  });

  const headerLine = `| ${headers.map((h) => h || " ").join(" | ")} |`;
  const divider = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = normalizedRows.map(
    (row) => `| ${row.map((cell) => cell || " ").join(" | ")} |`
  );

  return [headerLine, divider, ...body].join("\n");
}

function shouldReturnRawAnswer(
  sources: ContextSourceEntry[],
  variantFilterKeys: Set<string>
): boolean {
  if (!sources.length) return false;
  const catalogOnly = sources.every(
    (source) => source.documentType === "catalog"
  );
  if (!catalogOnly) return false;
  if (sources.length > 2) return false;
  const singleSection =
    new Set(
      sources
        .map((source) => source.sectionPath ?? "")
        .filter((section) => section.length > 0)
    ).size <= 1;
  if (!singleSection) return false;
  if (!variantFilterKeys.size) return false;
  const hasContent = sources.every(
    (source) => source.chunkContent && source.chunkContent.trim().length > 0
  );
  return hasContent;
}

async function resolveTableData(
  chunk: ScoredChunk,
  sectionPath?: string | null
): Promise<Array<Record<string, any>> | null> {
  const metadata = chunk.metadata ?? {};
  const direct = metadata?.tableJson || (chunk as any)?.tableJson;
  if (direct && Array.isArray(direct) && direct.length > 0) {
    return direct;
  }

  const normalizedSection =
    sectionPath ||
    metadata.sectionPath ||
    chunk.sectionPath ||
    (metadata.section as string | undefined) ||
    null;

  if (normalizedSection) {
    try {
      const sectionChunks = await getSectionChunks(
        chunk.documentId,
        normalizedSection
      );
      const tableChunk = sectionChunks.find(
        (info) => info.tableJson && info.tableJson.length > 0
      );
      if (tableChunk?.tableJson?.length) {
        return tableChunk.tableJson;
      }
    } catch (error) {
      console.warn(
        `[RAG] Failed to fetch section tables for ${chunk.documentId}:${normalizedSection}`,
        error
      );
    }
  }

  const neighborOffsets = [1, -1, 2, -2];
  for (const offset of neighborOffsets) {
    const neighborIndex = chunk.chunkIndex + offset;
    if (neighborIndex < 0) continue;
    try {
      const neighbor = await documentDb.getChunkBaseInfo(
        chunk.documentId,
        neighborIndex
      );
      if (neighbor?.tableJson && neighbor.tableJson.length > 0) {
        return neighbor.tableJson;
      }
    } catch (error) {
      console.warn(
        `[RAG] Failed to fetch neighbor chunk for table ${chunk.documentId}#${neighborIndex}:`,
        error
      );
    }
  }

  return null;
}

function formatTableHeading(
  source: ContextSourceEntry,
  table: ContextTableEntry,
  index: number
): string {
  const parts: string[] = [];
  if (table.label) {
    parts.push(table.label);
  } else {
    parts.push(`Табличные данные #${index + 1}`);
  }
  parts.push(source.filename);
  if (source.sectionPath) {
    parts.push(`раздел ${source.sectionPath}`);
  }
  return parts.join(" — ");
}

function normalizeTableFingerprint(markdown: string): string {
  return markdown
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\|\s*-+\s*/g, "|")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function responseAlreadyHasTable(
  response: string,
  tableMarkdown: string
): boolean {
  const needle = normalizeTableFingerprint(tableMarkdown);
  if (!needle || needle.length < 24) {
    return response.includes(tableMarkdown.trim());
  }
  const hay = normalizeTableFingerprint(response);
  if (hay.includes(needle)) return true;

  // Header-row overlap: if most header cells already appear as a markdown table row
  const headerLine = tableMarkdown
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("|") && !/^\|\s*-+/.test(l));
  if (!headerLine) return false;
  const headerCells = headerLine
    .split("|")
    .map((c) => c.trim().toLowerCase().replace(/ё/g, "е"))
    .filter(Boolean);
  if (headerCells.length < 2) return false;
  const responseLower = response.toLowerCase().replace(/ё/g, "е");
  const headerHits = headerCells.filter((c) => c.length >= 3 && responseLower.includes(c)).length;
  if (headerHits < Math.ceil(headerCells.length * 0.75)) return false;

  // And at least two body cells from first data row
  const bodyLine = tableMarkdown
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && !/^\|\s*-+/.test(l))[1];
  if (!bodyLine) return true;
  const bodyCells = bodyLine
    .split("|")
    .map((c) => c.trim().toLowerCase().replace(/ё/g, "е"))
    .filter((c) => c.length >= 3);
  const bodyHits = bodyCells.filter((c) => responseLower.includes(c)).length;
  return bodyHits >= Math.min(2, bodyCells.length);
}

function ensureTablesInResponse(
  response: string,
  sources: ContextSourceEntry[],
  options?: { skipIfResponseHasTables?: boolean }
): string {
  if (!response) {
    response = "";
  }

  // Installation/LLM answers often already include the needed tables —
  // appending again causes near-duplicate blocks after «Источники».
  if (
    options?.skipIfResponseHasTables &&
    (response.match(/\|.+\|/g) ?? []).length >= 2
  ) {
    return response;
  }

  const additions: string[] = [];
  const seenFingerprints = new Set<string>();

  sources.forEach((source) => {
    source.tables?.forEach((table, index) => {
      if (!table.markdown) {
        return;
      }
      const fp = normalizeTableFingerprint(table.markdown);
      if (seenFingerprints.has(fp)) {
        return;
      }
      if (responseAlreadyHasTable(response, table.markdown)) {
        seenFingerprints.add(fp);
        return;
      }
      seenFingerprints.add(fp);
      const heading = formatTableHeading(source, table, index);
      additions.push(
        `${heading ? `**${heading}**\n` : ""}${table.markdown}`.trim()
      );
    });
  });

  if (!additions.length) {
    return response;
  }

  return `${response.trim()}\n\n${additions.join("\n\n")}`.trim();
}

function applyVariantFilter(chunks: ScoredChunk[]): ScoredChunk[] {
  const variantKeys = new Set<string>();
  chunks.forEach((chunk) => {
    if (chunk.boostsApplied.includes("variant_match")) {
      const key = getVariantKeyFromChunk(chunk);
      if (key) {
        variantKeys.add(key);
      }
    }
  });

  if (!variantKeys.size) {
    return chunks;
  }

  const filtered = chunks.filter((chunk) => {
    const key = getVariantKeyFromChunk(chunk);
    return key && variantKeys.has(key);
  });

  return filtered.length > 0 ? filtered : chunks;
}


async function handleMetaQuery(query: string): Promise<string | null> {
  const lower = query.toLowerCase();
  const metaPatterns = [
    "какие документы",
    "список документов",
    "что есть в базе",
    "какие файлы",
    "покажи документы",
    "что загружено",
    "документы в базе",
  ];
  const countPatterns = [
    "сколько документов",
    "сколько файлов",
    "how many documents",
    "how many files",
  ];

  const isMeta = metaPatterns.some((pattern) =>
    lower.includes(pattern)
  );
  const isCount =
    countPatterns.some((pattern) => lower.includes(pattern)) ||
    /\b(сколько|how many)\b.*\b(документ|файл|materials?|items?)\b/.test(
      lower
    );

  if (!isMeta && !isCount) {
    return null;
  }

  const db = await getDb();
  if (!db) return null;

  const docs = await db
    .select({
      id: documents.id,
      filename: documents.filename,
      status: documents.status,
    })
    .from(documents)
    .where(eq(documents.status, "indexed"))
    .orderBy(desc(documents.uploadedAt));

  if (!docs.length) {
    return "В базе знаний пока нет документов. Загрузите материалы через раздел «Documents».";
  }

  if (isCount && !isMeta) {
    const plural =
      docs.length === 1
        ? "документ"
        : docs.length < 5
        ? "документа"
        : "документов";
    return `В базе знаний находится ${docs.length} ${plural}. Задайте вопрос по содержимому — приведу выдержки из соответствующих файлов.`;
  }

  const lines = docs.map(
    (doc, index) => `${index + 1}. ${doc.filename}`
  );
  return `В базе знаний проиндексировано ${docs.length} материалов:\n\n${lines.join(
    "\n"
  )}\n\nЗадайте вопрос по содержимому этих документов.`;
}

async function generateClarifyingResponse(query:string):Promise<string> {
  return clarifySearchFailure(query);
}

async function fetchActiveSystemPrompt(): Promise<string> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database not available");
  }

  const result = await db
    .select({
      prompt: systemPrompts.prompt,
    })
    .from(systemPrompts)
    .where(eq(systemPrompts.isActive, true))
    .orderBy(desc(systemPrompts.createdAt))
    .limit(1);

  if (!result.length) {
    return "You are a helpful AI assistant. Answer questions based on the provided context.";
  }

  return result[0].prompt;
}

function composeSystemPrompt(template: string, activePrompt: string): string {
  return composeAnswerSystemPrompt(template,activePrompt||"");
}

function buildUserMessage(
  context: string,
  query: string
): string {
  const explicitArticle = hasExplicitArticleInQuery(query);
  const requestedAttribute = hasCatalogIntent(query)
    ? extractRequestedCatalogAttribute(query)
    : null;

  let detailPolicy: string;
  if (requestedAttribute && explicitArticle) {
    // Точный параметр для конкретного артикула — один краткий ответ
    detailPolicy = `КРИТИЧЕСКИ ВАЖНО — РЕЖИМ ТОЧЕЧНОГО ОТВЕТА:
Пользователь спрашивает ОДИН параметр («${requestedAttribute.name}») для конкретного артикула.
1. Ответь ОДНИМ кратким предложением с числом и единицей (например: «Длина бухты для артикула 1182 составляет 200 м.»).
2. НЕ выводи таблицы — ни целиком, ни частично. НЕ перечисляй остальные характеристики.`;
  } else if (explicitArticle) {
    // Указан артикул (4–6 цифр) — ответ только по нему, не вся таблица
    detailPolicy = `КРИТИЧЕСКИ ВАЖНО — КОНКРЕТНЫЙ АРТИКУЛ:
В вопросе указан конкретный артикул товара (4–6 цифр).
1. Отвечай ТОЛЬКО по этому артикулу — данные только для него.
2. НЕ выводи таблицу со всеми артикулами. Покажи только строку/данные для указанного артикула.
3. Игнорируй инструкции ниже про «перечисляй все строки таблицы» и «выводи каждую таблицу» — они не применяются, когда спрошен один артикул.`;
  } else {
    detailPolicy = `КРИТИЧЕСКИ ВАЖНО — ПОЛНОТА БЕЗ ДУБЛЕЙ:
Для выбранных источников используй все шаги/требования по теме. Перечисляй характеристики, шаги монтажа и примечания.
Если одна и та же таблица/правило есть в нескольких источниках — выведи её ОДИН раз.
Второй документ используй только для дополнений, которых нет в первом.
НЕ дописывай после ответа повторные таблицы и чужую номенклатуру, если пользователь не просил полный каталог/таблицу моделей.
ЗАПРЕЩЕНО писать «в документах нет информации», если ниже есть релевантные источники по теме.
ЗАПРЕЩЕНО обрывать ответ на середине предложения или списка.`;
  }

  return `Задача: ответить на вопрос пользователя только на основе источников ниже.
Пиши «нет информации» ТОЛЬКО если источники ниже не содержат данных по теме. Если источники есть и относятся к вопросу — используй их полностью, отказ запрещён.

КРИТИЧЕСКИ ВАЖНО — ЯЗЫК ОТВЕТА:
ОБЯЗАТЕЛЬНО отвечай ТОЛЬКО на русском языке. Использование английского, немецкого или любого другого языка СТРОГО ЗАПРЕЩЕНО. Все ответы, характеристики, описания должны быть строго на русском языке.

КРИТИЧЕСКИ ВАЖНО — РАЗДЕЛЕНИЕ ТОВАРОВ:
1. Если в вопросе пользователя упомянут конкретный продукт (название, артикул, модель), отвечай ТОЛЬКО об этом конкретном продукте.
2. ВНИМАТЕЛЬНО проверяй поле "Товар:" в заголовке каждого источника — используй ТОЛЬКО те источники, где указан тот же товар, что и в вопросе пользователя.
3. НЕ смешивай характеристики разных товаров, даже если они упомянуты в одном разделе документа.
4. Если в источнике указано "Товар: X", а в вопросе спрашивают о товаре Y — НЕ используй этот источник для ответа.
5. Если не уверен, какой товар имеется в виду — уточни или скажи, что информации недостаточно для точного ответа.

КРИТИЧЕСКИ ВАЖНО — ВЫБОР ИСТОЧНИКОВ:
1. Для характеристик используй относящиеся к вопросу данные выбранных catalog и installation.
2. Для монтажа используй instruction и installation. Монтажные разделы технических паспортов с типом installation являются допустимыми источниками; отдельное «Пособие по монтажу» не требуется.
3. В каждом источнике указан его тип в поле "Тип:". Строго следуй правилу выбора источников по типу вопроса.

${detailPolicy}

КРИТИЧЕСКИ ВАЖНО — ИСПОЛЬЗОВАНИЕ ОРИГИНАЛЬНЫХ ФОРМУЛИРОВОК:
1. НЕ перефразируй и НЕ пересказывай информацию из каталога своими словами.
2. Используй ТОЧНО те формулировки, которые указаны в источниках из каталога.
3. Если в источнике написано "Труба SANEXT «Стабил»", используй именно эту формулировку, а не "труба Стабил" или "трубы Стабил".
4. Если в источнике указано "высокая прочность", используй именно "высокая прочность", а не "надежность" или "прочность".
5. Сохраняй оригинальную структуру и порядок информации из каталога.
6. НЕ компонуй информацию из разных источников в один абзац — сохраняй структуру оригинального документа.
7. Если в источнике информация представлена в виде списка — сохраняй формат списка.
8. Если в источнике информация представлена в виде таблицы — перечисляй все строки таблицы с точными значениями.

КРИТИЧЕСКИ ВАЖНО — ТОЧНОСТЬ ТАБЛИЧНЫХ ДАННЫХ:
1. Используй ТОЧНО те значения, которые указаны в таблицах из источников. НЕ изменяй, НЕ округляй, НЕ обобщай числовые значения.
2. Если в таблице указано "Толщина стенки: 2,6 - 4,7 мм", используй именно это значение, а не другие числа.
3. Если указан диапазон значений, указывай именно этот диапазон без изменений.
4. Обязательно включай единицы измерения (мм, бар, °C и т.д.), если они указаны в таблице.
5. НЕ придумывай значения, которых нет в источниках.
6. Если в таблице несколько строк, перечисляй ВСЕ строки точно, как они указаны.
7. НЕ обрезай таблицу: если в источнике есть строка в конце таблицы, она ДОЛЖНА быть в ответе.
8. Перед финализацией ответа выполни самопроверку: количество строк в каждой таблице ответа должно совпадать с количеством строк в соответствующей таблице источника.
9. Если таблица большая — все равно верни ее ПОЛНОСТЬЮ; запрещено выдавать частичную таблицу.

КРИТИЧЕСКИ ВАЖНО — ФОРМАТИРОВАНИЕ ТАБЛИЦ:
1. Если данные из источника представлены таблицей, ОБЯЗАТЕЛЬНО выводи их в ответе в виде Markdown-таблицы. Минимальная структура: «| Характеристика | Значение |» либо используй оригинальные заголовки колонок.
2. Не преобразовывай таблицы в обычный текст или списки — пользователь должен видеть явные границы таблицы и столбцы.
3. Если источник содержит несколько таблиц, выводи каждую отдельной Markdown-таблицей и подпиши, что это за таблица (например, «Технические характеристики», «Номенклатура»).

ОБЯЗАТЕЛЬНО указывай источники в конце ответа в формате: 
«Источник: <название документа>, раздел <номер раздела> (например, 1.3), страница <номер страницы>».

Если использовано несколько источников, перечисли все:
«Источники:
- <название документа>, раздел <номер>, страница <номер>
- <название документа>, раздел <номер>, страница <номер>»

ВАЖНО: В ответе обязательно указывай ссылки на документы с номерами страниц для каждой части информации. Если информация взята из разных страниц — укажи все страницы.

Стиль: структурированно, подробно, по пунктам. Ответ предоставь СТРОГО на русском языке, использование других языков ЗАПРЕЩЕНО.

Источники:
${context}

Вопрос пользователя: ${query}

Ответ (СТРОГО на русском языке):`;
}

function buildDiagnosticsPayload(
  diagnostics: RetrievalDiagnostics,
  selectedDocs: Map<number, ScoredChunk[]>,
  config: RAGConfig,
  rerankerApplied: boolean,
  rerankerModel?: string
) {
  return {
    relevanceThreshold: config.retrieval.relevanceThreshold,
    answerThreshold: config.retrieval.answerThreshold,
    originalTop: diagnostics.topOriginal,
    mmrTop: diagnostics.topAfterMmr,
    selectedDocuments: Array.from(selectedDocs.entries()).map(
      ([documentId, chunks]) => ({
        documentId,
        filename: chunks[0]?.filename ?? "",
        chunkCount: chunks.length,
      })
    ),
    rerankerApplied,
    rerankerModel,
    boostsByChunk: diagnostics.appliedBoosts,
  };
}

const COMPANY_NO_ANSWER_MARKER = "NO_COMPANY_INFO";

async function buildSuggestedTopics(): Promise<
  NonNullable<RAGResponse["suggestedTopics"]>
> {
  const availability = await documentDb.getDocTypeAvailability([
    "catalog",
    "instruction",
    "certificate",
    "passport",
    "warranty_faq",
    "installation",
  ]);
  const topics: NonNullable<RAGResponse["suggestedTopics"]> = [];
  if (availability.catalog) topics.push("products");
  if (availability.instruction) topics.push("instructions");
  if (availability.installation) topics.push("installation");
  if (availability.certificate) topics.push("certificates");
  if (availability.passport) topics.push("passports");
  if (availability.warranty_faq) topics.push("warranty");
  return topics;
}

function buildCompanyNoAnswerMessage(
  suggested: NonNullable<RAGResponse["suggestedTopics"]>
): string {
  const topicsHint = suggested.length
    ? "Уточните название изделия и что именно требуется узнать."
    : "Попробуйте переформулировать запрос.";
  return `В материалах о компании нет ответа на этот вопрос. ${topicsHint}`;
}

async function replyMaterialNotFound(
  response: string,
  start: number
): Promise<RAGResponse> {
  const suggestedTopics = await buildSuggestedTopics();
  const text = /уточнит|\?/i.test(response)
    ? response
    : `${response.trim()}\n\nУточните название изделия или артикул и нужную информацию.`;
  return {
    response: text,
    needsClarification: true,
    sources: [],
    suggestedTopics,
    responseTime: Date.now() - start,
    tokensUsed: Math.ceil(text.length / TOKEN_CHAR_RATIO),
  };
}

function looksLikeCompanyRefusal(text: string): boolean {
  if (!text.trim()) return true;
  if (text.includes(COMPANY_NO_ANSWER_MARKER)) return true;
  return /нет информации|не найден[аоы]?\s+информац|не располагаю|в (предоставленных )?материалах нет|в документах о компании нет/i.test(
    text
  );
}

async function processCompanyKnowledgeQuery(
  ragQuery: RAGQuery,
  config: RAGConfig,
  start: number
): Promise<RAGResponse> {
  const suggestedTopics = await buildSuggestedTopics();
  const assembled = await trackIntentStage("retrieval","Чтение базы о компании",async()=>companyKnowledge.readAssembledMarkdown().trim());
  const stats = companyKnowledge.getAssembledStats();

  if (!assembled || stats.sectionCount === 0) {
    const response = buildCompanyNoAnswerMessage(suggestedTopics);
    return {
      response,
      sources: [],
      responseTime: Date.now() - start,
      tokensUsed: Math.ceil(response.length / TOKEN_CHAR_RATIO),
      suggestedTopics,
      mode: "company",
    };
  }

  const maxTokens = companyKnowledge.getCompanyFullMdMaxTokens();
  const mdTokens = companyKnowledge.estimateTokens(assembled);
  const useFullMd = mdTokens <= maxTokens;

  let messageContent: string;

  if (useFullMd) {
    console.log(
      `[RAG] Company mode: full MD → LLM (${mdTokens} est. tokens, limit ${maxTokens})`
    );
    const systemPrompt = `Ты — AI-ассистент SANEXT. Отвечай ТОЛЬКО по материалам о компании ниже.
Язык ответа: строго русский.
Если в материалах нет данных по вопросу — ответь ровно одной строкой: ${COMPANY_NO_ANSWER_MARKER}
Не придумывай факты. Будь кратким и по делу.`;
    const userMessage = `Материалы о компании:

${assembled}

---
Вопрос пользователя: ${ragQuery.query}

Ответ:`;

    const llmResponse = await invokeLLM({
      model: config.llm.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      temperature: config.llm.temperature,
      top_p: config.llm.topP,
      repeat_penalty: config.llm.repeatPenalty,
      maxTokens: Math.min(config.llm.maxTokens ?? 2048, 2048),
    });
    messageContent =
      llmResponse.choices[0]?.message?.content?.toString() ??
      COMPANY_NO_ANSWER_MARKER;
  } else {
    console.log(
      `[RAG] Company mode: RAG fallback (${mdTokens} est. tokens > ${maxTokens})`
    );
    const retrieval = await retrieveAndScoreChunks(ragQuery.query, config, {
      forceDocumentType: "company",
      topK: 12,
    });
    const companyChunks = retrieval.chunks.filter(
      (c) => c.docType === "company"
    );
    if (!companyChunks.length) {
      const response = buildCompanyNoAnswerMessage(suggestedTopics);
      return {
        response,
        sources: [],
        responseTime: Date.now() - start,
        tokensUsed: Math.ceil(response.length / TOKEN_CHAR_RATIO),
        suggestedTopics,
        mode: "company",
      };
    }

    const context = buildContext(
      companyChunks.slice(0, 12).map((chunk) => ({
        documentId: chunk.documentId,
        filename: chunk.filename,
        documentType: chunk.docType,
        chunkIndex: chunk.chunkIndex,
        relevance: chunk.relevance,
        chunkContent: chunk.content,
        sectionPath: chunk.sectionPath ?? undefined,
        pageStart: chunk.pageNumber ?? undefined,
        boostsApplied: chunk.boostsApplied ?? [],
      })),
      {
        maxChunks: 12,
        maxChunksPerDoc: 8,
        maxTokens: Math.min(config.retrieval.contextCaps.maxTokens, 6000),
        chunkTokenLimit: config.retrieval.contextCaps.chunkTokenLimit,
      }
    );

    const systemPrompt = `Ты — AI-ассистент SANEXT. Отвечай ТОЛЬКО по источникам о компании.
Если сведений нет — ответь ровно: ${COMPANY_NO_ANSWER_MARKER}`;
    const userMessage = `Источники:
${context.context}

Вопрос: ${ragQuery.query}

Ответ:`;

    const llmResponse = await invokeLLM({
      model: config.llm.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      temperature: config.llm.temperature,
      top_p: config.llm.topP,
      repeat_penalty: config.llm.repeatPenalty,
      maxTokens: Math.min(config.llm.maxTokens ?? 2048, 2048),
    });
    messageContent =
      llmResponse.choices[0]?.message?.content?.toString() ??
      COMPANY_NO_ANSWER_MARKER;

    if (looksLikeCompanyRefusal(messageContent)) {
      const response = buildCompanyNoAnswerMessage(suggestedTopics);
      return {
        response,
        sources: mapSourcesForResponse(context.usedSources).sources,
        responseTime: Date.now() - start,
        tokensUsed: Math.ceil(response.length / TOKEN_CHAR_RATIO),
        suggestedTopics,
        mode: "company",
      };
    }

    return {
      response: messageContent.trim(),
      sources: mapSourcesForResponse(context.usedSources).sources,
      responseTime: Date.now() - start,
      tokensUsed:
        Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
        Math.ceil(messageContent.length / TOKEN_CHAR_RATIO),
      mode: "company",
    };
  }

  if (looksLikeCompanyRefusal(messageContent)) {
    const response = buildCompanyNoAnswerMessage(suggestedTopics);
    return {
      response,
      sources: [],
      responseTime: Date.now() - start,
      tokensUsed: Math.ceil(response.length / TOKEN_CHAR_RATIO),
      suggestedTopics,
      mode: "company",
    };
  }

  return {
    response: messageContent.replace(COMPANY_NO_ANSWER_MARKER, "").trim(),
    sources: [],
    responseTime: Date.now() - start,
    tokensUsed:
      Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
      Math.ceil(messageContent.length / TOKEN_CHAR_RATIO),
    mode: "company",
  };
}

export async function processRAGQuery(ragQuery:RAGQuery,options?:RAGOptions):Promise<RAGResponse> {
  const pending: { record?: InsertChatHistoryRecord } = {};
  return runIntentPipeline(ragQuery, options,
    (query, scope) => executeRAGQuery(query, scope, record => { pending.record = record; }),
    async raw => {
      const safe = await moderateAssistantResponse(raw, ragQuery.source);
      const history = pending.record;
      if (history) {
        const db = await getDb();
        if (db) await db.insert(chatHistory).values({ ...history, response: safe.response,
          documentsUsed: safe.sources.length, diagnostics: safe.moderated ? null : history.diagnostics });
      }
      return safe;
    });
}
async function executeRAGQuery(
  ragQuery: RAGQuery,
  options?: RAGOptions,
  queueHistory?: (record: InsertChatHistoryRecord) => void
): Promise<RAGResponse> {
  const start = Date.now();
  const config = getRagConfig();
  const llmSettings = await getLlmSettingsForInvoke();
  const quickResponsesEnabled = llmSettings.useQuickResponses && !options?.requireSynthesis;
  const topK = options?.topK ?? config.retrieval.mmr.resultCount;
  const forcedDocType = options?.forceDocumentType;
  const docTypeLabel = (docType: string) => {
    switch (docType) {
      case "catalog":
        return "Товары (каталог)";
      case "instruction":
        return "Инструкции";
      case "certificate":
        return "Сертификаты";
      case "passport":
        return "Паспорта";
      case "warranty_faq":
        return "Гарантия (FAQ)";
      case "installation":
        return "Монтаж и совместимость оборудования";
      case "company":
        return "О компании";
      default:
        return "Общие документы";
    }
  };

  // Document-list meta questions work regardless of category
  const metaResponse = options?.allowedDocumentTypes ? null : await handleMetaQuery(ragQuery.query);
  if (metaResponse) {
    return {
      response: metaResponse,
      sources: [],
      responseTime: Date.now() - start,
      tokensUsed: Math.ceil(metaResponse.length / TOKEN_CHAR_RATIO),
    };
  }

  // Default / explicit company mode — do not mix with catalog/instruction corpus
  if (!forcedDocType || forcedDocType === "company") {
    return processCompanyKnowledgeQuery(ragQuery, config, start);
  }

  const fileSearch = !options?.searchDocumentText && !options?.productDocumentType;
  if (fileSearch && forcedDocType === "passport") {
    const stopwords = createStopwordSet(config.retrieval.stopwords.extra ?? []);
    const selection = await trackIntentStage("retrieval", "Поиск PDF паспорта изделия", () =>
      resolveProductDocument(ragQuery.query, "passport", stopwords));
    if (!selection.document) return replyMaterialNotFound(selection.message, start);
    const doc = selection.document;
    const response = `Паспорт изделия «${doc.title?.trim() || doc.filename}» доступен для скачивания.`;
    return {
      response, sources: [],
      attachments: [toDocumentAttachment({...doc, downloadFilename:null})],
      responseTime: Date.now()-start, tokensUsed: Math.ceil(response.length/TOKEN_CHAR_RATIO),
    };
  }
  if (fileSearch && forcedDocType === "certificate") {
    const stopwords = createStopwordSet(config.retrieval.stopwords.extra ?? []);
    const skus = extractDocumentSkus(ragQuery.query);
    let resolutionPrefix = "";
    let hits;
    const lookupReply = (response:string):RAGResponse => ({response,sources:[],
      responseTime:Date.now()-start,tokensUsed:Math.ceil(response.length/TOKEN_CHAR_RATIO)});
    if(skus.length>1) {
      return lookupReply(`В запросе несколько артикулов: ${skus.join(", ")}. Укажите один артикул для поиска документа.`);
    }
    if(skus.length===1) {
      const result=await trackIntentStage("sku","Поиск товарной группы по точному артикулу",()=>lookupDocumentsForSku(skus[0],forcedDocType,stopwords));
      if(result.status==="unknown") {
        return lookupReply(`Не удалось определить товарную группу артикула **${result.sku}** в проиндексированных товарах. Уточните артикул или название товарной группы.`);
      }
      if(result.status==="ambiguous") {
        return lookupReply(`Артикул **${result.sku}** найден у нескольких товарных групп. Уточните нужную:\n\n${result.groups.map(group=>`- ${group}`).join("\n")}`);
      }
      resolutionPrefix=result.group
        ? `Артикул **${result.sku}** → ${result.groupKind==="group"?"товарная группа":"товар (группа не назначена)"}: **${result.group}**.\n\n`
        : `Артикул **${result.sku}**.\n\n`;
      if(result.matchKind==="sku")resolutionPrefix+="Точный артикул указан в названии документа.\n\n";
      if(result.matchKind==="binding")resolutionPrefix+="Документ связан с этим товаром или категорией в админке.\n\n";
      if(result.matchKind==="hierarchy")resolutionPrefix+=`Общий документ подобран по категории/линейке **${result.matchedCategory}**. Совпадение по названию, без подтверждённой связи применимости.\n\n`;
      hits=result.documents;
      console.log(`[RAG] Document SKU lookup: sku=${result.sku}, group=${result.group}, type=${forcedDocType}, hits=${hits.length}`);
      if(!hits.length) {
        return lookupReply(`${resolutionPrefix}В разделе «${docTypeLabel(forcedDocType)}» не найден документ с подходящим названием для этой группы. Поиск выполнен по названию; применимость документа к артикулу не подтверждена.`);
      }
    } else {
      hits = await trackIntentStage("retrieval","Поиск PDF по названию",()=>findBestDocumentsByTitle(ragQuery.query,forcedDocType,stopwords,3));
    }

    if (hits.length > 0) {
      const kind = forcedDocType === "certificate" ? "сертификат" : "паспорт";
      const kindGenitive =
        forcedDocType === "certificate" ? "сертификатов" : "паспортов";
      const top = hits[0];
      const title = top.title?.trim() || top.filename;
      const response =
        hits.length === 1
          ? `Нашёл ${kind}: **${title}**.\n\nНиже — файл для просмотра/скачивания.`
          : `Нашёл несколько подходящих ${kindGenitive}. Уточните, пожалуйста, какой нужен:\n\n${hits
              .map((d, idx) => `- ${idx + 1}) ${d.title?.trim() || d.filename}`)
              .join("\n")}\n\nНиже приложил самые близкие варианты.`;

      return {
        response: resolutionPrefix + response,
        sources: [],
        attachments: hits.map(toDocumentAttachment),
        responseTime: Date.now() - start,
        tokensUsed: Math.ceil((resolutionPrefix + response).length / TOKEN_CHAR_RATIO),
      };
    }

    const clarification = `В теме «${docTypeLabel(
      forcedDocType
    )}» ничего не нашлось по этому запросу. Уточните название изделия или артикул.`;
    return replyMaterialNotFound(clarification, start);
  }

  const productDocumentType = options?.productDocumentType;
  const boundTypes = productDocumentType ? [productDocumentType] : options?.bindProductDocuments
    ? (options.allowedDocumentTypes ?? []).filter((type): type is "passport" | "instruction" =>
        type !== "general" && canBindProductSource(type as DocumentSource))
    : [];
  if (boundTypes.length) {
    const stopwords = createStopwordSet(config.retrieval.stopwords.extra ?? []);
    const selections = await trackIntentStage("retrieval", "Выбор документов для изделия", () =>
      Promise.all(boundTypes.map(type => resolveProductDocument(ragQuery.query, type, stopwords))));
    const documentIds = selections.flatMap(selection => selection.document ? [selection.document.id] : []);
    if (!documentIds.length && options?.ruleMissing === "report") {
      return {response:"В выбранных источниках не удалось однозначно определить документ для этого товара.",
        sources:[], responseTime:Date.now()-start, tokensUsed:0};
    }
    if (!documentIds.length) {
      return replyMaterialNotFound(selections.flatMap(selection => "message" in selection ? [selection.message] : []).join("\n\n"), start);
    }
    options = {...options, documentIds};
  } else if (options?.searchDocumentText && options.allowedDocumentTypes?.includes("passport")) {
    const stopwords = createStopwordSet(config.retrieval.stopwords.extra ?? []);
    const selection = await trackIntentStage("retrieval", "Поиск подходящего паспорта", () =>
      resolveProductDocument(ragQuery.query, "passport", stopwords));
    if (selection.document) {
      options = {...options, supplementalPdfIds: [selection.document.id]};
    }
  }

  const retrieval = await trackIntentStage("retrieval","Поиск и ранжирование фрагментов",()=>retrieveAndScoreChunks(
    ragQuery.query,
    config,
    options
  ));

  const fallbackThreshold =
    config.retrieval.fallbackThreshold ??
    config.retrieval.relevanceThreshold * 0.7;

  let filtered = retrieval.chunks.filter(
    (chunk) =>
      chunk.relevance >= config.retrieval.relevanceThreshold
  );

  if (!filtered.length && retrieval.chunks.length > 0) {
    const fallbackCandidates = retrieval.chunks.filter(
      (chunk) => chunk.relevance >= fallbackThreshold
    );
    if (fallbackCandidates.length > 0) {
      console.warn(
        `[RAG] Relevance fallback triggered for query "${ragQuery.query}". Using ${fallbackCandidates.length} chunk(s) with threshold ${fallbackThreshold.toFixed(
          2
        )}.`
      );
      filtered = fallbackCandidates;
    }
  }

  if (!filtered.length) {
    if (productDocumentType || options?.searchDocumentText) {
      if (options?.ruleMissing === "clarify") {
        return replyMaterialNotFound("В выбранных источниках не найдено достаточно данных. Уточните модель, артикул, серию или вопрос.", start);
      }
      return {
        response: "В выбранном документе не удалось найти текст для ответа на этот вопрос.",
        sources: [], responseTime: Date.now() - start, tokensUsed: 0,
      };
    }
    const clarification = await generateClarifyingResponse(ragQuery.query);
    return replyMaterialNotFound(clarification, start);
  }

  // Filter by document type based on query intent
  // For catalog questions (characteristics, description) - use only catalog documents
  // For installation questions - use only instruction documents
  const intents = {
    installation:
      hasInstallationIntent(ragQuery.query) ||
      forcedDocType === "instruction" ||
      forcedDocType === "installation",
    catalog:
      hasCatalogIntent(ragQuery.query) || forcedDocType === "catalog",
  };
  const requestedCatalogAttribute = intents.catalog
    ? extractRequestedCatalogAttribute(ragQuery.query)
    : null;

  // For very generic catalog queries without product context, ask a clarification
  // before taking fast/raw single-chunk paths.
  if (
    (!forcedDocType || forcedDocType === "catalog") &&
    intents.catalog &&
    !options?.productScope &&
    isTooGenericCatalogQuery(ragQuery.query)
  ) {
    const clarification =
      "Уточните, пожалуйста, о каком товаре идет речь (название или артикул). " +
      "Например: «характеристики универсальной трубы SANEXT» или «характеристики артикула 1181».";
    return {
      response: clarification,
      sources: [],
      responseTime: Date.now() - start,
      tokensUsed: Math.ceil(clarification.length / TOKEN_CHAR_RATIO),
    };
  }

  let typeFiltered = filtered;
  if (forcedDocType) {
    typeFiltered = filtered.filter((chunk) => options?.allowedDocumentTypes
      ? options.allowedDocumentTypes.includes(chunk.docType)
      : chunk.docType === forcedDocType);
    if (!typeFiltered.length) {
      const clarification = `В теме «${docTypeLabel(
        forcedDocType
      )}» нет материала по этому вопросу.`;
      return replyMaterialNotFound(clarification, start);
    }
  } else if (intents.installation) {
    // For installation questions, use only instruction documents
    typeFiltered = filtered.filter(
      (chunk) => chunk.docType === "instruction"
    );
  } else if (intents.catalog) {
    // For catalog questions (characteristics, description), use only catalog documents
    typeFiltered = filtered.filter(
      (chunk) => chunk.docType === "catalog"
    );
  }
  // If no clear intent, use all documents (fallback)

  if (!typeFiltered.length && (intents.installation || intents.catalog)) {
    // If we filtered by type but got no results, provide helpful message
    const docTypeName = intents.installation ? "Инструкции" : "Товары";
    const clarification = `В теме «${docTypeName}» нет материала для ответа на ваш вопрос.`;
    return replyMaterialNotFound(clarification, start);
  }

  const variantFilterKeys = new Set<string>();
  filtered.forEach((chunk) => {
    if (chunk.boostsApplied.includes("variant_match")) {
      const variantKey = getVariantKeyFromChunk(chunk);
      if (variantKey) {
        variantFilterKeys.add(variantKey);
      }
    }
  });

  // Soft variant: prefer via boosts/sort in retrieveRelevantChunks; do not hard-filter
  let baseChunks = typeFiltered.length > 0 ? typeFiltered : filtered;
  const expandedChunks = options?.productScope?baseChunks:await expandCatalogChunksWithNeighbors(
    baseChunks,
    retrieval.documentMeta
  );
  const augmentedChunks=options?.productScope?expandedChunks.filter(chunk=>chunkInProductScope(chunk,options.productScope!)):expandedChunks;

  const { limited, selectedDocs } = enforceContextCaps(
    augmentedChunks,
    retrieval.documentMeta,
    config,
    {
      preserveOrder:Boolean(options?.productScope),
      queryTokens: tokenize(
        ragQuery.query,
        createStopwordSet(config.retrieval.stopwords.extra)
      ),
      installation:
        intents.installation ||
        forcedDocType === "instruction" ||
        forcedDocType === "installation",
    }
  );

  const topRelevance = limited[0]?.relevance ?? 0;
  const meetsAnswerThreshold =
    topRelevance >= config.retrieval.answerThreshold;
  const meetsFallbackThreshold = topRelevance >= fallbackThreshold;

  if (!limited.length || (!meetsAnswerThreshold && !meetsFallbackThreshold)) {
    const clarification = await generateClarifyingResponse(ragQuery.query);
    return replyMaterialNotFound(clarification, start);
  }

  if (!meetsAnswerThreshold && meetsFallbackThreshold) {
    console.warn(
      `[RAG] Answer threshold fallback used for query "${ragQuery.query}". Top relevance ${topRelevance.toFixed(
        2
      )} below answer threshold ${config.retrieval.answerThreshold.toFixed(
        2
      )}.`
    );
  }

  const rerankConfig = options?.disableReranker||options?.productScope
    ? {
        ...config.retrieval,
        reranker: {
          ...config.retrieval.reranker,
          enabled: false,
        },
      }
    : config.retrieval;

  const rerankResult = await rerankChunks(
    ragQuery.query,
    limited.slice(0, topK),
    rerankConfig
  );

  retrieval.diagnostics.rerankerApplied = rerankResult.applied;

  const finalChunks = rerankResult.chunks;

  // Debug logging: log retrieved chunks
  if (config.logging?.enabled) {
    console.log(`[RAG] Retrieved ${finalChunks.length} chunks after reranking`);
    finalChunks.slice(0, 5).forEach((chunk, idx) => {
      console.log(`[RAG] Chunk ${idx + 1}: ${chunk.filename}, chunkIndex: ${chunk.chunkIndex}, relevance: ${(chunk.relevance * 100).toFixed(1)}%`);
      const metadata = chunk.metadata ?? {};
      if (metadata.tableJson || (chunk as any)?.tableJson) {
        const tableData = metadata.tableJson || (chunk as any)?.tableJson;
        console.log(`[RAG]   Has table data: ${Array.isArray(tableData) ? tableData.length : 0} rows`);
      }
    });
  }

  const contextSources: ContextSourceEntry[] = await Promise.all(
    finalChunks.map(async (chunk) => {
      const docMeta =
        retrieval.documentMeta.get(chunk.documentId) ??
        ({
          id: chunk.documentId,
          filename: chunk.filename,
          docType: chunk.docType,
          processingType: chunk.processingType,
        } as DocumentMeta);

      const metadata = chunk.metadata ?? {};
      const sectionPath = metadata.sectionPath ?? chunk.sectionPath ?? "";
      const pageStart =
        metadata.pageNumber ??
        chunk.pageNumber ??
        metadata.pageStart ??
        null;
      const pageEnd = metadata.pageEnd ?? pageStart ?? null;

      // Build full content including tables if available
      const descriptorParts: string[] = [];
      const productGroupName =
        (metadata.productGroupName as string | undefined) ??
        (metadata.section as string | undefined);
      const variantName =
        (metadata.productVariantName as string | undefined) ??
        (metadata.subsection as string | undefined) ??
        (metadata.title as string | undefined);
      if (productGroupName) {
        descriptorParts.push(`Товар: ${productGroupName}`);
      }
      if (
        variantName &&
        (!productGroupName ||
          variantName.toLowerCase() !== productGroupName.toLowerCase())
      ) {
        descriptorParts.push(`Вариант: ${variantName}`);
      }

      const tables: ContextTableEntry[] = [];
      let fullContent = chunk.content.trim();
      if (descriptorParts.length) {
        fullContent = `${descriptorParts.join(" | ")}\n${fullContent}`;
      }

      const isManualRegionChunk =
        Boolean((metadata as any)?.isManualRegion) &&
        Array.isArray((metadata as any)?.regions) &&
        (metadata as any).regions.length > 0;

      if (isManualRegionChunk) {
        const manualSource: ContextSourceEntry = {
          documentId: chunk.documentId,
          filename: docMeta.filename,
          documentType: docMeta.docType,
          sectionPath: sectionPath || undefined,
          sectionTitle:
            (metadata.productVariantName as string | undefined) ??
            (metadata.section as string | undefined) ??
            metadata.heading,
          pageStart,
          pageEnd,
          chunkIndex: chunk.chunkIndex,
          chunkContent: fullContent,
          relevance: chunk.relevance,
          elementType: metadata.elementType ?? (chunk as any)?.elementType ?? "text",
          boostsApplied: chunk.boostsApplied,
          metadata,
        };
        const manualContent = formatManualRegionAwareContent(manualSource, {
          allowTables: true,
        });
        if (manualContent) {
          fullContent = manualContent;
        }
      } else {
        // Tables from neighbouring chunks can belong to a different topic.
        // Expand them only for an explicit catalog/table request; otherwise use
        // only the data actually attached to this retrieved chunk.
        const directTable = metadata.tableJson || (chunk as any)?.tableJson;
        const tableData = !options?.productScope && intents.catalog && !intents.installation && queryWantsTables(ragQuery.query)
          ? await resolveTableData(chunk, sectionPath)
          : Array.isArray(directTable) ? directTable : null;
        if (tableData && Array.isArray(tableData) && tableData.length > 0) {
        const tableLabel =
          detectTableHeading(fullContent) || detectTableHeading(chunk.content);
        const tableSection = tableRowsToMarkdown(tableData, tableLabel);
        if (tableSection) {
          tables.push({
            label: tableSection.label,
            markdown: tableSection.markdown,
            headerLine: tableSection.headerLine,
            introLine: tableSection.introLine,
          });
          const tableLikeElement =
            (metadata.elementType ?? (chunk as any)?.elementType ?? "text") ===
            "table";
          // For true table chunks, replace noisy OCR/text blob with clean markdown table.
          fullContent = tableLikeElement
            ? `${tableSection.introLine}\n${tableSection.markdown}`.trim()
            : insertTableIntoContent(fullContent, tableSection);
        }
      }
      }

      const isCatalog = docMeta.docType === "catalog";
      const snippet = isCatalog
        ? fullContent
        : truncateContent(
            fullContent,
            config.retrieval.contextCaps.chunkTokenLimit * TOKEN_CHAR_RATIO
          );

      const tags = chunk.tags ?? metadata.tags ?? [];
      const productTag = tags.find((tag: string) => tag.startsWith("product:"));
      const productId = productTag ? productTag.replace("product:", "") : null;

      const elementType =
        metadata.elementType ?? (chunk as any)?.elementType ?? "text";

      return {
        documentId: chunk.documentId,
        filename: docMeta.filename,
        documentType: docMeta.docType,
        sectionPath: sectionPath || undefined,
        sectionTitle:
          (metadata.productVariantName as string | undefined) ??
          (metadata.section as string | undefined) ??
          metadata.heading,
        pageStart,
        pageEnd,
        chunkIndex: chunk.chunkIndex,
        chunkContent: snippet,
        relevance: chunk.relevance,
        elementType,
        boostsApplied: productId
          ? [...chunk.boostsApplied, `product:${productId}`]
          : chunk.boostsApplied,
        tables: tables.length ? tables : undefined,
        metadata: metadata,
      };
    })
  );

  const context = buildContext(
    contextSources,
    config.retrieval.contextCaps
  );

  // Debug logging: check if tables are included in context
  if (config.logging?.enabled) {
    const hasTables = context.context.includes("[Таблица технических характеристик]");
    console.log(`[RAG] Context built: ${context.usedSources.length} sources, ${context.totalTokens} tokens, hasTables: ${hasTables}`);
    if (hasTables) {
      const tableMatches = context.context.match(/\[Таблица технических характеристик\][\s\S]*?(?=\n\n\[Источник|$)/g);
      console.log(`[RAG] Found ${tableMatches?.length || 0} tables in context`);
    }
    
    // Log query and selected sources
    console.log(`[RAG] Query: "${ragQuery.query}"`);
    console.log(`[RAG] Selected sources:`, context.usedSources.map(s => ({
      filename: s.filename,
      chunkIndex: s.chunkIndex,
      pageStart: s.pageStart,
      sectionPath: s.sectionPath,
      hasTable: s.chunkContent.includes("[Таблица технических характеристик]"),
      contentPreview: s.chunkContent.slice(0, 200) + "..."
    })));
    
    // Log context preview (first 1000 chars)
    console.log(`[RAG] Context preview (first 1000 chars):\n${context.context.slice(0, 1000)}...`);
  }

  const fullUsedSources = context.usedSources;
  const usedSources = fullUsedSources.slice(0, topK);
  const hasProductSignal =
    variantFilterKeys.size > 0 || hasProductSignalInQuery(ragQuery.query);
  const hasAttributeRequest = Boolean(requestedCatalogAttribute);
  const catalogBlockIntent = intents.catalog
    ? detectCatalogBlockIntent(ragQuery.query)
    : null;
  const confidentSource = intents.catalog
    ? fullUsedSources
        .slice(0, Math.min(4, fullUsedSources.length))
        .find((source) => hasConfidentProductMatch(ragQuery.query, source)) ?? null
    : null;
  const productOnlyQuick =
    intents.catalog &&
    !catalogBlockIntent &&
    !hasAttributeRequest &&
    hasProductSignal &&
    isLikelyProductOnlyQuery(ragQuery.query);

  const { sources, chunks } = mapSourcesForResponse(usedSources);
  const attachments = await buildAttachmentsForSources(usedSources, retrieval.documentMeta);

  if (quickResponsesEnabled && !intents.installation && catalogBlockIntent && confidentSource) {
    const block = extractCatalogBlockByIntent(confidentSource, catalogBlockIntent);
    if (block) {
      const mapped = mapSourcesForResponse([confidentSource]);
      return {
        response: block,
        sources: mapped.sources,
        chunks: mapped.chunks,
        attachments,
        responseTime: Date.now() - start,
        tokensUsed:
          Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
          Math.ceil(block.length / TOKEN_CHAR_RATIO),
      };
    }
  }

  if (quickResponsesEnabled && !intents.installation && productOnlyQuick && confidentSource) {
    const rawAnswer = buildRawAnswerFromSources([confidentSource], {
      allowTables: true,
    });
    if (rawAnswer) {
      const mapped = mapSourcesForResponse([confidentSource]);
      return {
        response: rawAnswer,
        sources: mapped.sources,
        chunks: mapped.chunks,
        attachments,
        responseTime: Date.now() - start,
        tokensUsed:
          Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
          Math.ceil(rawAnswer.length / TOKEN_CHAR_RATIO),
      };
    }
  }

  if (
    quickResponsesEnabled &&
    !intents.installation &&
    !intents.catalog &&
    !catalogBlockIntent &&
    !requestedCatalogAttribute &&
    shouldReturnRawAnswer(fullUsedSources, variantFilterKeys)
  ) {
    const rawAnswer = buildRawAnswerFromSources(fullUsedSources, {
      allowTables: true,
    });
    if (rawAnswer) {
      const rawMapped = mapSourcesForResponse(fullUsedSources);
      const ragResponse: RAGResponse = {
        response: rawAnswer,
        sources: rawMapped.sources,
        chunks: rawMapped.chunks,
        attachments,
        responseTime: Date.now() - start,
        tokensUsed:
          Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
          Math.ceil(rawAnswer.length / TOKEN_CHAR_RATIO),
      };

      return ragResponse;
    }
  }

  // Fast path for passports/certificates/FAQ/catalog: if answer is obvious, return chunk text without LLM.
  const primaryDocType: DocumentType | null =
    options?.forceDocumentType ??
    (finalChunks.length > 0 &&
    finalChunks.every((c) => c.docType === finalChunks[0].docType)
      ? finalChunks[0].docType
      : null);
  const specialDoc =
    primaryDocType === "passport" ||
    primaryDocType === "certificate" ||
    primaryDocType === "warranty_faq";
  const catalogFastPath = false;
  if (quickResponsesEnabled && !intents.installation && (specialDoc || catalogFastPath)) {
    const allowTables = queryWantsTables(ragQuery.query);
    const topSource = fullUsedSources[0];
    if (primaryDocType === "warranty_faq" && topSource?.chunkContent) {
      const extracted = extractFaqAnswer(topSource.chunkContent);
      if (extracted) {
        const mapped = mapSourcesForResponse([topSource]);
        return {
          response: normalizeAnswerSpacing(extracted),
          sources: mapped.sources,
          chunks: mapped.chunks,
          attachments,
          responseTime: Date.now() - start,
          tokensUsed:
            Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
            Math.ceil(extracted.length / TOKEN_CHAR_RATIO),
        };
      }
    }

    const rawAnswer = buildRawAnswerFromSources([topSource], { allowTables });
    if (rawAnswer) {
      const mapped = mapSourcesForResponse([topSource]);
      return {
        response: rawAnswer,
        sources: mapped.sources,
        chunks: mapped.chunks,
        attachments,
        responseTime: Date.now() - start,
        tokensUsed:
          Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
          Math.ceil(rawAnswer.length / TOKEN_CHAR_RATIO),
      };
    }
  }

  const systemPrompt = composeSystemPrompt(
    getSystemPromptTemplate(),
    await fetchActiveSystemPrompt()
  );

  // The default user message is heavily catalog/instruction-oriented.
  // For passports/certificates/FAQ we use a simpler instruction set.
  const wantsTables = queryWantsTables(ragQuery.query);
  const sourceMessage =
    specialDoc
      ? `Задача: ответить на вопрос пользователя строго на основе источников ниже.
Пиши «нет информации» ТОЛЬКО если источники ниже не содержат данных по теме.

ВАЖНО:
- Отвечай кратко и по делу.
- НЕ добавляй таблицы и большие блоки данных, если пользователь явно не просил таблицу.

ФОРМАТ ОТВЕТА (читабельность):
- Если в источнике есть нумерованный/маркированный список (шаги/условия) — сохрани формат списком (каждый пункт с новой строки).
- Если в тексте есть перечисления/условия — лучше оформляй как список, а не “простыню”.
- Делай короткие абзацы (1–3 предложения), добавляй пустую строку между блоками.

ТАБЛИЦЫ:
- Если пользователь просит таблицу/характеристики/размеры/параметры — выведи данные в Markdown-таблице.
- Если таблица в источнике “кривая/ломаная”, НЕ пытайся её выдумывать: лучше выведи ключевые строки/параметры списком и предложи запросить “покажи таблицу полностью”.
- Не дублируй одну и ту же таблицу несколько раз.

ИСТОЧНИКИ:
- В конце укажи источники: «Источник: <документ>, раздел <раздел>, страница <страница>».

Источники:
${context.context}

Вопрос пользователя: ${ragQuery.query}

Ответ (на русском языке):`
      : buildUserMessage(context.context, ragQuery.query);
  const documentInstruction = productDocumentType === "passport"
    ? "\nДля вопросов о гарантии используй положения о гарантии. Сохрани срок, момент его отсчёта и применимые условия. Срок службы и срок хранения указывай только по запросу."
    : productDocumentType === "instruction"
      ? "\nДля вопросов о температуре укладки ищи условия, относящиеся к укладке трубы. Укажи, к чему относится температура. Параметры эксплуатации, хранения и сварки указывай только по запросу."
      : "";
  const userMessage = sourceMessage + `

ОБЯЗАТЕЛЬНОЕ УТОЧНЕНИЕ ОБЛАСТИ ОТВЕТА:
Дай развёрнутый ответ строго по заданной теме. Полнота означает все относящиеся к вопросу условия, шаги, ограничения и числовые значения, а не все данные из найденного документа.
Не добавляй номенклатуру, гарантии, маркировку и таблицы характеристик, если они не нужны для ответа на заданный вопрос. Не копируй служебные метки «Товар:», номера чанков и заголовки страниц.
Для монтажа используй относящиеся к монтажу разделы инструкций и технических паспортов, включая продолжения списков на следующих страницах. Сохраняй последовательность, температуры, единицы измерения и предупреждения. Оформи ответ связным объяснением и списком требований.
Если данных по теме недостаточно, явно укажи, чего именно не хватает. Не заполняй ответ посторонними разделами. Это уточнение имеет приоритет над указаниями выше о выводе всех таблиц и всех строк.` + documentInstruction;

  // Debug logging: log user message preview
  if (config.logging?.enabled) {
    console.log(`[RAG] User message length: ${userMessage.length} chars`);
    console.log(`[RAG] User message preview (first 1500 chars):\n${userMessage.slice(0, 1500)}...`);
    
    // Check if tables are in user message
    if (userMessage.includes("[Таблица технических характеристик]")) {
      const tableStart = userMessage.indexOf("[Таблица технических характеристик]");
      const tableEnd = userMessage.indexOf("\n\n[Источник", tableStart);
      const tableSection = tableEnd > tableStart 
        ? userMessage.slice(tableStart, tableEnd)
        : userMessage.slice(tableStart, tableStart + 500);
      console.log(`[RAG] Table section in user message:\n${tableSection}`);
    } else {
      console.log(`[RAG] WARNING: No tables found in user message!`);
    }
  }

  const llmMaxTokens = Math.max(
    config.llm.maxTokens || 1024,
    intents.installation || intents.catalog || forcedDocType === "instruction"
      ? 4096
      : 2048,
    intents.catalog && queryWantsTables(ragQuery.query) ? 4096 : 0
  );

  console.log(`[RAG] Answer generation: LLM, installation=${intents.installation}, sources=${context.usedSources.length}`);
  const llmResponse = await invokeLLM({
    model: config.llm.model,
    messages: [
      {
        role: "system",
        content: systemPrompt,
      },
      {
        role: "user",
        content: userMessage,
      },
    ],
    temperature: config.llm.temperature,
    top_p: config.llm.topP,
    repeat_penalty: config.llm.repeatPenalty,
    maxTokens: llmMaxTokens,
  });

  const answerContent=llmResponse.choices[0]?.message?.content;
  let messageContent=typeof answerContent==="string"?answerContent:"В документах нет информации о вашем вопросе.";
  const expectedModel=options?.productScope?.model;
  if(expectedModel&&hasSiblingModel(String(messageContent),expectedModel)) {
    const retry=await invokeLLM({model:config.llm.model,messages:[
      {role:"system",content:systemPrompt+`\nОтвечай только про точную модель ${expectedModel}. Параметры других исполнений этой серии использовать запрещено.`},
      {role:"user",content:userMessage},
    ],temperature:0,maxTokens:llmMaxTokens});
    const corrected=retry.choices[0]?.message?.content;
    if(typeof corrected!=="string"||hasSiblingModel(corrected,expectedModel))
      return replyMaterialNotFound(`Не удалось сформировать ответ без смешения моделей. Выбран ${expectedModel}; уточните нужную характеристику. Данные других моделей и паспортов не использованы.`,start);
    messageContent=corrected;
  }

  const finishReason = String(
    (llmResponse.choices[0] as { finish_reason?: string } | undefined)
      ?.finish_reason ?? ""
  ).toLowerCase();
  const looksEmptyRefusal =
    /нет информации о\s*(вашем\s*)?вопрос|нет сведений|не найден[аоы]?\s+информац|информаци[яи]\s+отсутству|не удалось найти|в (предоставленных )?источниках нет|не располагаю (данными|информацией)/i.test(
      messageContent
    );
  const looksTruncated =
    finishReason === "length" ||
    /(?:\s|—|-|,|:|;|\()\s*$/.test(messageContent.trim()) ||
    /(?:при|для|и|или|в|на|по|с|со|к|от|до)\s*$/i.test(messageContent.trim());

  // Preserve the model answer. Dumping retrieved chunks here substitutes
  // unrelated source material for an answer to the user's actual question.
  if (
    usedSources.length > 0 &&
    (looksEmptyRefusal || looksTruncated) &&
    (!specialDoc || forcedDocType === "instruction" || intents.installation)
  ) {
    console.warn(`[RAG] LLM answer needs review: refusal=${looksEmptyRefusal}, truncated=${looksTruncated}, finish=${finishReason || "n/a"}; raw sources were not substituted.`);
    if (finishReason === "length") {
      messageContent += "\n\nОтвет достиг ограничения длины. Для полного продолжения уточните интересующий этап.";
    }
  }

  // Auto-appending tables is useful for catalog answers, but degrades passports/certificates/FAQ.
  // When user specifies an article (4–6 digits) or a single attribute, don't append full tables.
  const explicitArticle = hasExplicitArticleInQuery(ragQuery.query);
  const allowAutoTables =
    wantsTables && !requestedCatalogAttribute && !explicitArticle && !options?.requireSynthesis;
  if (allowAutoTables) {
    messageContent = ensureTablesInResponse(messageContent, usedSources, {
      // For mounting answers the model usually already rendered tables;
      // skip append to avoid duplicate sensor/nomenclature blocks.
      skipIfResponseHasTables:
        intents.installation || forcedDocType === "instruction",
    });
  }
  messageContent = normalizeAnswerSpacing(messageContent);

  const materialMissing =
    attachments.length === 0 &&
    /нет информации о\s*(вашем\s*)?вопрос|нет сведений|не найден[аоы]?\s+информац|информаци[яи]\s+отсутству|не удалось найти|в (предоставленных )?источниках нет|не располагаю (данными|информацией)/i.test(
      messageContent
    );
  const suggestedTopics = materialMissing ? await buildSuggestedTopics() : undefined;
  if (materialMissing && suggestedTopics?.length && !/другую тему/i.test(messageContent)) {
    messageContent = `${messageContent.trim()}\n\nУточните название изделия или артикул и нужную информацию.`;
  }

  // Debug logging: log LLM response
  if (config.logging?.enabled) {
    console.log(`[RAG] Response length: ${messageContent.length} chars`);
  }

  const diagnosticsPayload = buildDiagnosticsPayload(
    retrieval.diagnostics,
    selectedDocs,
    config,
    rerankResult.applied,
    rerankResult.model
  );

  const historyRecord: InsertChatHistoryRecord = {
      sessionId: ragQuery.sessionId,
      userId: ragQuery.userId,
      query: ragQuery.query,
      response: messageContent,
      source: ragQuery.source,
      responseTime: Date.now() - start,
      tokensUsed:
        Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
        Math.ceil(messageContent.length / TOKEN_CHAR_RATIO),
      documentsUsed: sources.length,
      diagnostics: diagnosticsPayload,
  };

  const ragResponse: RAGResponse = {
    response: messageContent,
    sources,
    chunks,
    attachments,
    ...(suggestedTopics?.length ? { suggestedTopics } : {}),
    responseTime: Date.now() - start,
    tokensUsed:
      Math.ceil(ragQuery.query.length / TOKEN_CHAR_RATIO) +
      Math.ceil(messageContent.length / TOKEN_CHAR_RATIO),
  };

  if (options?.includeDiagnostics) {
    ragResponse.diagnostics = {
      retrieval: retrieval.diagnostics,
      context: context.context,
      usedSources: context.usedSources,
    };
  }

  queueHistory?.(historyRecord);
  return ragResponse;
}

export async function getAssistantStats() {
  const db = await getDb();
  if (!db) {
    throw new Error("Database not available");
  }

  const totalQueries = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(chatHistory);

  const avgResponseTime = await db
    .select({ avg: sql<number>`AVG(responseTime)` })
    .from(chatHistory);

  const queriesBySource = await db
    .select({
      source: chatHistory.source,
      count: sql<number>`COUNT(*)`,
    })
    .from(chatHistory)
    .groupBy(chatHistory.source);

  return {
    totalQueries: totalQueries[0]?.count ?? 0,
    avgResponseTime: Math.round(avgResponseTime[0]?.avg ?? 0),
    queriesBySource: Object.fromEntries(
      queriesBySource.map((row) => [row.source, row.count])
    ),
  };
}

export const __testables = {
  isTooGenericCatalogQuery,
  computeBm25Score,
  applyMmr,
  computeBoosts,
  buildUserMessage,
};

