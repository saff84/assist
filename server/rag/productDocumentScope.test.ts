import { beforeEach, expect, it, vi } from "vitest";
import { resolveProductDocument } from "./productDocumentScope";
import { findBestDocumentsByTitle, type BasicDocumentHit } from "./documentDiscovery";
import { createStopwordSet } from "./textProcessing";

vi.mock("./documentDiscovery", () => ({
  findBestDocumentsByTitle: vi.fn(),
  findDocumentsByExactSku: vi.fn(),
}));
vi.mock("../skuDocumentLookup", () => ({
  extractDocumentSkus: vi.fn(() => []),
  lookupDocumentsForSku: vi.fn(),
}));

const stopwords = createStopwordSet([]);
const passport: BasicDocumentHit = {
  id: 1, title: "Паспорт клапана DPV-C", filename: "1.pdf", fileType: "pdf",
  docType: "passport", chunksCount: 0,
};

beforeEach(() => vi.resetAllMocks());

it("uses the exact model and accepts a passport saved as PDF only", async () => {
  const exact = {...passport, id: 2, title: "Паспорт клапана DPV"};
  vi.mocked(findBestDocumentsByTitle).mockResolvedValueOnce([passport, exact]);
  await expect(resolveProductDocument("Какая гарантия на DPV?", "passport", stopwords))
    .resolves.toEqual({document: exact});
});

it("asks for the series when the question specifies only a pipe", async () => {
  await expect(resolveProductDocument("При какой температуре укладывается труба?", "instruction", stopwords))
    .resolves.toHaveProperty("message", expect.stringContaining("Уточните модель"));
  expect(findBestDocumentsByTitle).not.toHaveBeenCalled();
});

it("selects the instruction by series", async () => {
  const instruction = {...passport, title: "Инструкция по монтажу труб Стабил", docType: "instruction" as const};
  vi.mocked(findBestDocumentsByTitle).mockResolvedValueOnce([instruction]);
  await expect(resolveProductDocument("При какой температуре укладывается труба Стабил?", "instruction", stopwords))
    .resolves.toEqual({document: instruction});
});
