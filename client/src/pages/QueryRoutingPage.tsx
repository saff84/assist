import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { IntentRecommendationsPanel } from "@/components/IntentRecommendationsPanel";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import { defaultCompetitorBrands, defaultQueryRouting, queryRoutingSchema, routeLabels, type QueryRoutingConfig, type RouteTarget } from "@shared/queryRouting";
import { productSourcePolicy } from "@shared/productSourcePolicy";

type Draft = Omit<QueryRoutingConfig, "competitorBrands" | "rules"> & {
  competitorBrandsText: string;
  rules: Array<Omit<QueryRoutingConfig["rules"][number], "terms"> & { termsText: string }>;
};
const toDraft = ({competitorBrands, rules, ...config}:QueryRoutingConfig):Draft => ({
  ...config,
  competitorBrandsText: (competitorBrands ?? defaultCompetitorBrands).join("\n"),
  rules: rules.map(({terms, ...rule}) => ({...rule, termsText:terms.join("\n")})),
});
const toConfig = ({competitorBrandsText, rules, ...draft}:Draft):QueryRoutingConfig => ({
  ...draft,
  competitorBrands: competitorBrandsText.split("\n").map(name => name.trim()).filter(Boolean),
  rules: rules.map(({termsText,...rule}) => ({...rule, terms:termsText.split(/[\n,;]+/).map(t=>t.trim()).filter(Boolean)})),
});

