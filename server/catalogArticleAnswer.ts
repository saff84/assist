import { and, eq, inArray, or, sql } from "drizzle-orm";
import { documentChunks, documents } from "../drizzle/schema";
import { getDb } from "./db";
import { exactSkuRow } from "./catalogSkuLookup";
import type { RAGResponse } from "./ragModule";

type Row = Record<string, string | number | null>;
export type ArticleChunk = {
  documentId:number; filename:string; chunkIndex:number; sectionPath:string|null;
  pageNumber:number|null; content:string; rows:Row[]|null|undefined;
};

// Match identifiers as complete tokens; dimensions and longer articles are not matches.
export function articleInQuestion(query:string):string|undefined {
  const numbers = Array.from(new Set(query.match(/(?<![\p{L}\p{N}.,])\d{4,8}(?![\p{L}\p{N}]|[.,]\d)/gu) ?? []));
  return numbers.length === 1 ? numbers[0] : undefined;
}

export function markdownRows(content:string):Row[] {
  const lines=content.split(/\r?\n/);
  const cells=(line:string)=>line.trim().replace(/^\|/,"").replace(/\|$/,"").split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,"|"));
  const result:Row[]=[];
  for(let i=0;i<lines.length-1;i++) {
    if(!lines[i].includes("|") || !/^\|?\s*:?-{3,}/.test(lines[i+1].trim()))continue;
    const headers=cells(lines[i]);
    i+=2;
    for(;i<lines.length&&lines[i].trim().startsWith("|");i++) {
      const values=cells(lines[i]);
      if(values.length===headers.length)result.push(Object.fromEntries(headers.map((key,index)=>[key,values[index]])));
    }
    i--;
  }
  return result;
}

function articleRequest(query:string) {
  const sku=articleInQuestion(query);if(!sku)return null;
  const bare=new RegExp(`^(?:артикул\\s*[:№]?\\s*)?${sku}[?!.,\\s]*$`,"i").test(query.trim());
  const length=/длин/i.test(query);
  const outlets=/выход|отвод|контур/i.test(query);
  const attributes:[RegExp,RegExp][]=[
    [/диаметр/i,/диаметр|^D[NуУ]?(?:\s*[,，(]|$)/i],
    [/толщин/i,/толщин/i], [/резьб/i,/резьб/i],
    [/вес|масс/i,/вес|масс/i], [/давлен/i,/давлен|^PN(?:\s*[,，(]|$)/i],
    [/температур/i,/температур/i], [/упаков/i,/упаков/i],
  ];
  const requested=attributes.filter(([question])=>question.test(query)).map(([,column])=>column);
  // Complex questions continue through the ordinary product retrieval pipeline.
  if(!bare&&!length&&!outlets&&!requested.length)return null;
  if(/сравн|совмест|подойд|подоб|монтаж|установ|подключ|паспорт|сертифик|гарант/i.test(query))return null;
  return {sku,bare,length,outlets,requested};
}

export function answerArticleRows(query:string,chunks:ArticleChunk[]):RAGResponse|null {
  const request=articleRequest(query);if(!request)return null;
  const {sku,bare,length,outlets,requested}=request;
  const hits=chunks.flatMap(chunk=>(chunk.rows?.length?chunk.rows:markdownRows(chunk.content))
    .filter(row=>exactSkuRow(row,sku)).map(row=>({row,chunk})));
  if(!hits.length)return null;
  const selected=hits.flatMap(({row,chunk})=>Object.entries(row)
    .filter(([key,value])=>value!==null&&String(value).trim() &&
      (bare || (length&&/^(?:L(?:\s*[,，(]|$)|длина)/i.test(key)) ||
        (outlets&&/контур|количество.*(?:выход|отвод)|число.*(?:выход|отвод)/i.test(key)) || requested.some(column=>column.test(key))))
    .map(([key,value])=>({key,value:String(value),chunk})));
  if(!selected.length)return null;
  const facts=Array.from(new Set(selected.map(({key,value})=>`${key}: ${value}`)));
  // Do not collapse conflicting values from different products or catalog versions.
  const byKey=new Map<string,Set<string>>();
  for(const {key,value} of selected) {
    let values=byKey.get(key);
    if(!values)byKey.set(key,values=new Set());
    values.add(value);
  }
  const conflict=Array.from(byKey.values()).some(values=>values.size>1);
  const sources=Array.from(new Map(selected.map(({chunk})=>[`${chunk.documentId}:${chunk.chunkIndex}`,{
    documentId:chunk.documentId,filename:chunk.filename,chunkIndex:chunk.chunkIndex,
    sectionPath:chunk.sectionPath??undefined,pageNumber:chunk.pageNumber??undefined,
    relevance:1,chunkContent:chunk.content,
  }])).values());
  return {response:`Артикул **${sku}**.${conflict?" В каталоге найдены разные значения; уточните исполнение или версию каталога.":""}\n\n${facts.map(fact=>`- ${fact}`).join("\n")}`,
    needsClarification:conflict||undefined,sources,responseTime:0,tokensUsed:0,mode:"scoped"};
}

export async function catalogArticleAnswer(query:string,documentIds?:number[]):Promise<RAGResponse|null> {
  const request=articleRequest(query);if(!request||documentIds?.length===0)return null;
  const {sku}=request;
  const db=await getDb();if(!db)throw new Error("Database not available");
  // Query the full indexed catalog, before the general retriever's corpus limit.
  const chunks=await db.select({documentId:documents.id,filename:documents.filename,
    chunkIndex:documentChunks.chunkIndex,sectionPath:documentChunks.sectionPath,
    pageNumber:documentChunks.pageNumber,content:documentChunks.content,rows:documentChunks.tableJson})
    .from(documentChunks).innerJoin(documents,eq(documentChunks.documentId,documents.id))
    .where(and(eq(documents.status,"indexed"),eq(documents.docType,"catalog"),
      documentIds?inArray(documents.id,documentIds):undefined,
      or(sql`${documentChunks.content} LIKE ${"%"+sku+"%"}`,
        sql`CAST(${documentChunks.tableJson} AS CHAR) LIKE ${"%"+sku+"%"}`)));
  return answerArticleRows(query,chunks);
}
