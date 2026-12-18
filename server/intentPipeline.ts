import type { RAGQuery, RAGResponse } from "./ragModule";
import type { RAGOptions, DocumentType } from "./rag/types";
import { readQueryRouting } from "./queryRoutingStore";
import { formatRuleReply, isProductDocumentRoute, resolveQueryRoute, routeDocumentTypes, type RouteTarget } from "../shared/queryRouting";
import { classifyQueryIntent } from "./intentClassifier";
import { createIntentTrace, listIntentTraces, recordIntentStage, runWithIntentTrace, saveIntentTrace, saveIntentTraceAnswer, trackIntentStage } from "./intentTrace";
import { intentStageLabels } from "../shared/intentProcessing";
import { isProductOnlyQuery, productTaskQuestion, isTaskSelection, productTaskTargets } from "./productQuestion";
import { assortmentFamily, catalogAssortmentResponse } from "./catalogAssortment";
import { resolveCatalogSubject } from "./catalogSubject";
import { resolveCatalogProductScope } from "./catalogProductScope";
import { modelCodes } from "../shared/productScope";
import { productSourcePolicy, isSourceComparison } from "../shared/productSourcePolicy";
import { asksForCompetitorAlternative, competitorAlternativeReply } from "./competitorAlternatives";
import { resolveProductAlias, productTaskChoices } from "../shared/productAliases";
import { catalogArticleAnswer } from "./catalogArticleAnswer";
import { withClarificationChoices } from "./clarificationChoices";
import { lookupCatalogDesignation } from "./catalogDesignationLookup";
export async function runIntentPipeline(
  ragQuery:RAGQuery, options:RAGOptions|undefined, executeRAGQuery:(query:RAGQuery,options?:RAGOptions)=>Promise<RAGResponse>,
  finalizeResponse?: (response: RAGResponse) => Promise<RAGResponse>
):Promise<RAGResponse> {
  const trace=createIntentTrace(ragQuery.query,ragQuery.source,ragQuery.sessionId);
  const start=Date.now();
  return runWithIntentTrace(trace,async()=>{
    const route = async (): Promise<RAGResponse> => {
      const config=await readQueryRouting();
      if (asksForCompetitorAlternative(ragQuery.query, config.competitorBrands)) {
        trace.method="rule";
        recordIntentStage("rules","success","Запрошен подбор аналога у другого производителя");
        recordIntentStage("response","success","Выдан ответ о возможностях подбора SANEXT");
        return {response:competitorAlternativeReply,sources:[],responseTime:Date.now()-start,tokensUsed:0};
      }
      const history=trace.sessionHash?(await listIntentTraces()).filter(item=>item.sessionHash===trace.sessionHash).slice(0,3):[];
      const previous=history[0];
      // Bind a warranty button to the latest selected product before matching rules.
      // Clarification replies also carry product context, even before an answer exists.
      if(/^(?:какая\s+)?гарантия[?!.\s]*$/i.test(ragQuery.query.trim())&&previous) {
        const subject=previous.productAlias?.pending?.step==="task"
          ? previous.productAlias.pending.question
          : previous.product?.name ?? (isProductOnlyQuery(previous.query)?previous.query:undefined);
        if(subject)ragQuery={...ragQuery,query:`Гарантия на ${subject}`};
      }
      const aliasMatch = config.enabled && config.productAliases?.length
        ? resolveProductAlias(ragQuery.query, config.productAliases,
            previous?.outcome==="clarification" ? previous.productAlias?.pending : undefined)
        : undefined;
      const rule=await trackIntentStage("rules","Проверка правил администратора",async()=>resolveQueryRoute(aliasMatch?.question ?? ragQuery.query,config,aliasMatch));
      const ruleReply = formatRuleReply(rule);
      if (rule && ruleReply !== undefined) {
        trace.method = "rule";
        trace.searchQuery = ragQuery.query;
        const ruleStage = trace.stages.find(stage => stage.stage === "rules");
        if (ruleStage) ruleStage.detail = `Правило «${rule.ruleName}», совпадение «${rule.term}»`;
        recordIntentStage("response", "success", rule.priceReply ? "Показаны ссылки на цены" : "Показана ссылка из правила");
        return { response: ruleReply, sources: [], responseTime: Date.now() - start, tokensUsed: 0 };
      }
      if(!rule)trace.stages[trace.stages.length-1].detail=config.enabled?"Ни одно правило не совпало":"Автоматическая маршрутизация выключена";
      if (aliasMatch?.matchedSynonyms?.length) {
        trace.productAlias = {matchedSynonyms:aliasMatch.matchedSynonyms, pending:aliasMatch.clarification};
        recordIntentStage("rules","success",`Синонимы товара «${aliasMatch.matchedSynonyms.join(", ")}»${aliasMatch.product ? ` → ${aliasMatch.product}` : ""}`);
      }
      if (aliasMatch?.clarification && aliasMatch.prompt) {
        trace.method=rule?"rule":"product";
        trace.outcome="clarification";
        trace.searchQuery=aliasMatch.question;
        const choices=aliasMatch.clarification.choices;
        const response=ragQuery.source==="website" ? aliasMatch.prompt
          : `${aliasMatch.prompt}\n\n${choices.map(choice=>`- ${choice}`).join("\n")}`;
        trace.clarificationQuestion=response;
        recordIntentStage("clarification","clarification",aliasMatch.prompt);
        return {response, needsClarification:true, clarificationOptions:choices, sources:[], responseTime:Date.now()-start,tokensUsed:0};
      }
      if (aliasMatch?.searchQuery) ragQuery={...ragQuery, query:aliasMatch.searchQuery};
      if ((!rule || (rule.target === "catalog" && !rule.additionalTargets.length)) && !rule?.search &&
          (!options?.forceDocumentType || options.forceDocumentType === "catalog") &&
          (!options?.allowedDocumentTypes || options.allowedDocumentTypes.includes("catalog")) && !options?.productScope) {
        const articleAnswer=await trackIntentStage("sku","Поиск точной строки артикула в каталоге",()=>catalogArticleAnswer(ragQuery.query,options?.documentIds));
        if(articleAnswer) {
          trace.method="product";trace.targets=["catalog"];trace.searchQuery=ragQuery.query;
          trace.sourceCount=articleAnswer.sources.length;
          trace.sources=articleAnswer.sources.map(({documentId,filename,sectionPath})=>({documentId,filename,sectionPath}));
          if(articleAnswer.needsClarification) {
            trace.outcome="clarification";trace.clarificationQuestion=articleAnswer.response;
          }
          recordIntentStage("response","success","Ответ из точной строки артикула с заголовками и единицами измерения");
          return {...articleAnswer,responseTime:Date.now()-start};
        }
      }
      const looksLikeProductReply = ragQuery.query.trim().split(/\s+/).length<=12 &&
        !/\?|^(?:как|что|где|когда|почему|сколько|зачем|можно)\s/i.test(ragQuery.query.trim());
      const previousDocumentRule = !rule && !options?.forceDocumentType && looksLikeProductReply && previous?.outcome==="clarification"
        ? resolveQueryRoute(previous.searchQuery??previous.query,config) : null;
      const continueDocumentRule = !!previousDocumentRule && (
        (previous?.method==="rule" && previous.targets[0]==="passport" &&
          !previousDocumentRule.linkReply && !previousDocumentRule.priceReply &&
          (previousDocumentRule.search?.action==="file" || (!previousDocumentRule.search && previousDocumentRule.target==="passport"))) ||
        (previous?.method==="rule" && previousDocumentRule.search?.action==="answer" &&
          (previousDocumentRule.search.bindProduct || previousDocumentRule.search.onMissing==="clarify")) ||
        (previousDocumentRule.target === previous?.targets[0] && isProductDocumentRoute(previousDocumentRule.target))
      );
      const configuredSearch = rule?.search ?? (continueDocumentRule ? previousDocumentRule.search : undefined);
      const designation = !configuredSearch && !continueDocumentRule &&
        (!rule || (rule.target==="catalog"&&!rule.additionalTargets.length)) &&
        (!options?.forceDocumentType||options.forceDocumentType==="catalog") &&
        (!options?.allowedDocumentTypes||options.allowedDocumentTypes.includes("catalog")) && !options?.productScope
        ? await trackIntentStage("sku","Поиск точного обозначения в таблицах и тексте каталога",()=>lookupCatalogDesignation(ragQuery.query,options?.documentIds)) : {};
      if(designation.reply) {
        trace.method="product";trace.targets=["catalog"];trace.searchQuery=ragQuery.query;
        trace.product=designation.scope;trace.sourceCount=designation.reply.sources.length;
        trace.sources=designation.reply.sources.map(({documentId,filename,sectionPath})=>({documentId,filename,sectionPath}));
        recordIntentStage("response","success","Ответ по точному обозначению в каталоге");
        return {...designation.reply,responseTime:Date.now()-start};
      }
      const bareTask=/^(?:(?:общее|общие|технические)\s+)?(?:характеристики|описание|параметры|размеры|подбор|монтаж|совместимость)[.!?]*$/i.test(ragQuery.query.trim());
      const inheritedProduct=bareTask?previous?.product:undefined;
      const previousModelQuery=previous?(modelCodes(previous.query).length===1?previous.query:previous.searchQuery??previous.query):"";
      if(inheritedProduct) {
        trace.product=inheritedProduct;
        ragQuery={...ragQuery,query:`${ragQuery.query}\nВыбранный товар: ${inheritedProduct.name}`};
      } else if(bareTask&&previous&&modelCodes(previousModelQuery).length===1) {
        ragQuery={...ragQuery,query:`${ragQuery.query}\nПредыдущий товар: ${previousModelQuery}`};
      }
      if(!configuredSearch && assortmentFamily(ragQuery.query) && (!options?.forceDocumentType || options.forceDocumentType==="catalog") && (!rule || rule.target==="catalog")) {
        trace.method=rule?"rule":"product";trace.targets=["catalog"];trace.searchQuery=ragQuery.query;
        const overview=await trackIntentStage("retrieval","Сбор групп и линеек из индексированных каталогов",()=>catalogAssortmentResponse(ragQuery.query));
        if(overview) {
          if(overview.needsClarification) {
            trace.outcome="clarification";trace.clarificationQuestion=overview.response;
            recordIntentStage("clarification","clarification","В базе товаров не найдено соответствующих товарных позиций");
          }
          trace.sourceCount=overview.sources.length;
          recordIntentStage("response","success",`Обзор ассортимента; источников: ${trace.sourceCount}`);
          return {...overview,mode:"scoped",responseTime:Date.now()-start};
        }
      }
      const productAnswerFollowup=previous?.outcome==="clarification"&&isTaskSelection(previous.query)&&isProductOnlyQuery(ragQuery.query)
        ? `${ragQuery.query}\nЗадача пользователя: ${previous.query}`:null;
      const subjectStarted=Date.now();
      const resolvedSubject=!configuredSearch&&!options?.forceDocumentType&&config.enabled?await resolveCatalogSubject(ragQuery.query):null;
      if(resolvedSubject) {
        recordIntentStage("retrieval","success",`Название изделия уточнено по каталогу: ${resolvedSubject}`,Date.now()-subjectStarted);
        ragQuery={...ragQuery,query:`${ragQuery.query}\nТовар из каталога: ${resolvedSubject}`};
      }
      const taskFollowup=productAnswerFollowup??(previous?.outcome==="clarification"&&isTaskSelection(ragQuery.query)
        ? `${previous.searchQuery??previous.query}\nВопрос пользователя: ${ragQuery.query}`:null);
      const selectedTaskForProduct = Boolean(taskFollowup && previous &&
        (isProductOnlyQuery(previous.query) || previous.product));
      const pureModel=modelCodes(ragQuery.query).length===1&&ragQuery.query.trim().replace(/[«»"'\s‐‑–—-]/g,"").toUpperCase().replace(/Н/g,"H")===modelCodes(ragQuery.query)[0].replace(/-/g,"");
      if(!configuredSearch&&!continueDocumentRule&&!productAnswerFollowup&&!options?.forceDocumentType && (isProductOnlyQuery(ragQuery.query)||pureModel) && (!rule||["catalog","installation","instruction"].includes(rule.target))) {
        if(pureModel) {
          const match=await trackIntentStage("sku","Определение точной модели в каталоге",()=>resolveCatalogProductScope(ragQuery.query));
          if(match.scope)trace.product=match.scope;
        }
        const response=productTaskQuestion(trace.product?.name??ragQuery.query);
        trace.method=rule?"rule":"product";trace.targets=rule?[rule.target,...rule.additionalTargets]:["catalog","installation"];
        trace.outcome="clarification";trace.searchQuery=ragQuery.query;trace.clarificationQuestion=response;
        recordIntentStage("clarification","clarification","Название товара определено; уточняем цель вопроса");
        recordIntentStage("response","success","Пользователю задан один вопрос о задаче");
        return {response,sources:[],responseTime:Date.now()-start,tokensUsed:0,
          clarificationOptions:[...productTaskChoices]};
      }
      let query=ragQuery;
      const compareSources=isSourceComparison(ragQuery.query);
      if(compareSources && !configuredSearch && !isProductDocumentRoute(rule?.target ?? "")) {
        trace.method="product";trace.targets=["catalog","installation"];
      } else if(rule) {
        trace.method="rule";trace.targets=[rule.target,...rule.additionalTargets];
        const ruleStage=trace.stages.find(stage=>stage.stage==="rules");
        if(ruleStage)ruleStage.detail=`Правило «${rule.ruleName}», совпадение «${rule.term}»`;
        const strictDocument = isProductDocumentRoute(rule.target) || (configuredSearch?.action==="answer" && configuredSearch.bindProduct);
        const refersToProduct = /(?:^|\s)(?:е[её]|его|их|этого|этой|него|не[её]|это|они|он|она)(?:[?.,!]|\s|$)/i.test(ragQuery.query);
        const warrantyFollowup = strictDocument && /^(?:а\s+)?(?:какая\s+)?гарантия[?\s]*$/i.test(ragQuery.query);
        if(trace.sessionHash && (refersToProduct || warrantyFollowup)) {
          const context=history.find(item=>item.outcome==="answer");
          if(context) {
            const subject = (context.searchQuery??context.query).slice(0,2000);
            query={...ragQuery,query:`${ragQuery.query}\n${strictDocument ? context.product?.name ?? subject : `Контекст предыдущего вопроса: ${subject}`}`};
          }
        }
      } else if(continueDocumentRule && previous && previousDocumentRule) {
        trace.method="rule";trace.targets=[previousDocumentRule.target];
        const originalQuestion=(previous.searchQuery??previous.query).split("\n")[0];
        query={...ragQuery,query:`${originalQuestion}\n${ragQuery.query}`};
      } else if(options?.forceDocumentType) {
        trace.method="manual";trace.targets=[options.forceDocumentType];
      } else if(productAnswerFollowup||resolvedSubject||inheritedProduct||designation.scope) {
        trace.method="product";trace.targets=productAnswerFollowup?productTaskTargets(previous!.query):["catalog"];
        if(inheritedProduct)trace.targets=productTaskTargets(ragQuery.query);
      } else if(taskFollowup && previous && isProductOnlyQuery(previous.query)) {
        trace.method="product";trace.targets=productTaskTargets(ragQuery.query);
      } else if(aliasMatch?.product && /гарант/i.test(aliasMatch.question)) {
        trace.method="product";trace.targets=["passport_content"];
      } else if(aliasMatch?.product && /характерист|описани|подбор|монтаж|установ|подключ/i.test(aliasMatch.question)) {
        trace.method="product";trace.targets=productTaskTargets(aliasMatch.question);
      } else if(config.enabled && config.fallback==="llm") {
        trace.method="llm";
        let decision;
        try {decision=await trackIntentStage("classification","Определение темы запроса",()=>classifyQueryIntent(ragQuery.query,history));}
        catch(error) {
          trace.outcome="clarification";
          const response="Не удалось определить тему вопроса. Уточните, что нужно: характеристики или подбор изделия, монтаж, документ, гарантия или информация о компании. Укажите название изделия или артикул.";
          trace.clarificationQuestion=response;
          recordIntentStage("clarification","clarification","Ошибка классификатора; задано уточнение");
          recordIntentStage("response","success","Пользователю отправлено уточнение");
          return {response,clarificationOptions:["Характеристики","Подбор","Монтаж","Документ","Гарантия","Информация о компании"],sources:[],responseTime:Date.now()-start,tokensUsed:0};
        }
        trace.method="llm";trace.classification=decision;trace.targets=decision.targets;
        if(decision.confidence<0.75 || decision.clarification) {
          trace.outcome="clarification";
          trace.clarificationQuestion=decision.clarification||"Уточните, какая информация об изделии нужна и его название или артикул.";
          recordIntentStage("clarification","clarification",decision.clarification||"Низкая уверенность классификации");
          recordIntentStage("response","success","Пользователю отправлено уточнение");
          return {response:decision.clarification||"Уточните, какая информация об изделии нужна и его название или артикул.",clarificationOptions:decision.clarificationOptions,needsClarification:true,sources:[],responseTime:Date.now()-start,tokensUsed:0};
        }
        query={...ragQuery,query:aliasMatch?.product ? ragQuery.query : decision.searchQuery};
      } else {trace.targets=[options?.forceDocumentType??"company"];}
      if(configuredSearch)trace.targets=[...configuredSearch.sources];
      if(taskFollowup && (selectedTaskForProduct || (!configuredSearch && !trace.targets.some(isProductDocumentRoute)))) {
        query={...query,query:taskFollowup};
      }
      trace.searchQuery=query.query;
      const policy=configuredSearch?null:productSourcePolicy(query.query,trace.targets as any,config);
      if(policy) {
        trace.targets=policy.targets;trace.sourcePolicy=policy.reason;
        recordIntentStage("rules","success",policy.reason);
      }
      if(trace.targets.length===1&&trace.targets[0]==="catalog") {
        const match=await trackIntentStage("sku","Выбор точного раздела товара в каталоге",()=>designation.scope?Promise.resolve({scope:designation.scope}):resolveCatalogProductScope(query.query));
        if(!match.scope&&!match.clarification&&inheritedProduct)match.scope=inheritedProduct;
        if(match.clarification) {
          trace.outcome="clarification";trace.clarificationQuestion=match.clarification;
          recordIntentStage("clarification","clarification",match.clarification);
          recordIntentStage("response","success","Запрошена точная модель; паспорта не использованы");
          return {response:match.clarification,clarificationOptions:match.clarificationOptions,needsClarification:true,sources:[],tokensUsed:0,responseTime:Date.now()-start};
        }
        if(match.scope) {
          trace.product=match.scope;
          query={...query,query:`${query.query}\nТочный раздел каталога: ${match.scope.name}`};
          trace.searchQuery=query.query;
        }
      }
      const targets=trace.targets as Array<RouteTarget | DocumentType>;
      const allowedDocumentTypes=Array.from(new Set(configuredSearch?.sources ?? targets.flatMap(routeDocumentTypes)));
      const productDocumentType=configuredSearch?undefined:targets[0]==="passport_content"?"passport":
        targets[0]==="mounting_instruction"?"instruction":undefined;
      options={...options,requireSynthesis:trace.method==="llm"||trace.method==="rule"||trace.method==="product"||options?.requireSynthesis,
        productScope:targets.length===1&&targets[0]==="catalog"?trace.product:undefined,
        productDocumentType,
        searchDocumentText:configuredSearch?.action==="answer",
        bindProductDocuments:configuredSearch?.action==="answer" && configuredSearch.bindProduct,
        ruleMissing:configuredSearch?.action==="answer"
          ? configuredSearch.onMissing ?? (configuredSearch.bindProduct ? "clarify" : "report") : undefined,
        forceDocumentType:allowedDocumentTypes[0],allowedDocumentTypes};
      const response=await executeRAGQuery(query,options);
      if(response.needsClarification) {
        trace.outcome="clarification";trace.clarificationQuestion=response.response;
        recordIntentStage("clarification","clarification","Недостаточно результатов поиска; запрошено уточнение изделия");
      }
      trace.sourceCount=response.sources.length+(response.attachments?.length??0);
      trace.sources=response.sources.map(({documentId,filename,sectionPath})=>({documentId,filename,sectionPath}));
      recordIntentStage("response","success",`Выдан ответ; источников: ${trace.sourceCount}`);
      return {...response,mode:targets[0]==="company"?"company":"scoped",responseTime:Date.now()-start};
    };
    let finalResponse: RAGResponse | undefined;
    try {
      const raw = withClarificationChoices(await route());
      if(raw.needsClarification) {
        trace.outcome="clarification";trace.clarificationQuestion=raw.response;
      }
      finalResponse = finalizeResponse ? await finalizeResponse(raw) : raw;
      if (finalResponse.moderated) {
        trace.outcome = "answer";
        delete trace.clarificationQuestion;
        if (trace.productAlias) delete trace.productAlias.pending;
        trace.sourceCount = finalResponse.sources.length + (finalResponse.attachments?.length ?? 0);
        trace.sources = finalResponse.sources.map(({ documentId, filename, sectionPath }) => ({ documentId, filename, sectionPath }));
        recordIntentStage("response", "success", "Выдан ответ после модерации");
      }
      return finalResponse;
    } catch(error) {
      trace.outcome="error";recordIntentStage("response","error",error instanceof Error?error.message:"Ошибка обработки");throw error;
    } finally {
      for(const stage of Object.keys(intentStageLabels) as Array<keyof typeof intentStageLabels>) {
        if(!trace.stages.some(item=>item.stage===stage))recordIntentStage(stage,"skipped","Этап не потребовался для этого запроса");
      }
      trace.durationMs=Date.now()-start;
      try {
        await saveIntentTrace(trace);
        if (finalResponse) await saveIntentTraceAnswer(trace.id, finalResponse.response);
      } catch(error) {
        console.error("[Intent] Failed to persist trace or answer",error);
      }
    }
  });
}