export default function QueryRoutingPage() {
  const utils = trpc.useUtils();
  const settings = trpc.queryRouting.get.useQuery(undefined, {refetchOnWindowFocus:false});
  const [draft,setDraft] = useState<Draft | null>(null);
  const [dirty,setDirty] = useState(false);
  const [query,setQuery] = useState("монтаж трубы теплый пол по паспорту");
  const [previewText,setPreviewText] = useState("");
  useEffect(()=>{if(settings.data && !draft) setDraft(toDraft(settings.data));},[settings.data,draft]);
  const save = trpc.queryRouting.save.useMutation({
    onSuccess:config=>{utils.queryRouting.get.setData(undefined,config); setDraft(toDraft(config)); setDirty(false); toast.success("Настройки сохранены и применяются к новым запросам");},
    onError:error=>toast.error(error.message),
  });
  const preview = trpc.queryRouting.preview.useMutation({onError:error=>toast.error(error.message)});
  const edit = (next:Draft) => {setDraft(next); setDirty(true); setPreviewText("");};
  const validated = () => {
    const result=queryRoutingSchema.safeParse(toConfig(draft!));
    if(!result.success) {
      const linkIssue = result.error.issues.find(issue => issue.path.includes("linkReply"));
      if (linkIssue) {
        toast.error(linkIssue.path.includes("url") ? "Укажите полный адрес ссылки с http:// или https://" : "Текст рядом со ссылкой должен быть не длиннее 1000 символов");
        return null;
      }
      toast.error(result.error.issues.some(issue => issue.path[0] === "competitorBrands")
        ? "Введите до 200 вариантов написания. В каждом должно быть от 1 до 80 символов и хотя бы одна буква или цифра."
        : "У каждого правила должны быть название и хотя бы одно слово. Не более 50 правил и 100 слов в правиле.");
      return null;
    }
    return result.data;
  };
  if(settings.isLoading) return <p>Загрузка правил…</p>;
  if(settings.error) return <div role="alert">{settings.error.message}<Button onClick={()=>settings.refetch()}>Повторить</Button></div>;
  if(!draft) return null;
  const updateRule = (id: string, patch: Partial<Draft["rules"][number]>) =>
    edit({ ...draft, rules: draft.rules.map(rule => rule.id === id ? { ...rule, ...patch } : rule) });
  const move = (index:number,offset:number) => {
    const rules=[...draft.rules];
    [rules[index],rules[index+offset]]=[rules[index+offset],rules[index]];
    edit({...draft,rules});
  };
  return <div className="max-w-5xl mx-auto space-y-6 pb-12">
    <div><h1 className="text-3xl font-bold">Маршрутизация вопросов</h1><p className="text-muted-foreground mt-2">Настройте поиск по базе или показ ссылки по словам в запросе.</p></div>
    <Card><CardHeader><CardTitle>Как пользоваться</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
      <p>Добавьте правило, выберите действие и перечислите слова или фразы, каждое с новой строки. Можно разделять запятыми или точками с запятой. Укажите, достаточно ли одного совпадения или должны совпасть все условия.</p>
      <p><strong>Словоформы:</strong> «монтаж*» найдёт «монтаж», «монтажа», «монтажные». «паспорт*» — «паспорт», «паспорта», «паспортов». Без звёздочки ищется целое слово: «монтаж» не совпадёт с «монтажа». Для фразы звёздочка применяется к последнему слову. Регистр, «ё/е» и знаки препинания не влияют.</p>
      <p><strong>Приоритет:</strong> правила проверяются сверху вниз. Побеждает первое включённое правило. Поставьте монтаж выше паспортов, чтобы «монтаж по паспорту» направлялся в монтаж.</p>
      <p>Правила проверяются первыми. Если совпадений нет, ИИ определяет тему и выбирает нужные базы. Если вопрос неоднозначен, задаёт конкретное уточнение. В режиме «О компании» без совпадения используется только база компании. Выключение автоматического переключения сохраняет ручной раздел или базу компании.</p>
      <p>После определения темы ИИ предлагает дополнения к правилам в блоке рекомендаций ниже. Администратор проверяет и применяет их вручную. Подробные стадии каждого обращения доступны в разделе «Статистика».</p>
      <p>«Товары / каталоги» используются для описания, характеристик, размеров и подбора. «Монтаж» использует MD паспортов и инструкции для монтажа, эксплуатации и совместимости. «Паспорта» и «Сертификаты» подбирают PDF для просмотра и скачивания. Для сравнения каталога с паспортом явно укажите оба источника в вопросе.</p>
      <p><strong>Поиск по артикулу:</strong> «мне нужен сертификат на 5905» или «мне нужен паспорт на 5905» сначала ищет точный артикул в проиндексированных товарах каталога, определяет товарную группу, затем ищет PDF по её названию. Поддерживаются числовые артикулы из 4–8 цифр. Если группа не назначена, используется название товара — это будет указано в ответе. При неоднозначности система попросит уточнение. Совпадение названия документа не подтверждает его применимость ко всем артикулам группы.</p>
      <p>Сначала проверьте правило на примере ниже, затем нажмите «Сохранить». Изменения действуют на новые запросы без пересоздания MD и перезапуска сервера.</p>
    </CardContent></Card>
    <fieldset disabled={save.isPending} className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <label className="flex items-center gap-3"><Switch checked={draft.enabled} onCheckedChange={enabled=>edit({...draft,enabled})}/>Автоматическое переключение</label>
        <Button onClick={()=>{const config=validated(); if(config) save.mutate(config);}} disabled={!dirty || save.isPending}>{save.isPending ? "Сохранение…" : "Сохранить"}{dirty ? " *" : ""}</Button>
      </div>
      <label className="block space-y-2"><span>Если ни одно правило не совпало</span><select className="border rounded-md p-2 w-full bg-background" value={draft.fallback} onChange={e=>edit({...draft,fallback:e.target.value as Draft["fallback"]})}><option value="llm">Определять тему через ИИ и при необходимости уточнять вопрос</option><option value="company">Искать в базе «О компании»</option></select></label>
      <Card><CardHeader><CardTitle>Источники ответов о товарах</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
        <label className="flex items-center gap-3"><Switch checked={draft.productAnswersFromCatalogOnly!==false} onCheckedChange={value=>edit({...draft,productAnswersFromCatalogOnly:value})}/>Описание, характеристики, размеры и подбор — только из каталога</label>
        <p>Эта политика применяется после правил и определения темы ИИ. Она ограничивает товарные вопросы каталогом, даже если старое правило добавляет «Монтаж». Если данных нет, бот уточняет запрос и не заменяет каталог паспортом. Монтаж, совместимость и явное сравнение источников сохраняют свои базы.</p>
        <p>Точные модели различаются: DPV, DPV-C и DPV Н не заменяют друг друга. Короткое уточнение «характеристики» сохраняет выбранный товар. В старых настройках политика включена по умолчанию; пересоздавать правила и индексы не требуется.</p>
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Бренды для запросов об аналогах</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <label className="block space-y-2">
            <span>Названия брендов и варианты написания</span>
            <Textarea rows={6} value={draft.competitorBrandsText}
              aria-describedby="competitor-brands-help"
              onChange={e=>edit({...draft,competitorBrandsText:e.target.value})}/>
          </label>
          <p id="competitor-brands-help" className="text-sm text-muted-foreground">Укажите каждый вариант с новой строки, например REHAU и Рехау. Если вопрос касается подбора аналога у указанного бренда, чат предложит помощь с каталогом SANEXT. При пустом списке правило продолжит распознавать фразы вроде «других производителей».</p>
        </CardContent>
      </Card>
      {draft.rules.map((rule,index)=><Card key={rule.id}><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><CardTitle>Правило {index+1}</CardTitle><div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={index===0} onClick={()=>move(index,-1)} aria-label={`Поднять правило ${rule.name}`}>Выше</Button>
        <Button variant="outline" size="sm" disabled={index===draft.rules.length-1} onClick={()=>move(index,1)} aria-label={`Опустить правило ${rule.name}`}>Ниже</Button>
        <Button variant="outline" size="sm" onClick={()=>edit({...draft,rules:draft.rules.filter(r=>r.id!==rule.id)})}>Удалить</Button>
      </div></div></CardHeader><CardContent className="space-y-4">
        <label className="flex items-center gap-3"><Switch checked={rule.enabled} onCheckedChange={enabled=>edit({...draft,rules:draft.rules.map(r=>r.id===rule.id?{...r,enabled}:r)})}/>Правило включено</label>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="space-y-2"><span>Название</span><Input maxLength={120} value={rule.name} onChange={e=>edit({...draft,rules:draft.rules.map(r=>r.id===rule.id?{...r,name:e.target.value}:r)})}/></label>
          <label className="space-y-2">
            <span>Действие</span>
            <select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.linkReply ? "link" : "search"} onChange={e => updateRule(rule.id, { linkReply: e.target.value === "link" ? { url: "", text: "" } : undefined })}>
              <option value="search">Искать по базе</option>
              <option value="link">Показать ссылку</option>
            </select>
          </label>
        </div>
        {rule.linkReply ? <div className="space-y-4">
          <label className="block space-y-2"><span>Адрес ссылки</span><Input type="url" maxLength={2048} value={rule.linkReply.url} onChange={e => updateRule(rule.id, { linkReply: { ...rule.linkReply!, url: e.target.value } })} /></label>
          <label className="block space-y-2"><span>Пояснение к ссылке (необязательно)</span><Textarea rows={2} maxLength={1000} value={rule.linkReply.text ?? ""} onChange={e => updateRule(rule.id, { linkReply: { ...rule.linkReply!, text: e.target.value } })} /></label>
        </div> : <>
        <label className="block space-y-2"><span>Раздел назначения</span><select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.target} onChange={e=>updateRule(rule.id, {target:e.target.value as RouteTarget,additionalTargets:[]})}>{Object.entries(routeLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
        <div className="space-y-2"><p className="text-sm">Дополнительные базы для этого правила</p><div className="flex flex-wrap gap-3">{Object.entries(routeLabels).filter(([target])=>target!==rule.target && ["catalog","instruction","installation","warranty_faq"].includes(target) && ["catalog","instruction","installation","warranty_faq"].includes(rule.target)).map(([target,label])=><label key={target} className="text-sm flex items-center gap-2"><input type="checkbox" checked={rule.additionalTargets?.includes(target as RouteTarget)??false} onChange={e=>edit({...draft,rules:draft.rules.map(r=>r.id===rule.id?{...r,additionalTargets:e.target.checked?[...(r.additionalTargets??[]),target as RouteTarget]:(r.additionalTargets??[]).filter(value=>value!==target)}:r)})}/>{label}</label>)}</div><p className="text-xs text-muted-foreground">Для паспортов и сертификатов используется только основной раздел — поиск PDF. Дополнительные базы применяются к содержательным ответам.</p></div>
        </>}
        <label className="block space-y-2">
          <span>Условия срабатывания</span>
          <select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.matchMode ?? "any"} onChange={e => updateRule(rule.id, { matchMode: e.target.value === "all" ? "all" : "any" })}>
            <option value="any">Совпало хотя бы одно условие</option>
            <option value="all">Совпали все условия</option>
          </select>
        </label>
        <label className="block space-y-2"><span>Слова, словоформы и фразы</span><Textarea rows={4} value={rule.termsText} placeholder={"монтаж*\nустановк*\nподключени*"} onChange={e=>updateRule(rule.id, {termsText:e.target.value})}/></label>
      </CardContent></Card>)}
      <div className="flex flex-wrap gap-3"><Button variant="outline" disabled={draft.rules.length>=50} onClick={()=>edit({...draft,rules:[...draft.rules,{id:crypto.randomUUID(),name:"Новое правило",target:"installation",enabled:true,termsText:""}]})}>Добавить правило</Button>
        <Button variant="outline" onClick={()=>edit({...toDraft(defaultQueryRouting),competitorBrandsText:draft.competitorBrandsText})}>Вернуть стандартные правила</Button></div>
    </fieldset>
    <Card><CardHeader><CardTitle>Проверить переключение</CardTitle></CardHeader><CardContent className="space-y-3">
      <p className="text-sm text-muted-foreground">Проверка использует текущие поля формы, включая несохранённые изменения. Она не вызывает ИИ и не проверяет наличие документов.</p>
      <label className="block space-y-2"><span>Пример вопроса</span><Input maxLength={4000} value={query} onChange={e=>{setQuery(e.target.value);setPreviewText("");}}/></label>
      <Button disabled={!query.trim() || preview.isPending} onClick={async()=>{
        const config=validated(); if(!config) return;
        const result=await preview.mutateAsync({query,config}).catch(()=>undefined);
        if(result===undefined) return;
        if(result && "response" in result) {
          setPreviewText("ruleName" in result
            ? `Правило «${result.ruleName}», совпадение «${result.term}»\n\n${result.response}`
            : result.response ?? "");
          return;
        }
        const policy=productSourcePolicy(query,result?[result.target,...result.additionalTargets]:["catalog"],config);
        const message=result ? `Вопрос «${query}» → ${(policy?.targets??[result.target,...result.additionalTargets]).map(target=>routeLabels[target]).join(" + ")}. Правило: «${result.ruleName}», совпадение: «${result.term}».` : draft.enabled && draft.fallback==="llm" ? "Правило не совпало. В реальном запросе тему определит ИИ; эта проверка ИИ не вызывает." : "Правило не совпало. Будет использован ручной раздел или база компании.";
        setPreviewText(message+(policy?`\n${result?"Политика источников":"Для товарной темы действует политика"}: ${policy.reason}`:""));
      }}>{preview.isPending?"Проверка…":"Проверить"}</Button>
      <div aria-live="polite">{previewText && <MarkdownRenderer content={previewText} />}</div>
    </CardContent></Card>
    <IntentRecommendationsPanel disabled={dirty||save.isPending} onApplied={()=>{void settings.refetch().then(result=>{if(result.data)setDraft(toDraft(result.data));});}}/>
  </div>;
}
