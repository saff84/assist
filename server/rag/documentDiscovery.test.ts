import { describe, expect, it, vi } from "vitest";
import { getDb } from "../db";
import { findBestDocumentsByTitle, type BasicDocumentHit } from "./documentDiscovery";
import { createStopwordSet } from "./textProcessing";

vi.mock("../db", () => ({ getDb: vi.fn() }));

function passport(id: number, title: string): BasicDocumentHit {
  return { id, title, filename: `${id}.pdf`, fileType: "pdf", docType: "passport", chunksCount: 0 };
}

function mockCandidates(candidates: BasicDocumentHit[]) {
  const query = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockResolvedValue(candidates),
  };
  vi.mocked(getDb).mockResolvedValue(query as unknown as Awaited<ReturnType<typeof getDb>>);
}

describe("passport discovery by product", () => {
  const pipe = passport(1, "Паспорт труба ТЕПЛЫЙ ПОЛ");
  const manifold = passport(2, "Паспорт коллектора для тёплого пола");
  const fitting = passport(3, "Паспорт фитинга для труб тёплого пола");
  const otherPipe = passport(4, "Паспорт трубы для водоснабжения");
  const stopwords = createStopwordSet();

  it.each([
    "Паспорт на трубу для теплого пола",
    "Нужен паспорт на трубы для тёплого пола",
    "Труба для тёплого пола",
  ])("returns the pipe passport for %s", async query => {
    mockCandidates([manifold, fitting, otherPipe, pipe]);
    expect(await findBestDocumentsByTitle(query, "passport", stopwords)).toEqual([pipe]);
  });

  it("does not substitute other products or applications for a missing passport", async () => {
    mockCandidates([manifold, fitting, otherPipe]);
    expect(await findBestDocumentsByTitle(
      "Паспорт на трубу для теплого пола", "passport", stopwords
    )).toEqual([]);
  });

  it.each([
    ["Паспорт на коллектор тёплого пола", manifold],
    ["Паспорт на фитинг для труб тёплого пола", fitting],
    ["Паспорт на балансировочный клапан", passport(5, "Паспорт балансировочного клапана")],
    ["Паспорт циркуляционного насоса", passport(6, "Паспорт насос циркуляционный")],
    ["Паспорт счётчика", passport(7, "Паспорт счетчик воды")],
  ] as const)("requires a matching product for %s", async (query, expected) => {
    mockCandidates([...new Set([pipe, manifold, fitting, otherPipe, expected])]);
    expect(await findBestDocumentsByTitle(query, "passport", stopwords)).toEqual([expected]);
  });
});
