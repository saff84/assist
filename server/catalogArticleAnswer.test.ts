import { expect, it, vi } from "vitest";
vi.mock("./db",()=>({getDb:vi.fn()}));
import { getDb } from "./db";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { answerArticleRows, articleInQuestion, catalogArticleAnswer, type ArticleChunk } from "./catalogArticleAnswer";
const chunk=(rows:ArticleChunk["rows"],content=""):ArticleChunk=>({documentId:2,filename:"Фитинги.md",chunkIndex:10,sectionPath:"3.1",pageNumber:1,rows,content});
it("skips database scans for questions delegated to normal retrieval and empty document selections",async()=>{
  vi.mocked(getDb).mockClear();
  for(const query of ["Как подключить 5902?","паспорт 5902","расскажи о 5902"])
    expect(await catalogArticleAnswer(query)).toBeNull();
  expect(await catalogArticleAnswer("длина 5902",[])).toBeNull();
  expect(getDb).not.toHaveBeenCalled();
});
it("restricts exact article lookup to selected document IDs",async()=>{
  const where=vi.fn().mockResolvedValue([]);
  const chain:any={from:()=>chain,innerJoin:()=>chain,where};
  vi.mocked(getDb).mockResolvedValue({select:()=>chain} as any);
  await catalogArticleAnswer("длина 5902",[42]);
  const query=new MySqlDialect().sqlToQuery(where.mock.calls[0][0]);
  expect(query.params).toContain(42);
  expect(query.sql).toContain(" in ");
});
it("answers length from the exact article cell with units, excluding longer SKUs and packaging",()=>{
  const result=answerArticleRows("Какая длина у 5902?",[chunk([
    {Артикул:59020,"L, мм":99},{Артикул:5902,Наименование:"Присоединитель SANEXT","L, мм":55,"Коробка, шт.":72},
    {Артикул:1234,"L, мм":5902},
  ])]);
  expect(result?.response).toContain("L, мм: 55");
  expect(result?.response).not.toContain("99");expect(result?.response).not.toContain("72");
  expect(result?.sources[0]).toMatchObject({documentId:2,chunkIndex:10,relevance:1});
});
it("maps a question about outputs to the catalog's contour column",()=>{
  expect(answerArticleRows("Сколько выходов у 85210?",[chunk([{Артикул:85210,Контуры:10,"L, мм":595}])])?.response).toContain("Контуры: 10");
});
it("returns a product card for a bare article without asking for the product group",()=>{
  expect(answerArticleRows("5902",[chunk([{Артикул:"5902",Наименование:"Присоединитель SANEXT","L, мм":55}])])?.response).toContain("Присоединитель SANEXT");
});
it("supports markdown tables already indexed without tableJson",()=>{
  const content="## Номенклатура\n\n| Артикул | L, мм |\n| --- | --- |\n| 5902 | 55 |\n| 59020 | 99 |";
  expect(answerArticleRows("Какая длина 5902?",[chunk(null,content)])?.response).toContain("L, мм: 55");
});
it("reports conflicting catalog values rather than choosing an arbitrary one",()=>{
  const result=answerArticleRows("длина 5902",[chunk([{Артикул:5902,"L, мм":55}]),{...chunk([{Артикул:5902,"L, мм":60}]),documentId:3}]);
  expect(result?.needsClarification).toBe(true);expect(result?.sources).toHaveLength(2);
});
it("continues normal retrieval for missing articles, missing attributes and installation questions",()=>{
  const chunks=[chunk([{Артикул:5902,Наименование:"Присоединитель"}])];
  expect(answerArticleRows("длина 5902",chunks)).toBeNull();
  expect(answerArticleRows("5903",chunks)).toBeNull();
  expect(answerArticleRows("Как подключить 5902?",chunks)).toBeNull();
});
it("does not treat a model suffix, decimal or multiple identifiers as a single article",()=>{
  for(const query of ["SA5902","5902.5","5902 и 85210"])expect(articleInQuestion(query)).toBeUndefined();
});
it("searches indexed catalog chunks directly without the general corpus limit",async()=>{
  const where=vi.fn().mockResolvedValue([chunk([{Артикул:5902,"L, мм":55}])]);
  const chain:any={from:vi.fn(()=>chain),innerJoin:vi.fn(()=>chain),where};
  vi.mocked(getDb).mockResolvedValue({select:vi.fn(()=>chain)} as any);
  expect((await catalogArticleAnswer("длина 5902"))?.response).toContain("55");
  expect(where).toHaveBeenCalledOnce();
});
