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
import { canBindProductSource, defaultCompetitorBrands, defaultQueryRouting, documentSourceLabels, getRuleSearch, queryRoutingSchema, routeLabels, type DocumentSource, type QueryRoutingConfig, type RuleSearch } from "@shared/queryRouting";
import { productSourcePolicy } from "@shared/productSourcePolicy";

type Draft = Omit<QueryRoutingConfig, "competitorBrands" | "rules" | "productAliases"> & {
  competitorBrandsText: string;
  aliases: Array<{id:string; name:string; phrasesText:string; productsText:string}>;
  rules: Array<Omit<QueryRoutingConfig["rules"][number], "terms" | "additionalGroups" | "excludedTerms"> & {
    termsText: string;
    additionalGroupsText?: string[];
    excludedTermsText?: string;
  }>;
};
const splitTerms = (text: string) => text.split(/[\n,;]+/).map(term => term.trim()).filter(Boolean);
const toDraft = ({competitorBrands, rules, productAliases, ...config}:QueryRoutingConfig):Draft => ({
  ...config,
  competitorBrandsText: (competitorBrands ?? defaultCompetitorBrands).join("\n"),
  aliases:(productAliases ?? []).map(({id,name,phrases,products})=>({id,name,phrasesText:phrases.join("\n"),productsText:products.join("\n")})),
  rules: rules.map(({terms, additionalGroups, excludedTerms, ...rule}) => ({
    ...rule, termsText:terms.join("\n"),
    additionalGroupsText:additionalGroups?.map(group => group.join("\n")),
    excludedTermsText:excludedTerms?.join("\n"),
  })),
});
const toConfig = ({competitorBrandsText, rules, aliases, ...draft}:Draft):QueryRoutingConfig => ({
  ...draft,
  competitorBrands: competitorBrandsText.split("\n").map(name => name.trim()).filter(Boolean),
  productAliases:aliases.map(({id,name,phrasesText,productsText})=>({
    id,name,phrases:splitTerms(phrasesText),products:productsText.split("\n").map(value=>value.trim()).filter(Boolean),
  })),
  rules: rules.map(({termsText, additionalGroupsText, excludedTermsText, ...rule}) => ({
    ...rule, terms:splitTerms(termsText), additionalGroups:additionalGroupsText?.map(splitTerms),
    excludedTerms:excludedTermsText === undefined ? undefined : splitTerms(excludedTermsText),
  })),
});

function SearchFields({search, onChange}: {search: RuleSearch; onChange: (search: RuleSearch) => void}) {
  if (search.action === "file") {
    return <label className="block space-y-2">
      <span>Источник файла</span>
      <select className="w-full rounded-md border bg-background p-2 text-sm" value={search.sources[0]}
        onChange={event => onChange({action:"file", sources:[event.target.value === "certificate" ? "certificate" : "passport"]})}>
        <option value="passport">Паспорта</option>
        <option value="certificate">Сертификаты</option>
      </select>
    </label>;
  }
  const canBind = search.sources.length > 0 && search.sources.every(canBindProductSource);
  return <div className="space-y-4">
    <fieldset className="space-y-2">
      <legend>Источники ответа</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {(Object.entries(documentSourceLabels) as [DocumentSource, string][]).map(([source, label]) => {
          const checked = search.sources.includes(source);
          return <label key={source} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={checked} onChange={event => {
              const sources = event.target.checked
                ? source === "company" ? [source] : [...search.sources.filter(item => item !== "company"), source]
                : search.sources.filter(item => item !== source);
              onChange({...search, sources, bindProduct:search.bindProduct && sources.every(canBindProductSource)});
            }}/>
            {label}
          </label>;
        })}
      </div>
    </fieldset>
    <label className="flex items-center gap-3">
      <Switch disabled={!canBind} checked={search.bindProduct}
        onCheckedChange={bindProduct => onChange({...search, bindProduct})}/>
      Требовать совпадение модели, артикула или серии
    </label>
    <p className="text-sm text-muted-foreground">
      {canBind ? "С включённой привязкой поиск ограничивается документами выбранного товара." : "Привязка документа к товару доступна для паспортов и инструкций."}
    </p>
    {!search.sources.includes("company") && <label className="block space-y-2">
      <span>Если поиск не дал результата</span>
      <select className="w-full rounded-md border bg-background p-2 text-sm" value={search.onMissing ?? (search.bindProduct ? "clarify" : "report")}
        onChange={event => onChange({...search, onMissing:event.target.value === "clarify" ? "clarify" : "report"})}>
        <option value="clarify">Задать уточняющий вопрос</option>
        <option value="report">Сообщить, что данных нет</option>
      </select>
    </label>}
  </div>;
}

type PriceReply = NonNullable<Draft["rules"][number]["priceReply"]>;

