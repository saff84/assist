import { z } from "zod";
import { router, adminProcedure } from "./_core/trpc";
import { formatRuleReply, queryRoutingSchema, resolveQueryRoute } from "../shared/queryRouting";
import { readQueryRouting, saveQueryRouting } from "./queryRoutingStore";
import { getIntentTraceAnswer, intentTraceIdPattern, listIntentTraces } from "./intentTrace";
import { listIntentRecommendations, reviewIntentRecommendation } from "./intentRecommendations";
import { productSourcePolicy, isSourceComparison } from "../shared/productSourcePolicy";
import { asksForCompetitorAlternative, competitorAlternativeReply } from "./competitorAlternatives";
import { resolveProductAlias } from "../shared/productAliases";
import { searchCatalogNames } from "./catalogSubject";

export const queryRoutingRouter = router({
  traces: adminProcedure.query(()=>listIntentTraces()),
  traceAnswer: adminProcedure.input(z.object({ id: z.string().regex(intentTraceIdPattern) }))
    .query(({ input }) => getIntentTraceAnswer(input.id)),
  recommendations: adminProcedure.query(()=>listIntentRecommendations()),
  review: adminProcedure.input(z.object({id:z.string().regex(/^[a-f0-9]{64}$/),action:z.enum(["accept","dismiss"]),terms:z.array(z.string().trim().min(2).max(80)).min(1).max(20).optional()}))
    .mutation(({input})=>reviewIntentRecommendation(input.id,input.action,input.terms)),
  get: adminProcedure.query(() => readQueryRouting()),
  catalogNames: adminProcedure.input(z.object({query:z.string().trim().min(2).max(100)}))
    .query(({input})=>searchCatalogNames(input.query)),
  save: adminProcedure.input(queryRoutingSchema).mutation(({input}) => saveQueryRouting(input)),
  preview: adminProcedure.input(z.object({query:z.string().min(1).max(4000), config:queryRoutingSchema}))
    .mutation(({input}) => {
      if (asksForCompetitorAlternative(input.query, input.config.competitorBrands)) {
        return {response: competitorAlternativeReply};
      }
      const alias=input.config.enabled ? resolveProductAlias(input.query,input.config.productAliases ?? []) : undefined;
      const rule=resolveQueryRoute(input.query,input.config,alias);
      const response = formatRuleReply(rule);
      if (rule && response !== undefined) return { response, ruleName: rule.ruleName, term: rule.term };
      if (alias?.clarification) {
        const response=`${alias.prompt}\n\n${alias.clarification.choices.map(choice=>`- ${choice}`).join("\n")}`;
        return rule ? {response,ruleName:rule.ruleName,term:rule.term} : {response};
      }
      if (rule?.search) return rule;
      if(isSourceComparison(input.query))return {ruleId:"source-comparison",ruleName:"Явное сравнение источников",term:"каталог и паспорт",target:"catalog" as const,additionalTargets:["installation" as const]};
      if(!rule)return null;
      const policy=productSourcePolicy(input.query,[rule.target,...rule.additionalTargets],input.config);
      return policy?{...rule,target:policy.targets[0],additionalTargets:policy.targets.slice(1),sourcePolicy:policy.reason}:rule;
    }),
});
