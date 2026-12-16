import { beforeEach, expect, it, vi } from "vitest";
import { resolveProductDocument } from "./productDocumentScope";
import { findBestDocumentsByTitle, type BasicDocumentHit } from "./documentDiscovery";
import { createStopwordSet } from "./textProcessing";

vi.mock("./documentDiscovery", async (importOriginal) => ({
  ...await importOriginal<typeof import("./documentDiscovery")>(),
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

it.each([
  ["гарантия на трубу для теплого пола", "Паспорт труба ТЕПЛЫЙ ПОЛ", "Паспорт коллектора для трубы теплого пола"],
  ["срок гарантии на клапан для горячей воды", "Паспорт клапана горячей воды", "Паспорт фильтра для клапана горячей воды"],
  ["гарантия на насос серии Альфа", "Паспорт насоса Альфа", "Паспорт контроллера для насоса Альфа"],
])("selects the product's passport for %s", async (query, title, otherTitle) => {
  const expected = {...passport, id:2, title};
  vi.mocked(findBestDocumentsByTitle).mockResolvedValueOnce([{...passport, title:otherTitle}, expected]);
  await expect(resolveProductDocument(query, "passport", stopwords)).resolves.toEqual({document:expected});
});

it("asks for clarification when two documents match the same product and qualifiers", async () => {
  const product = {...passport, title:"Паспорт насоса Альфа"};
  vi.mocked(findBestDocumentsByTitle).mockResolvedValueOnce([product, {...product, id:2}]);
  await expect(resolveProductDocument("Гарантия на насос Альфа", "passport", stopwords))
    .resolves.toHaveProperty("message", expect.stringContaining("несколько подходящих документов"));
});

it("selects only the original product PDF for a passport download", async () => {
  const pdf = {...passport, id:2, title:"Паспорт труба ТЕПЛЫЙ ПОЛ"};
  const markdown = {...pdf, id:3, fileType:"md", filename:"passport-2.md"};
  vi.mocked(findBestDocumentsByTitle).mockResolvedValueOnce([markdown, pdf]);
  await expect(resolveProductDocument("Пришлите, пожалуйста, PDF паспорта трубы для тёплого пола", "passport", stopwords))
    .resolves.toEqual({document:pdf});
});