function CatalogNamePicker({onPick}: {onPick: (name: string) => void}) {
  const [query, setQuery] = useState("");
  const search = query.trim();
  const results = trpc.queryRouting.catalogNames.useQuery({query:search}, {enabled:search.length>=2});
  return <div className="space-y-2">
    <Input aria-label="Поиск названия в каталоге" maxLength={100} value={query} onChange={event=>setQuery(event.target.value)} placeholder="Найти название в каталоге"/>
    {results.isFetching && search.length>=2 && <p className="text-sm text-muted-foreground">Поиск…</p>}
    {results.isError && <p className="text-sm text-destructive">Не удалось загрузить названия из каталога.</p>}
    {search.length>=2 && results.data && (results.data.length ? <div className="max-h-40 overflow-auto rounded-md border">
      {results.data.map(name=><button key={name} type="button" className="block w-full break-words px-3 py-2 text-left text-sm hover:bg-muted"
        onClick={()=>{onPick(name);setQuery("");}}>{name}</button>)}
    </div> : <p className="text-sm text-muted-foreground">Названия не найдены.</p>)}
  </div>;
}

function PriceReplyFields({ reply, onChange }: { reply: PriceReply; onChange: (reply: PriceReply) => void }) {
  const updateStore = (index: number, patch: Partial<PriceReply["stores"][number]>) =>
    onChange({ ...reply, stores: reply.stores.map((store, i) => i === index ? { ...store, ...patch } : store) });

  return <div className="space-y-4">
    <label className="block space-y-2">
      <span>Ссылка на оптовые цены</span>
      <Input type="url" maxLength={2048} value={reply.wholesaleUrl} onChange={e => onChange({ ...reply, wholesaleUrl: e.target.value })} />
    </label>
    {reply.stores.map((store, index) => <fieldset key={index} className="space-y-3 rounded-md border p-3">
      <legend className="px-1 text-sm">Розничный магазин {index + 1}</legend>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-2"><span>Название магазина</span><Input maxLength={120} value={store.name} onChange={e => updateStore(index, { name: e.target.value })} /></label>
        <label className="space-y-2"><span>Ссылка на розничные цены</span><Input type="url" maxLength={2048} value={store.url} onChange={e => updateStore(index, { url: e.target.value })} /></label>
      </div>
      <label className="block space-y-2"><span>Ссылка на логотип (необязательно)</span><Input type="url" maxLength={2048} value={store.logoUrl ?? ""} onChange={e => updateStore(index, { logoUrl: e.target.value })} /></label>
      <Button variant="outline" size="sm" disabled={reply.stores.length === 1} onClick={() => onChange({ ...reply, stores: reply.stores.filter((_, i) => i !== index) })}>Удалить магазин</Button>
    </fieldset>)}
    <Button variant="outline" size="sm" disabled={reply.stores.length >= 20} onClick={() => onChange({ ...reply, stores: [...reply.stores, { name: "", url: "" }] })}>Добавить магазин</Button>
  </div>;
}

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
      const priceIssue = result.error.issues.find(issue => issue.path.includes("priceReply"));
      if (priceIssue) {
        toast.error(priceIssue.message);
        return null;
      }
      const linkIssue = result.error.issues.find(issue => issue.path.includes("linkReply"));
      if (linkIssue) {
        toast.error(linkIssue.path.includes("url") ? "Укажите полный адрес ссылки с http:// или https://" : "Текст рядом со ссылкой должен быть не длиннее 1000 символов");
        return null;
      }
      const fieldIssue = result.error.issues.find(issue =>
        issue.path.includes("search") || issue.path.includes("additionalGroups") || issue.path.includes("excludedTerms"));
      if (fieldIssue) {
        toast.error(fieldIssue.path.includes("additionalGroups") ? "Заполните каждую добавленную группу условий." : fieldIssue.message);
        return null;
      }
      if(result.error.issues.some(issue=>issue.path.includes("productAliases"))) {
        toast.error("Укажите название, хотя бы один синоним и название товара из каталога для каждой группы.");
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
  const updateAlias = (id: string, patch: Partial<Draft["aliases"][number]>) =>
    edit({...draft,aliases:draft.aliases.map(alias=>alias.id===id?{...alias,...patch}:alias)});
  const updateRule = (id: string, patch: Partial<Draft["rules"][number]>) =>
    edit({ ...draft, rules: draft.rules.map(rule => rule.id === id ? { ...rule, ...patch } : rule) });
  const move = (index:number,offset:number) => {
    const rules=[...draft.rules];
    [rules[index],rules[index+offset]]=[rules[index+offset],rules[index]];
    edit({...draft,rules});
  };
  return <div className="max-w-5xl mx-auto space-y-6 pb-12">
    <div><h1 className="text-3xl font-bold">Маршрутизация вопросов</h1><p className="text-muted-foreground mt-2">Настройте поиск по базе или показ ссылок по словам в запросе.</p></div>
    <Card><CardHeader><CardTitle>Как пользоваться</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
      <p>Добавьте правило, выберите действие и перечислите слова или фразы, каждое с новой строки. Можно разделять запятыми или точками с запятой. Укажите, достаточно ли одного совпадения или должны совпасть все условия.</p>
      <p>Для вопросов о стоимости выберите «Показать оптовые и розничные цены» и добавьте фразы «сколько стоит» и «какая цена». Укажите ссылку на оптовые цены и ссылки на магазины. Для каждого магазина можно указать прямую ссылку на логотип.</p>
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
        <p>Политика применяется к автоматическому определению темы и ранее сохранённым правилам. При явном выборе источников в конструкторе используются источники правила.</p>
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
      <Card><CardHeader><CardTitle>Синонимы товаров</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">Добавьте разговорные названия и укажите, какие товары или линейки из каталога могут так называться. Если подходит несколько товаров, чат предложит выбрать.</p>
          {draft.aliases.map(alias=><fieldset key={alias.id} className="space-y-3 rounded-md border p-3">
            <label className="block space-y-2"><span>Название группы</span>
              <Input value={alias.name} placeholder="Трубы SANEXT PE-Xa" onChange={event=>updateAlias(alias.id,{name:event.target.value})}/></label>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="block space-y-2"><span>Синонимы, по одному на строку</span>
                <Textarea rows={3} value={alias.phrasesText} placeholder={"пекс\nPE-Xa\nсшитый полиэтилен"} onChange={event=>updateAlias(alias.id,{phrasesText:event.target.value})}/></label>
              <div className="space-y-2">
                <label className="block space-y-2"><span>Названия из каталога, по одному на строку</span>
                  <Textarea rows={3} value={alias.productsText} onChange={event=>updateAlias(alias.id,{productsText:event.target.value})}/></label>
                <CatalogNamePicker onPick={name=>updateAlias(alias.id,{productsText:[...new Set([...alias.productsText.split("\n").map(line=>line.trim()).filter(Boolean),name])].join("\n")})}/>
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={()=>edit({...draft,
              aliases:draft.aliases.filter(item=>item.id!==alias.id),
              rules:draft.rules.map(rule=>rule.productAliasId===alias.id?{...rule,enabled:false,productAliasId:undefined}:rule),
            })}>Удалить группу</Button>
            {draft.rules.some(rule=>rule.productAliasId===alias.id) && <p className="text-sm text-muted-foreground">При удалении группы связанные с ней правила будут выключены.</p>}
          </fieldset>)}
          <Button size="sm" variant="outline" disabled={draft.aliases.length>=100} onClick={()=>edit({...draft,
            aliases:[...draft.aliases,{id:crypto.randomUUID(),name:"",phrasesText:"",productsText:""}],
          })}>Добавить синонимы</Button>
        </CardContent>
      </Card>
      {draft.rules.map((rule,index)=>{
        const search=getRuleSearch(rule);
        const groups=rule.additionalGroupsText ?? [];
        return <Card key={rule.id}><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><CardTitle>Правило {index+1}</CardTitle><div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={index===0} onClick={()=>move(index,-1)} aria-label={`Поднять правило ${rule.name}`}>Выше</Button>
        <Button variant="outline" size="sm" disabled={index===draft.rules.length-1} onClick={()=>move(index,1)} aria-label={`Опустить правило ${rule.name}`}>Ниже</Button>
        <Button variant="outline" size="sm" onClick={()=>edit({...draft,rules:draft.rules.filter(r=>r.id!==rule.id)})}>Удалить</Button>
      </div></div></CardHeader><CardContent className="space-y-4">
        <label className="flex items-center gap-3"><Switch checked={rule.enabled} onCheckedChange={enabled=>edit({...draft,rules:draft.rules.map(r=>r.id===rule.id?{...r,enabled}:r)})}/>Правило включено</label>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="space-y-2"><span>Название</span><Input maxLength={120} value={rule.name} onChange={e=>edit({...draft,rules:draft.rules.map(r=>r.id===rule.id?{...r,name:e.target.value}:r)})}/></label>
          <label className="space-y-2">
            <span>Действие</span>
            <select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.priceReply ? "prices" : rule.linkReply ? "link" : search.action} onChange={e => {
              const action=e.target.value;
              updateRule(rule.id, {
                search: action === "file" ? (search.action === "file" ? search : {action:"file", sources:["passport"]}) :
                  action === "answer" ? (search.action === "answer" ? search : {action:"answer", sources:search.sources, bindProduct:search.sources[0]==="passport"}) : undefined,
                linkReply: action === "link" ? { url: "", text: "" } : undefined,
                priceReply: action === "prices" ? { wholesaleUrl: rule.linkReply?.url ?? "", stores: [{ name: "", url: "" }] } : undefined,
              });
            }}>
              <option value="answer">Ответить по тексту документов</option>
              <option value="file">Найти файл для скачивания</option>
              <option value="link">Показать ссылку</option>
              <option value="prices">Показать оптовые и розничные цены</option>
            </select>
          </label>
        </div>
        {rule.priceReply ? <PriceReplyFields reply={rule.priceReply} onChange={priceReply => updateRule(rule.id, { priceReply })} /> : rule.linkReply ? <div className="space-y-4">
          <label className="block space-y-2"><span>Адрес ссылки</span><Input type="url" maxLength={2048} value={rule.linkReply.url} onChange={e => updateRule(rule.id, { linkReply: { ...rule.linkReply!, url: e.target.value } })} /></label>
          <label className="block space-y-2"><span>Пояснение к ссылке (необязательно)</span><Textarea rows={2} maxLength={1000} value={rule.linkReply.text ?? ""} onChange={e => updateRule(rule.id, { linkReply: { ...rule.linkReply!, text: e.target.value } })} /></label>
        </div> : <SearchFields search={search} onChange={search => updateRule(rule.id, {search})}/>}
        <label className="block space-y-2">
          <span>Условия срабатывания</span>
          <select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.matchMode ?? "any"} onChange={e => updateRule(rule.id, { matchMode: e.target.value === "all" ? "all" : "any" })}>
            <option value="any">Совпало хотя бы одно условие</option>
            <option value="all">Совпали все условия</option>
          </select>
        </label>
        {draft.aliases.length>0 && <label className="block space-y-2">
          <span>Ограничить правило группой синонимов</span>
          <select className="flex w-full rounded-md border bg-background p-2 text-sm" value={rule.productAliasId ?? ""}
            onChange={event=>updateRule(rule.id,{productAliasId:event.target.value || undefined})}>
            <option value="">Любой товар</option>
            {draft.aliases.map(alias=><option key={alias.id} value={alias.id}>{alias.name || "Новая группа"}</option>)}
          </select>
        </label>}
        <label className="block space-y-2"><span>Слова, словоформы и фразы</span><Textarea rows={4} value={rule.termsText} placeholder={"монтаж*\nустановк*\nподключени*"} onChange={e=>updateRule(rule.id, {termsText:e.target.value})}/></label>
        {groups.map((group, groupIndex) => <div key={groupIndex} className="space-y-2">
          <label className="block space-y-2">
            <span>И хотя бы одна фраза из группы {groupIndex+1}</span>
            <Textarea rows={2} value={group} onChange={event => updateRule(rule.id, {
              additionalGroupsText:groups.map((value,i) => i===groupIndex ? event.target.value : value),
            })}/>
          </label>
          <Button variant="outline" size="sm" onClick={() => updateRule(rule.id, {additionalGroupsText:groups.filter((_,i) => i!==groupIndex)})}>Удалить группу</Button>
        </div>)}
        <Button variant="outline" size="sm" disabled={groups.length>=10}
          onClick={() => updateRule(rule.id, {additionalGroupsText:[...groups,""]})}>Добавить группу условий</Button>
        <label className="block space-y-2"><span>Исключающие слова и фразы</span>
          <Textarea rows={2} value={rule.excludedTermsText ?? ""} onChange={event => updateRule(rule.id, {excludedTermsText:event.target.value})}/>
        </label>
      </CardContent></Card>;
      })}
      <div className="flex flex-wrap gap-3"><Button variant="outline" disabled={draft.rules.length>=50} onClick={()=>edit({...draft,rules:[...draft.rules,{id:crypto.randomUUID(),name:"Новое правило",target:"installation",enabled:true,termsText:"",search:{action:"answer",sources:["installation","instruction"],bindProduct:false}}]})}>Добавить правило</Button>
        <Button variant="outline" onClick={()=>edit({...toDraft(defaultQueryRouting),competitorBrandsText:draft.competitorBrandsText,aliases:draft.aliases})}>Вернуть стандартные правила</Button></div>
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
        if(result && "search" in result && result.search) {
          const search=result.search;
          const sources=search.sources.map(source => documentSourceLabels[source]).join(", ");
          const action=search.action==="file" ? "Найти файл для скачивания" : "Ответить по тексту документов";
          setPreviewText(`**Правило «${result.ruleName}»** · совпало «${result.term}»\n\n${action}. Источники — ${sources}.${search.action==="answer" && search.bindProduct ? " Поиск ограничен документами выбранного товара." : ""}`);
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
