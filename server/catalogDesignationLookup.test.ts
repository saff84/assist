import { beforeEach, expect, it, vi } from "vitest";
vi.mock("./db",()=>({getDb:vi.fn()}));
import { getDb } from "./db";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { designationInQuestion, lookupCatalogDesignation, matchCatalogDesignation } from "./catalogDesignationLookup";
import type { ArticleChunk } from "./catalogArticleAnswer";
const meaning="Квартирный водомерный узел горячего или холодного водоснабжения";
const headings=[{documentId:13,sectionPath:"1",name:"Квартирный водомерный узел SANEXT"},
  {documentId:13,sectionPath:"1.4",name:"Расшифровка маркировки",parentPath:"1"}];
const chunk=(rows:ArticleChunk["rows"],content=""):ArticleChunk=>({documentId:13,filename:"13 Квартирный водомерный узел SANEXT.md",chunkIndex:4,sectionPath:"1.4",pageNumber:1,rows,content});
beforeEach(()=>vi.clearAllMocks());
it("answers a definition from an exact designation cell and preserves the source",()=>{
  const result=matchCatalogDesignation("Что означает SAWH?",[chunk([{Обозначение:"SAWH",Значение:meaning}])],headings);
  expect(result.reply?.response).toBe(`**SAWH** — ${meaning}`);
  expect(result.reply?.sources[0]).toMatchObject({documentId:13,chunkIndex:4,sectionPath:"1.4"});
});
it("resolves characteristics to the parent product instead of the marking subsection",()=>{
  const result=matchCatalogDesignation("характеристики sawh",[chunk([{Обозначение:"SAWH",Значение:meaning}])],headings);
  expect(result.reply).toBeUndefined();
  expect(result.scope).toEqual({name:headings[0].name,sections:[{documentId:13,sectionPath:"1"}]});
});
it("supports previously indexed markdown without tableJson",()=>{
  const content=`| Обозначение | Значение |\n| --- | --- |\n| SAWH | ${meaning} |`;
  expect(matchCatalogDesignation("SAWH",[chunk(null,content)],headings).reply?.response).toContain(meaning);
});
it("reads explicit text definitions but does not treat an incidental mention as a definition",()=>{
  expect(matchCatalogDesignation("расшифровка SAWH",[chunk(null,`SAWH — ${meaning}`)],headings).reply?.response).toContain(meaning);
  expect(matchCatalogDesignation("что означает SAWH",[chunk(null,"В комплекте SAWH используется редуктор.")],headings)).toEqual({});
});
it("does not substitute prefix matches, suffix models or a code in a value cell",()=>{
  const chunks=[chunk([{Обозначение:"SAWH-L",Значение:meaning},{Обозначение:"XSAWH",Значение:meaning},
    {Обозначение:"Другое",Значение:"SAWH"}])];
  expect(matchCatalogDesignation("Что означает SAWH?",chunks,headings)).toEqual({});
});
it("offers product buttons for an ambiguous designation",()=>{
  const other={documentId:14,sectionPath:"1",name:"Коллектор SANEXT"};
  const result=matchCatalogDesignation("Что означает SAWH?",[
    chunk([{Обозначение:"SAWH",Значение:meaning}]),
    {...chunk([{Обозначение:"SAWH",Значение:"Другая расшифровка"}]),documentId:14,sectionPath:"1"},
  ],[...headings,other]);
  expect(result.scope).toBeUndefined();expect(result.reply?.needsClarification).toBe(true);
  expect(result.reply?.clarificationOptions).toEqual([headings[0].name,other.name]);
});
it("never queries the designation database for numeric articles or mixed identifiers",async()=>{
  for(const query of ["5902","Какая длина у 5902?","Сколько выходов у 85210?","SAWH 5902","SAWH и DPV"]){
    expect(designationInQuestion(query)).toBeUndefined();
    expect(await lookupCatalogDesignation(query)).toEqual({});
  }
  expect(getDb).not.toHaveBeenCalled();
});
it("looks in all indexed catalog chunks and obtains the heading hierarchy",async()=>{
  const where=vi.fn().mockResolvedValueOnce([chunk([{Обозначение:"SAWH",Значение:meaning}])]).mockResolvedValueOnce(headings);
  const chain:any={from:()=>chain,innerJoin:()=>chain,where};
  vi.mocked(getDb).mockResolvedValue({select:()=>chain} as any);
  expect((await lookupCatalogDesignation("Что означает SAWH?")).reply?.response).toContain(meaning);
  expect(where).toHaveBeenCalledTimes(2);
  const query=new MySqlDialect().sqlToQuery(where.mock.calls[1][0]);
  expect(query.params).toContain(13);
  expect(query.sql).toContain(" in ");
});
it("does not search outside an empty document selection",async()=>{
  expect(await lookupCatalogDesignation("Что означает SAWH?",[])).toEqual({});
  expect(getDb).not.toHaveBeenCalled();
});
