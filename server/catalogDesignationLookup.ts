import { and, eq, inArray, or, sql } from "drizzle-orm";
import { documents, documentChunks, sections } from "../drizzle/schema";
import { getDb } from "./db";
import { modelCodes, type ProductScope } from "../shared/productScope";
import { articleInQuestion, markdownRows, type ArticleChunk } from "./catalogArticleAnswer";
import { hasProductSubject } from "./productQuestion";
import type { RAGResponse } from "./ragModule";

type Heading={documentId:number;sectionPath:string;name:string;parentPath?:string|null};
export type DesignationResult={scope?:ProductScope;reply?:RAGResponse};
export function designationInQuestion(query:string):string|undefined {
  if(articleInQuestion(query))return undefined;
  const codes=modelCodes(query);
  return codes.length===1?codes[0]:undefined;
}
const normalized=(value:string)=>value.trim().toUpperCase().replace(/[‐‑–—]/g,"-");
const escaped=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");

export function matchCatalogDesignation(query:string,chunks:ArticleChunk[],headings:Heading[]):DesignationResult {
  const code=designationInQuestion(query);if(!code)return {};
  const pattern=new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${escaped(code)}(?:\\*\\*)?\\s*(?:означает\\s+|[—–:]\\s*|\\s-\\s)(.+)$`,"i");
  const hits=chunks.flatMap(chunk=>{
    const definitions:string[]=[];
    const rows=chunk.rows?.length?chunk.rows:markdownRows(chunk.content);
    for(const row of rows) {
      const entries=Object.entries(row);
      const identity=entries.some(([key,value])=>/^(?:обозначение|маркировка|модель|код|артикул|sku)(?:\s|$)/i.test(key.trim())&&normalized(String(value??""))===code);
      if(!identity)continue;
      const value=entries.find(([key])=>/^(?:значение|расшифровка|описание|наименование|название)(?:\s|$)/i.test(key.trim()))?.[1];
      if(value!==null&&value!==undefined&&String(value).trim())definitions.push(String(value).trim());
    }
    // A definition must explicitly bind the complete code to its meaning.
    for(const line of chunk.content.split(/\r?\n/)) {
      const found=pattern.exec(line.trim());if(found)definitions.push(found[1].trim());
    }
    return Array.from(new Set(definitions)).map(definition=>({chunk,definition}));
  });
  if(!hits.length)return {};
  const headingsByPath=new Map(headings.map(heading=>[`${heading.documentId}:${heading.sectionPath}`,heading]));
  const owned=hits.map(hit=>{
    let path=hit.chunk.sectionPath;
    const seen=new Set<string>();
    let owner:Heading|undefined;
    while(path&&!seen.has(path)) {
      seen.add(path);
      const heading=headingsByPath.get(`${hit.chunk.documentId}:${path}`);
      if(heading&&hasProductSubject(heading.name)&&!/характеристик|маркировк|расшифровк|номенклатур|комплектующ|монтаж/i.test(heading.name)) {owner=heading;break;}
      path=heading?.parentPath??(path.includes(".")?path.slice(0,path.lastIndexOf(".")):null);
    }
    return {...hit,owner};
  });
  const definitions=Array.from(new Set(hits.map(hit=>hit.definition)));
  const owners=Array.from(new Map(owned.filter(hit=>hit.owner).map(hit=>[`${hit.owner!.documentId}:${hit.owner!.sectionPath}`,hit.owner!])).values());
  const names=Array.from(new Set(owners.map(owner=>owner.name)));
  const ambiguous=definitions.length>1||names.length>1;
  const sources=Array.from(new Map(hits.map(({chunk})=>[`${chunk.documentId}:${chunk.chunkIndex}`,{
    documentId:chunk.documentId,filename:chunk.filename,chunkIndex:chunk.chunkIndex,relevance:1,
    sectionPath:chunk.sectionPath??undefined,pageNumber:chunk.pageNumber??undefined,chunkContent:chunk.content,
  }])).values());
  if(ambiguous)return {reply:{response:`Обозначение **${code}** найдено в нескольких вариантах. Уточните нужный товар:\n\n`+
    Array.from(new Set(owned.map(hit=>`- ${hit.owner?.name??hit.chunk.filename}: ${hit.definition}`))).join("\n"),
    clarificationOptions:Array.from(new Set(owned.map(hit=>hit.owner?.name??hit.chunk.filename))),
    needsClarification:true,sources,tokensUsed:0,responseTime:0}};
  const scope=owners.length?{name:owners[0].name,sections:owners.map(({documentId,sectionPath})=>({documentId,sectionPath}))}:undefined;
  const definitionQuestion=/означа|расшифр|что такое|что это/i.test(query)||normalized(query).replace(/[?!.,]+$/,"")===code;
  return {scope,reply:definitionQuestion?{response:`**${code}** — ${definitions[0]}`,sources,responseTime:0,tokensUsed:0,mode:"scoped"}:undefined};
}

export async function lookupCatalogDesignation(query:string,documentIds?:number[]):Promise<DesignationResult> {
  const code=designationInQuestion(query);if(!code||documentIds?.length===0)return {};
  const db=await getDb();if(!db)throw new Error("Database not available");
  const filter=and(eq(documents.status,"indexed"),eq(documents.docType,"catalog"),documentIds?inArray(documents.id,documentIds):undefined);
  const chunks=await db.select({documentId:documents.id,filename:documents.filename,chunkIndex:documentChunks.chunkIndex,
    sectionPath:documentChunks.sectionPath,pageNumber:documentChunks.pageNumber,content:documentChunks.content,rows:documentChunks.tableJson})
    .from(documentChunks).innerJoin(documents,eq(documentChunks.documentId,documents.id))
    .where(and(filter,or(sql`${documentChunks.content} LIKE ${"%"+code+"%"}`,sql`CAST(${documentChunks.tableJson} AS CHAR) LIKE ${"%"+code+"%"}`)));
  if(!chunks.length)return {};
  const matchedDocumentIds=Array.from(new Set(chunks.map(chunk=>chunk.documentId)));
  const headings=await db.select({documentId:sections.documentId,sectionPath:sections.sectionPath,name:sections.title,parentPath:sections.parentPath})
    .from(sections).innerJoin(documents,eq(sections.documentId,documents.id))
    .where(and(filter,inArray(sections.documentId,matchedDocumentIds)));
  return matchCatalogDesignation(query,chunks,headings);
}
