import { InstallationDraftButton } from "@/components/InstallationDraftButton";
import { PassportRepairButton } from "@/components/PassportRepairButton";
import { PassportBatchRepair } from "@/components/PassportBatchRepair";
import { ReviewRecoveryButton } from "@/components/ReviewRecoveryButton";
import { canRecoverInstallationReview } from "@shared/documentReview";
import { useState, useRef, useEffect, useMemo } from "react";
import { trpc } from "@/lib/trpc";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Loader2, Trash2, Upload, AlertCircle, CheckCircle2, Clock, FileText, ShoppingCart, BookOpen, Eye, Tag, Grid3x3, RefreshCw, Download, Package, Wrench } from "lucide-react";
import { toast } from "sonner";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

type ProcessingType =
  | "general"
  | "instruction"
  | "catalog"
  | "catalog_single"
  | "certificate"
  | "passport"
  | "warranty_faq"
  | "installation"
  | "manual";

const awaitsReview = (doc: {status: string; docType: string | null; processingMessage?: string | null}) =>
  doc.status === "processing" && doc.docType === "installation" && Boolean(doc.processingMessage?.includes("Ожидает проверки"));

export default function DocumentsPage() {
  const [recoveringReviews, setRecoveringReviews] = useState(false);
  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [processingType, setProcessingType] = useState<ProcessingType>("general");
  const [productTitle, setProductTitle] = useState("");
  const [productSku, setProductSku] = useState("");
  const [companionPdf, setCompanionPdf] = useState<File | null>(null);
  const [certPassportTitle, setCertPassportTitle] = useState("");
  const [shouldPoll, setShouldPoll] = useState(false);
  const [search, setSearch] = useState("");
  const [activeTab, setActiveTab] = useState<string>("all");
  const [reviewOnly, setReviewOnly] = useState(false);
  const [selectedPassports, setSelectedPassports] = useState<number[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const companionInputRef = useRef<HTMLInputElement>(null);
  const [, setLocation] = useLocation();

  // Fetch documents
  const { data: documents, isLoading, refetch } = trpc.document.listDocuments.useQuery(undefined, {
    refetchInterval: shouldPoll ? 2000 : false,
  });

  const {
    data: modelStatus,
    isLoading: isModelStatusLoading,
    refetch: refetchModelStatus,
  } = trpc.system.getModelStatus.useQuery(undefined, {
    enabled: isUploadDialogOpen,
    refetchInterval: 3000,
  });

  const modelBadges = useMemo(() => {
    if (!modelStatus) return [];

    const list: Array<{
      label: string;
      variant?: "default" | "secondary" | "outline" | "destructive";
      loading?: boolean;
    }> = [];

    list.push({
      label: modelStatus.ollama.ok ? "Ollama: OK" : "Ollama: недоступно",
      variant: modelStatus.ollama.ok ? "secondary" : "destructive",
    });

    const llmReady = Boolean(modelStatus.llm?.ready);
    const llmModel = modelStatus.llm?.model ?? "—";
    list.push({
      label: `Генерация (LLM): ${llmModel} — ${llmReady ? "OK" : "загружается…"}`,
      variant: llmReady ? "outline" : "secondary",
      loading: !llmReady,
    });

    const embReady = Boolean(modelStatus.embeddings?.ready);
    const embModel = modelStatus.embeddings?.model ?? "—";
    list.push({
      label: `Эмбеддинги: ${embModel} — ${embReady ? "OK" : "загружается…"}`,
      variant: embReady ? "outline" : "secondary",
      loading: !embReady,
    });

    return list;
  }, [modelStatus]);

  useEffect(() => {
    if (!documents || documents.length === 0) {
      setShouldPoll(false);
      return;
    }
    const hasProcessing = documents.some(
      (doc) => doc.status === "processing" || (doc.processingStage && doc.processingStage !== "completed" && doc.processingStage !== "failed")
    );
    setShouldPoll(hasProcessing);
  }, [documents]);

  // Delete document mutation
  const deleteDocMutation = trpc.document.deleteDocument.useMutation({
    onSuccess: () => {
      toast.success("Document deleted successfully");
      refetch();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to delete document");
    },
  });

  // Regenerate all embeddings mutation
  const regenerateAllMutation = trpc.document.regenerateAllEmbeddings.useMutation({
    onSuccess: (result) => {
      toast.success(`✅ ${result.message}`);
      refetch();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to regenerate embeddings");
    },
  });

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files;
    if (!files || files.length === 0) return;

    const supportedFormats = [".pdf", ".xlsx", ".docx", ".md", ".markdown"];
    const selected = Array.from(files);

    if (processingType === "catalog_single") {
      const mdOnly = selected.every((f) => {
        const ext = "." + (f.name.split(".").pop() || "").toLowerCase();
        return ext === ".md" || ext === ".markdown";
      });

      // PDF/DOCX/XLSX: нужен title+sku для scaffold. MD: SKU из таблиц внутри файла.
      if (
        !mdOnly &&
        selected.length === 1 &&
        (!productTitle.trim() || !productSku.trim())
      ) {
        toast.error(
          "Для PDF/DOCX/XLSX укажите название и артикул (SKU), либо загрузите Markdown-карточку"
        );
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }

      setIsUploading(true);
      try {
        let lastId: number | null = null;
        let mdCount = 0;
        for (let i = 0; i < selected.length; i++) {
          const file = selected[i];
          const fileExt = "." + file.name.split(".").pop()?.toLowerCase();
          if (!supportedFormats.includes(fileExt)) {
            toast.error(`Пропуск ${file.name}: неподдерживаемый формат`);
            continue;
          }
          if (file.size > 100 * 1024 * 1024) {
            toast.error(`Пропуск ${file.name}: больше 100MB`);
            continue;
          }
          const isMd = fileExt === ".md" || fileExt === ".markdown";
          if (isMd) mdCount += 1;
          const baseName = file.name.replace(/\.[^.]+$/, "");
          const title =
            selected.length === 1
              ? productTitle.trim() || (isMd ? baseName : "")
              : productTitle.trim()
                ? `${productTitle.trim()} — ${baseName}`
                : baseName;
          const sku =
            selected.length === 1
              ? productSku.trim()
              : productSku.trim()
                ? `${productSku.trim()}-${i + 1}`
                : isMd
                  ? ""
                  : baseName.slice(0, 64);
          lastId = await uploadFile(file, "catalog_single", {
            title: title || undefined,
            sku: sku || undefined,
            redirect: false,
            companionPdf:
              selected.length === 1 && isMd ? companionPdf ?? undefined : undefined,
            autoCatalogMd: isMd,
          });
        }
        setIsUploadDialogOpen(false);
        setProductTitle("");
        setProductSku("");
        setCompanionPdf(null);
        if (companionInputRef.current) companionInputRef.current.value = "";
        if (fileInputRef.current) fileInputRef.current.value = "";
        await refetch();
        if (mdCount > 0 && mdCount === selected.length) {
          toast.success(
            selected.length === 1
              ? "MD-карточка товара загружена и индексируется автоматически"
              : `Загружено MD-карточек: ${selected.length} (автоиндексация)`
          );
        } else if (lastId && selected.length === 1) {
          setLocation(`/documents/${lastId}/annotate`);
        } else if (selected.length > 1) {
          toast.success(`Загружено файлов: ${selected.length}. PDF — на разметку; MD — автоиндексация.`);
        }
      } finally {
        setIsUploading(false);
      }
      return;
    }

    const file = selected[0];
    const fileExt = "." + file.name.split(".").pop()?.toLowerCase();

    if (
      processingType === "installation" &&
      fileExt !== ".md" &&
      fileExt !== ".markdown" &&
      fileExt !== ".pdf"
    ) {
      toast.error("Для темы «Монтаж и совместимость» загрузите PDF или Markdown (.md)");
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    if (!supportedFormats.includes(fileExt)) {
      toast.error(`Unsupported file format. Supported: ${supportedFormats.join(", ")}`);
      return;
    }

    if (file.size > 100 * 1024 * 1024) {
      toast.error("File size exceeds 100MB limit");
      return;
    }

    await uploadFile(file, processingType, {
      companionPdf: companionPdf ?? undefined,
      title:
        processingType === "certificate" || processingType === "passport"
          ? certPassportTitle.trim() ||
            file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ")
          : undefined,
    });
    if (processingType === "certificate" || processingType === "passport") {
      setCertPassportTitle("");
    }
  };

  const uploadFile = async (
    file: File,
    type: ProcessingType,
    opts?: {
      title?: string;
      sku?: string;
      redirect?: boolean;
      companionPdf?: File;
      autoCatalogMd?: boolean;
    }
  ): Promise<number | null> => {
    const shouldRedirect = opts?.redirect !== false;
    if (opts?.redirect !== false) {
      setIsUploading(true);
    }
    setShouldPoll(true);

    try {
      const formData = new FormData();
      formData.append("file", file);
      if (opts?.companionPdf) {
        formData.append("companionPdf", opts.companionPdf);
      }
      const isMd =
        opts?.autoCatalogMd === true ||
        /\.(md|markdown)$/i.test(file.name);
      const skipFullProcessing =
        type === "manual" ||
        type === "certificate" ||
        type === "passport" ||
        type === "warranty_faq" ||
        (type === "catalog_single" && !isMd);
      // catalog_single keeps catalog docType for RAG; manual stays general
      const actualProcessingType =
        type === "manual" ? "general" : type === "catalog_single" ? "catalog" : type;
      formData.append("processingType", actualProcessingType);
      formData.append("skipFullProcessing", skipFullProcessing.toString());
      if (opts?.title?.trim()) {
        formData.append("title", opts.title.trim());
      }
      if (opts?.sku?.trim()) {
        formData.append("sku", opts.sku.trim());
      }
      
      const response = await fetch("/api/upload/document", {
        method: "POST",
        credentials: "include",
        body: formData,
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Upload failed");
      }

      const result = await response.json();
      toast.success(result.message || "Document uploaded successfully");
      if (shouldRedirect) {
        setIsUploadDialogOpen(false);
        setCompanionPdf(null);
        if (companionInputRef.current) companionInputRef.current.value = "";
      }
      
      // Reset file input
      if (shouldRedirect && fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      
      // Refresh document list
      if (shouldRedirect) {
        refetch();
      }

      // Manual markup flows (except certificate/passport — file search by title)
      const needsAnnotate =
        skipFullProcessing &&
        type !== "certificate" &&
        type !== "passport";
      if (shouldRedirect && needsAnnotate && result?.documentId) {
        setLocation(`/documents/${result.documentId}/annotate`);
      } else if (
        shouldRedirect &&
        (type === "certificate" || type === "passport")
      ) {
        toast.success(
          "Файл готов к поиску по названию в чате (тема Сертификаты / Паспорта)"
        );
      }
      return typeof result?.documentId === "number" ? result.documentId : null;
    } catch (error) {
      console.error("Upload error:", error);
      toast.error(error instanceof Error ? error.message : "Failed to upload document");
      return null;
    } finally {
      if (shouldRedirect) {
        setIsUploading(false);
      }
    }
  };

  const handleDeleteDocument = (docId: number) => {
    if (confirm("Are you sure you want to delete this document?")) {
      deleteDocMutation.mutate({ id: docId });
    }
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case "indexed":
        return <CheckCircle2 className="w-4 h-4 text-green-500" />;
      case "processing":
        return <Clock className="w-4 h-4 text-yellow-500 animate-spin" />;
      case "failed":
        return <AlertCircle className="w-4 h-4 text-red-500" />;
      default:
        return null;
    }
  };

  const getStageLabel = (stage?: string | null) => {
    switch (stage) {
      case "queued":
        return "Ожидает обработки";
      case "parsing":
        return "Извлечение структуры";
      case "chunking":
        return "Разделение на чанки";
      case "embedding":
        return "Генерация эмбеддингов";
      case "saving":
        return "Сохранение данных";
      case "completed":
        return "Завершено";
      case "failed":
        return "Ошибка обработки";
      default:
        return "Подготовка";
    }
  };

  const docTypeMeta = useMemo(() => {
    return {
      catalog: { title: "Каталоги", icon: ShoppingCart, hint: "Номенклатура и товары" },
      instruction: { title: "Инструкции", icon: BookOpen, hint: "Руководства и инструкции" },
      installation: {
        title: "Монтаж и совместимость",
        icon: Wrench,
        hint: "Markdown: монтаж, ошибки и совместимость линеек",
      },
      passport: { title: "Паспорта", icon: FileText, hint: "Поиск файла по названию (синхронизация / загрузка)" },
      certificate: { title: "Сертификаты", icon: Eye, hint: "Поиск файла по названию (синхронизация / загрузка)" },
      warranty_faq: { title: "FAQ по гарантии", icon: Grid3x3, hint: "Вопрос–ответ по гарантийным обращениям" },
      general: { title: "Общие документы", icon: FileText, hint: "Прочие документы" },
      company: { title: "О компании", icon: BookOpen, hint: "Материалы о компании" },
    } as const;
  }, []);

  const filteredDocuments = useMemo(() => {
    const list = (documents ?? []).filter(doc => !reviewOnly || awaitsReview(doc))
      .sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((d) => {
      const hay = `${d.title ?? ""} ${d.filename ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [documents, search, reviewOnly]);
  const visiblePassportIds = filteredDocuments.filter(doc =>
    doc.docType === "passport" && doc.fileType === "pdf" && doc.status === "indexed").map(doc => doc.id);

  const errorDocuments = useMemo(() => (documents ?? []).filter(doc => doc.status === "failed"), [documents]);
  const recoverableDocuments = useMemo(() => (documents ?? []).filter(canRecoverInstallationReview), [documents]);

  const groupedDocuments = useMemo(() => {
    const map = new Map<string, typeof filteredDocuments>();
    filteredDocuments.forEach((doc) => {
      const key = (doc.docType ?? "general") as string;
      const prev = map.get(key) ?? [];
      prev.push(doc);
      map.set(key, prev);
    });

    const order = [
      "catalog",
      "instruction",
      "installation",
      "passport",
      "certificate",
      "warranty_faq",
      "general",
      "company",
    ];

    return order.map((key) => ({
      key,
      meta: (docTypeMeta as any)[key] as (typeof docTypeMeta)[keyof typeof docTypeMeta],
      docs: map.get(key) ?? [],
      errors: (map.get(key) ?? []).filter(doc => doc.status === "failed").length,
    })).sort((a, b) => Number(b.errors > 0) - Number(a.errors > 0));
  }, [docTypeMeta, filteredDocuments]);

  const overallStats = useMemo(() => {
    const list = documents ?? [];
    let indexed = 0;
    let processing = 0;
    let awaitingReview = 0;
    let failed = 0;
    let chunks = 0;
    list.forEach((d) => {
      if (d.status === "indexed") indexed += 1;
      else if (awaitsReview(d)) awaitingReview += 1;
      else if (d.status === "processing") processing += 1;
      else if (d.status === "failed") failed += 1;
      chunks += Number(d.chunksCount ?? 0);
    });
    return { total: list.length, indexed, processing, awaitingReview, failed, chunks };
  }, [documents]);

  const tabItems = useMemo(() => {
    const counts: Record<string, number> = {};
    groupedDocuments.forEach((g) => {
      counts[g.key] = g.docs.length;
    });

    return [
      { value: "all", label: "Все", count: filteredDocuments.length },
      { value: "passport", label: "Паспорта", count: counts.passport ?? 0 },
      { value: "certificate", label: "Сертификаты", count: counts.certificate ?? 0 },
      { value: "warranty_faq", label: "FAQ гарантия", count: counts.warranty_faq ?? 0 },
      { value: "catalog", label: "Каталоги", count: counts.catalog ?? 0 },
      { value: "instruction", label: "Инструкции", count: counts.instruction ?? 0 },
      { value: "installation", label: "Монтаж", count: counts.installation ?? 0 },
      { value: "general", label: "Общие", count: counts.general ?? 0 },
      { value: "company", label: "О компании", count: counts.company ?? 0 },
    ].filter((t) => t.value === "all" || t.count > 0).map(tab => ({
      ...tab, errors: tab.value === "all" ? filteredDocuments.filter(doc => doc.status === "failed").length
        : groupedDocuments.find(group => group.key === tab.value)?.errors ?? 0,
    }));
  }, [filteredDocuments.length, groupedDocuments]);

  const renderDocumentCard = (doc: any) => {
    const displayTitle = (doc.title && String(doc.title).trim()) || doc.filename;
    const showFilename = displayTitle !== doc.filename;
    const canUseDoc = doc.status === "indexed";
    const review = doc.documentMetadata?.customFields?.installationReview;
    const awaitingReview = awaitsReview(doc);
    const statusLabel = awaitingReview
      ? "Ожидает проверки"
      : doc.status === "indexed"
        ? ((doc.docType === "passport" || doc.docType === "certificate") && !doc.chunksCount ? "Файл сохранён" : "Проиндексирован")
        : doc.status === "failed" ? "Ошибка обработки" : "В обработке";
    const fileSize = doc.fileSize < 1024 * 1024
      ? `${Math.max(1, Math.round(doc.fileSize / 1024))} КБ`
      : `${(doc.fileSize / 1024 / 1024).toFixed(2)} МБ`;

    return (
      <Card id={`document-${doc.id}`} key={doc.id} className={cn("min-w-0 overflow-hidden scroll-mt-6", doc.status === "failed" && "border-destructive/60")}>
        <CardHeader className="p-4 pb-3">
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {getStatusIcon(doc.status)}
              <span>{statusLabel}</span>
              {doc.docType === "passport" && doc.fileType === "pdf" && canUseDoc &&
                <input type="checkbox" className="ml-auto size-4" checked={selectedPassports.includes(doc.id)}
                  aria-label={`Выбрать паспорт «${displayTitle}» для обновления`}
                  onChange={event => {
                    const checked = event.target.checked;
                    setSelectedPassports(ids => checked ? [...ids, doc.id] : ids.filter(id => id !== doc.id));
                  }}/>}
            </div>
            <div className="min-w-0 space-y-1">
              <CardTitle className="text-base font-semibold leading-6 [overflow-wrap:anywhere]" title={displayTitle}>
                {displayTitle}
              </CardTitle>
              {showFilename && (
                <CardDescription className="text-xs leading-5 [overflow-wrap:anywhere]" title={doc.filename}>
                  {doc.filename}
                </CardDescription>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t pt-3">
              {((doc.docType === "passport" && doc.fileType === "pdf") ||
                (doc.docType === "installation" && doc.fileType === "md" && (doc.downloadFilename || /^passport-\d+\.md$/.test(doc.filename)))) &&
                <PassportRepairButton id={doc.id} />}
              {doc.docType === "installation" && doc.fileType === "md" && <InstallationDraftButton id={doc.id} />}
              {doc.docType === "passport" && doc.fileType === "pdf" && <InstallationDraftButton id={doc.id} passport />}
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8"
                onClick={() =>
                  window.open(`/api/documents/${doc.id}/file?download=1`, "_blank")
                }
                title="Скачать файл"
                aria-label="Скачать файл"
              >
                <Download className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8"
                onClick={() => setLocation(`/documents/${doc.id}/annotate`)}
                title="Разметка"
                aria-label="Разметка"
                disabled={!canUseDoc}
              >
                <Tag className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8"
                onClick={() => setLocation(`/documents/${doc.id}/visualize`)}
                title="Визуализация"
                aria-label="Визуализация"
                disabled={!canUseDoc}
              >
                <Grid3x3 className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setLocation(`/documents/${doc.id}`)}
                title="Детали"
                aria-label="Детали документа"
              >
                <Eye className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-destructive hover:text-destructive"
                onClick={() => handleDeleteDocument(doc.id)}
                disabled={deleteDocMutation.isPending}
                title="Удалить"
                aria-label="Удалить документ"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="px-4 pt-0 pb-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="text-[11px]">
              {doc.fileType.toUpperCase()}
            </Badge>
            <Badge variant="outline" className="text-[11px]">
              {fileSize}
            </Badge>
            <Badge variant="outline" className="text-[11px]">
              Чанков: {doc.chunksCount}
            </Badge>
            {doc.pages ? (
              <Badge variant="outline" className="text-[11px]">
                Страниц: {doc.pages}
              </Badge>
            ) : null}
            {review && <Badge variant="outline" className="text-[11px]">
              {doc.status !== "indexed" ? "Проверенная копия сохранена" : review.kind === "manual" ? "Проверено вручную" : review.kind === "recovered" ? "Индекс восстановлен" : review.kind === "repair" ? "Обновлено из PDF" : "Ранее проиндексирован"}
            </Badge>}
          </div>

          {awaitingReview && (
            <div className="mt-3 space-y-1 text-sm">
              <Badge variant="outline">Ожидает ручной проверки</Badge>
              <p className="text-xs text-muted-foreground">
                Markdown подготовлен. Нажмите «Проверить MD», сверьте полноту текста
                и таблиц с PDF, затем сохраните и запустите индексацию.
              </p>
            </div>
          )}
          {doc.status === "processing" && !awaitingReview && (
            <div className="mt-3 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="truncate">
                  {doc.processingMessage ||
                    getStageLabel(doc.processingStage) ||
                    "Обработка"}
                </span>
                <span className="shrink-0">
                  {Math.round(doc.processingProgress ?? 0)}%
                </span>
              </div>
              <Progress value={doc.processingProgress ?? 0} className="h-1.5" />
            </div>
          )}

          {(doc.status === "failed" && doc.processingMessage && doc.processingMessage !== doc.errorMessage) ? (
            <div className="mt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {doc.processingMessage}
            </div>
          ) : null}

          {doc.errorMessage ? (
            <div className="mt-2 whitespace-pre-wrap text-xs text-destructive [overflow-wrap:anywhere]">
              {doc.errorMessage}
            </div>
          ) : null}

          <div className="mt-2 text-[11px] text-muted-foreground">
            Загружен: {new Date(doc.uploadedAt).toLocaleString()}
          </div>
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold">Documents</h1>
          <p className="text-muted-foreground">Manage your knowledge base documents</p>
        </div>
        <div className="flex gap-2 flex-wrap justify-end">
          <Button
            onClick={() => setLocation("/knowledge-sync")}
            variant="outline"
            className="gap-2"
            title="Страницы парсинга сертификатов и паспортов"
          >
            <Download className="w-4 h-4" />
            Синхронизация с сайта
          </Button>
          <Button 
            onClick={() => regenerateAllMutation.mutate()} 
            disabled={regenerateAllMutation.isPending}
            variant="outline"
            className="gap-2"
          >
            {regenerateAllMutation.isPending ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Генерация эмбеддингов...
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4" />
                Перестроить индексы (AI)
              </>
            )}
          </Button>
          <Button onClick={() => setIsUploadDialogOpen(true)} className="gap-2">
            <Upload className="w-4 h-4" />
            Upload Document
          </Button>
        </div>
      </div>

      {/* Upload Dialog */}
      <Dialog open={isUploadDialogOpen} onOpenChange={setIsUploadDialogOpen}>
        <DialogContent className="max-w-5xl max-h-[85vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>Upload Document</DialogTitle>
            <DialogDescription>
              Upload a PDF, Excel, or Word document to add to your knowledge base
            </DialogDescription>
          </DialogHeader>

          {/* Models status */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground font-medium">Модели:</span>
            {isModelStatusLoading && (
              <Badge variant="secondary" className="gap-1">
                <Loader2 className="h-3 w-3 animate-spin" />
                Проверка…
              </Badge>
            )}
            {!isModelStatusLoading &&
              modelBadges.map((b) => (
                <Badge key={b.label} variant={b.variant ?? "outline"} className={b.loading ? "gap-1" : undefined}>
                  {b.loading && <Loader2 className="h-3 w-3 animate-spin" />}
                  {b.label}
                </Badge>
              ))}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              onClick={() => refetchModelStatus()}
              title="Обновить статус моделей"
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>

          {/* Important instructions (collapsed style) */}
          <details className="rounded-lg border bg-blue-50/60 dark:bg-blue-950/20 border-blue-200 dark:border-blue-800 p-3">
            <summary className="cursor-pointer text-sm font-semibold text-blue-900 dark:text-blue-100">
              ⚠️ Важно: проверьте PDF на текстовый слой
            </summary>
            <div className="mt-2 text-sm text-blue-800 dark:text-blue-200">
              <ul className="space-y-1 list-disc list-inside">
                <li>
                  Откройте PDF в Adobe Reader и попробуйте выделить текст мышкой.
                </li>
                <li>
                  Если текст не выделяется — это скан без текстового слоя (нужен OCR).
                </li>
              </ul>
            </div>
          </details>

          <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
            {/* Processing type - horizontal */}
            <div className="space-y-2">
              <Label className="text-sm font-semibold">Тип обработки</Label>
              <div className="flex flex-wrap gap-2">
                {[
                  { value: "general" as const, label: "Общий", icon: FileText, group: "Авто" },
                  { value: "instruction" as const, label: "Инструкция", icon: BookOpen, group: "Авто" },
                  {
                    value: "installation" as const,
                    label: "Монтаж и совместимость",
                    icon: Wrench,
                    group: "MD",
                  },
                  { value: "catalog" as const, label: "Каталог", icon: ShoppingCart, group: "Авто" },
                  { value: "catalog_single" as const, label: "1 товар", icon: Package, group: "Ручной" },
                  { value: "certificate" as const, label: "Сертификат", icon: Eye, group: "Файл" },
                  { value: "passport" as const, label: "Паспорт", icon: FileText, group: "Файл" },
                  { value: "warranty_faq" as const, label: "FAQ гарантия", icon: Grid3x3, group: "Ручной" },
                  { value: "manual" as const, label: "Ручной", icon: Tag, group: "Ручной" },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const selected = processingType === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setProcessingType(opt.value)}
                      className={cn(
                        "inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted/60",
                        selected && "border-primary bg-primary/5",
                        opt.value === "manual" && "border-green-200 bg-green-50/50 dark:border-green-800 dark:bg-green-950/20"
                      )}
                      title={opt.group}
                    >
                      <Icon className={cn("h-4 w-4", opt.value === "manual" && "text-green-600 dark:text-green-400")} />
                      <span className="font-medium">{opt.label}</span>
                      <Badge variant="outline" className="ml-1 text-[10px] px-1.5 py-0">
                        {opt.group}
                      </Badge>
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                «Каталог» — авторазбор большого PDF/MD. «1 товар» — карточка товара (группа SKU):
                PDF → ручная разметка; MD → SKU и характеристики из строк таблиц с колонкой «Артикул».
                Сертификаты/паспорта — поиск файла по названию (синхронизация с sanext.ru или ручная загрузка).
              </p>
              {(processingType === "certificate" || processingType === "passport") && (
                <div className="space-y-1.5 pt-1">
                  <Label htmlFor="cert-passport-title">Название для поиска</Label>
                  <Input
                    id="cert-passport-title"
                    value={certPassportTitle}
                    onChange={(e) => setCertPassportTitle(e.target.value)}
                    placeholder={
                      processingType === "passport"
                        ? "Напр. Паспорт труба SANEXT Стабил"
                        : "Напр. Сертификат соответствия…"
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    По этому названию ассистент найдёт файл в чате. Если пусто — возьмём имя файла.
                    Разметка не нужна. Настройка страниц и синхронизация — в разделе «Синхронизация».
                  </p>
                </div>
              )}
              {processingType === "catalog_single" && (
                <div className="grid gap-3 sm:grid-cols-2 pt-1">
                  <div className="space-y-1.5">
                    <Label htmlFor="product-title">Название товара</Label>
                    <Input
                      id="product-title"
                      value={productTitle}
                      onChange={(e) => setProductTitle(e.target.value)}
                      placeholder="Напр. Труба SANEXT PE-Xa 16"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="product-sku">Артикул (SKU)</Label>
                    <Input
                      id="product-sku"
                      value={productSku}
                      onChange={(e) => setProductSku(e.target.value)}
                      placeholder="Для PDF: один SKU; для MD — опционально"
                    />
                  </div>
                  <p className="sm:col-span-2 text-xs text-muted-foreground">
                    <strong>PDF/DOCX:</strong> укажите название и SKU → ручная разметка таблиц.
                    <br />
                    <strong>Markdown:</strong> название/SKU в форме необязательны, если они есть в файле.
                    Можно приложить PDF для скачивания пользователю.
                  </p>
                </div>
              )}
              {(processingType === "catalog_single" || processingType === "catalog") && (
                <details className="rounded-lg border bg-muted/40 p-3 text-sm">
                  <summary className="cursor-pointer font-medium select-none">
                    Правила разметки Markdown для товаров
                  </summary>
                  <div className="mt-3 space-y-3 text-xs text-muted-foreground leading-relaxed">
                    <p>
                      <strong className="text-foreground">Один файл = один товар</strong> (линейка).
                      Все артикулы и их техданные берутся{" "}
                      <strong className="text-foreground">из строк таблиц</strong>, где первая
                      (или явная) колонка — <code>Артикул</code>. Отдельные заголовки{" "}
                      <code>### 1181</code> на каждый SKU <em>не нужны</em> — в таблице может
                      быть десятки артикулов.
                    </p>
                    <ul className="list-disc list-inside space-y-1.5">
                      <li>
                        <strong className="text-foreground"># Заголовок</strong> — название
                        линейки (product group), например «Труба SANEXT Универсальные».
                      </li>
                      <li>
                        <strong className="text-foreground">## Номенклатура …</strong> — таблица
                        со столбцом <code>Артикул</code> и колонками характеристик{" "}
                        <em>этой строки</em> (наименование, диаметр, толщина стенки, длина бухты
                        и т.д.). Одна строка = один SKU; одинаковое наименование при разной
                        длине бухты — разные артикулы.
                      </li>
                      <li>
                        <strong className="text-foreground">## Размеры бухт …</strong> (и любые
                        другие таблицы по SKU) — снова колонка <code>Артикул</code> + параметры
                        бухты/габариты/вес. Система сопоставит значения с тем же артикулом из
                        номенклатуры.
                      </li>
                      <li>
                        <strong className="text-foreground">## Характеристики</strong> — только
                        общие для всей линейки параметры: таблица{" "}
                        <code>Параметр | Значение</code>{" "}
                        <em>без</em> колонки Артикул (материал, макс. температура и т.п.).
                      </li>
                      <li>
                        В каждой таблице «по артикулам» колонка <code>Артикул</code> обязательна;
                        значения в строке относятся только к этому артикулу.
                      </li>
                      <li>
                        Не смешивайте в одной таблице строки{" "}
                        <code>Параметр | Значение</code> и строки номенклатуры с артикулами.
                      </li>
                      <li>
                        Таблицы — GFM: строка заголовков +{" "}
                        <code className="text-[11px]">| --- | --- |</code>.
                      </li>
                    </ul>
                    <div>
                      <p className="font-medium text-foreground mb-1">
                        Пример (как в каталоге):
                      </p>
                      <pre className="max-h-64 overflow-auto rounded-md bg-background border p-2 text-[11px] leading-snug whitespace-pre-wrap text-foreground/90">{`# Труба SANEXT «Универсальные»

## Описание
Краткое описание линейки.

## Номенклатура труб SANEXT «Универсальные»
| Артикул | Наименование | Диаметр наружный, мм | Толщина стенки, мм | Длина бухты, м |
| --- | --- | --- | --- | --- |
| 1181 | 16×2,2 | 16 | 2,2 | 100 |
| 1182 | 16×2,2 | 16 | 2,2 | 200 |
| 1281 | 20×2,8 | 20 | 2,8 | 100 |
| 1282 | 20×2,8 | 20 | 2,8 | 200 |

## Размер бухт труб SANEXT «Универсальные»
| Артикул | Диаметр трубы d, мм | Толщина стенки s, мм | Длина бухты, м | Внутренний диаметр бухты a, мм | Высота бухты b, мм | Внешний диаметр бухты c, мм | Вес бухты, кг |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1181 | 16 | 2,2 | 100 | 310 | 165 | 550 | 10,3 |
| 1182 | 16 | 2,2 | 200 | 330 | 300 | 550 | 20,6 |
| 1281 | 20 | 2,8 | 100 | 300 | 230 | 550 | 15,5 |
| 1282 | 20 | 2,8 | 200 | 330 | 210 | 780 | 30,6 |

## Характеристики
| Параметр | Значение |
| --- | --- |
| Материал | PE-Xa / EVOH |
| Макс. температура | 95 °C |
`}</pre>
                    </div>
                  </div>
                </details>
              )}
              {processingType === "installation" && (
                <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-3">
                  <p className="font-medium">
                    Как оформить Markdown «Монтаж и совместимость оборудования»
                  </p>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Загрузите PDF паспорта или готовый Markdown. PDF будет преобразован в MD:
                    через «Проверить MD» вручную сверьте все страницы, конец документа и
                    таблицы с оригиналом. При обрывах или пропусках нужна повторная обработка.
                    После проверки нажмите «Сохранить и индексировать».
                    Оригинал PDF сохраняется. Сканы без текста требуют OCR.
                  </p>
                  <ul className="list-disc list-inside space-y-1.5 text-xs text-muted-foreground leading-relaxed">
                    <li>
                      <strong className="text-foreground"># Заголовок</strong> — название документа.
                    </li>
                    <li>
                      Короткое введение: откуда сведения, на какое издание опираться и что сверять
                      с паспортом изделия.
                    </li>
                    <li>
                      <strong className="text-foreground">## Содержание</strong> — нумерованный
                      список крупных тем.
                    </li>
                    <li>
                      <strong className="text-foreground">## 1. Раздел</strong> — оборудование или
                      этап (трубы, тёплый пол, коллекторы и т.д.).
                    </li>
                    <li>
                      <strong className="text-foreground">### Подраздел</strong> — одна тема поиска:
                      совместимость линейки, порядок сборки, ошибка монтажа.
                    </li>
                    <li>
                      Таблицы совместимости — GFM: строка заголовков и{" "}
                      <code>| --- | --- |</code>. Например колонки «Линейка», «Назначение»,
                      «Барьер», «Соединения» или «Артикул», «Изделие».
                    </li>
                    <li>
                      В тексте подраздела выделяйте{" "}
                      <strong className="text-foreground">Чего следует избегать</strong>,{" "}
                      <strong className="text-foreground">Проверка</strong>,{" "}
                      <strong className="text-foreground">Ошибка монтажа</strong> и{" "}
                      <strong className="text-foreground">Источник</strong> (пособие, страницы).
                    </li>
                    <li>Шаги сборки — нумерованный список. Ограничения не переносите на другие линейки.</li>
                  </ul>
                  <pre className="max-h-52 overflow-auto rounded-md bg-background border p-2 text-[11px] leading-snug whitespace-pre-wrap text-foreground/90">{`# SANEXT: монтаж и совместимость

Кратко: на каком пособии основан файл.

## Содержание

1. Трубы и соединения

## 1. Трубы и соединения

### Назначение труб и совместимость соединений

| Линейка | Назначение | Соединения |
| --- | --- | --- |
| «Универсальная» | Отопление, водоснабжение | Надвижная гильза; SANEXT Lite |
| «Стабил» | Отопление, водоснабжение | Надвижная гильза; Lite не совместим |

**Чего следует избегать:** выбирать фитинг только по диаметру.
**Проверка:** маркировка трубы, фитинга и гильзы.
**Источник:** SANEXT S.3.0 (2023), с. 7.
`}</pre>
                </div>
              )}
              {processingType === "instruction" && (
                <details className="rounded-lg border bg-muted/40 p-3 text-sm">
                  <summary className="cursor-pointer font-medium select-none">
                    Правила разметки Markdown для инструкций
                  </summary>
                  <ul className="mt-3 list-disc list-inside space-y-1 text-xs text-muted-foreground">
                    <li>
                      Иерархия заголовков <code>#</code> / <code>##</code> / <code>###</code> —
                      разделы для поиска.
                    </li>
                    <li>Таблицы — только GFM (<code>| колонка |</code> + разделитель ---).</li>
                    <li>
                      Опционально приложите PDF для скачивания (знание берётся из MD).
                    </li>
                  </ul>
                </details>
              )}
            </div>

            {/* Upload area */}
            <div className="space-y-3">
              <div
                className="border-2 border-dashed rounded-lg p-5 text-center cursor-pointer hover:bg-muted/50 transition"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="w-7 h-7 mx-auto mb-2 text-muted-foreground" />
                <p className="font-medium">
                  {processingType === "catalog_single" ? "Выбрать файл(ы)" : "Выбрать файл"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {processingType === "installation"
                    ? "PDF / Markdown (.md) • до 100MB"
                    : "PDF / Excel / Word / Markdown • до 100MB"}
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  onChange={handleFileSelect}
                  accept={
                    processingType === "installation"
                      ? ".pdf,.md,.markdown"
                      : ".pdf,.xlsx,.docx,.md,.markdown"
                  }
                  multiple={processingType === "catalog_single"}
                  className="hidden"
                />
              </div>

              {(processingType === "instruction" ||
                processingType === "installation" ||
                processingType === "general" ||
                processingType === "catalog_single" ||
                processingType === "catalog") && (
                <div className="space-y-2 rounded-lg border p-3 bg-muted/30">
                  <Label htmlFor="companion-pdf">PDF для скачивания пользователем (опционально)</Label>
                  <p className="text-xs text-muted-foreground">
                    Для Markdown: знание из .md, в чате можно отдать PDF-файл товара/инструкции.
                  </p>
                  <Input
                    id="companion-pdf"
                    ref={companionInputRef}
                    type="file"
                    accept=".pdf"
                    onChange={(e) => setCompanionPdf(e.target.files?.[0] ?? null)}
                  />
                  {companionPdf && (
                    <p className="text-xs text-muted-foreground truncate">Выбран: {companionPdf.name}</p>
                  )}
                </div>
              )}

              <Button onClick={() => fileInputRef.current?.click()} disabled={isUploading} className="w-full">
                {isUploading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Uploading...
                  </>
                ) : (
                  "Select File"
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Documents List */}
      <div className="space-y-4">
        <Card>
          <CardContent className="pt-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">Всего: {overallStats.total}</Badge>
                <Badge variant="outline">Проиндексировано: {overallStats.indexed}</Badge>
                <Badge variant="outline">В обработке: {overallStats.processing}</Badge>
                <button type="button" aria-pressed={reviewOnly} onClick={() => {
                  setReviewOnly(!reviewOnly);
                  setActiveTab("all");
                  setSearch("");
                }}>
                  <Badge variant={reviewOnly ? "default" : "outline"}>Ожидают проверки: {overallStats.awaitingReview}</Badge>
                </button>
                <button type="button" onClick={() => document.getElementById("document-errors")?.scrollIntoView({ behavior: "smooth", block: "start" })} aria-label="Показать документы с ошибками">
                <Badge variant={overallStats.failed > 0 ? "destructive" : "outline"}>
                  Ошибки: {overallStats.failed}
                </Badge>
                </button>
                <Badge variant="outline">Чанков: {overallStats.chunks}</Badge>
              </div>
              <div className="flex gap-2">
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск по названию/файлу…"
                  className="h-9 w-full lg:w-80 rounded-md border bg-background px-3 text-sm"
                />
                <Button variant="outline" className="gap-2" onClick={() => refetch()}>
                  <RefreshCw className="w-4 h-4" />
                  Обновить
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {!reviewOnly && errorDocuments.length > 0 && (
          <Card id="document-errors" className="border-destructive/60 scroll-mt-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-lg"><AlertCircle className="h-5 w-5 text-destructive" />Ошибки документов: {errorDocuments.length}</CardTitle>
              <CardDescription>Проблемы из всех разделов. Документы с ошибками также показаны первыми в своих вкладках.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {errorDocuments.map(doc => {
                const section = (docTypeMeta as any)[doc.docType ?? "general"]?.title ?? "Общие документы";
                return <div key={doc.id} className="rounded-md border p-3 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1"><p className="font-medium [overflow-wrap:anywhere]">{doc.title || doc.filename}</p><Badge variant="destructive">{section}</Badge></div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" onClick={() => setLocation(`/documents/${doc.id}`)}>Открыть документ</Button>
                      <Button size="sm" variant="outline" onClick={() => {
                        setSearch(""); setReviewOnly(false); setActiveTab(doc.docType ?? "general");
                        requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(`document-${doc.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" })));
                      }}>Показать в разделе</Button>
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap text-sm text-destructive [overflow-wrap:anywhere]">{doc.errorMessage || doc.processingMessage || "Обработка документа завершилась ошибкой"}</p>
                </div>;
              })}
            </CardContent>
          </Card>
        )}

        {!reviewOnly && (recoverableDocuments.length > 0 || recoveringReviews) && (
          <Card className="border-amber-500/50">
            <CardHeader className="pb-3"><CardTitle className="text-lg">Ранее проверенные документы: {recoverableDocuments.length}</CardTitle>
              <CardDescription>У этих документов сохранена проверенная версия или сведения о прежней индексации. Можно восстановить индекс без повторной ручной проверки каждого файла.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">Восстановление использует сохранённую проверенную версию, если она есть, иначе — текущий MD. Ручные правки, уже перезаписанные старой синхронизацией, можно вернуть только из резервной копии.</p>
              <ReviewRecoveryButton ids={recoverableDocuments.map(doc => doc.id)} onBusyChange={setRecoveringReviews} />
            </CardContent>
          </Card>
        )}

        <PassportBatchRepair selected={selectedPassports} visibleIds={visiblePassportIds}
          showSelection={!reviewOnly && (activeTab === "all" || activeTab === "passport") && Boolean(visiblePassportIds.length || selectedPassports.length)}
          onSelectVisible={() => setSelectedPassports(ids => [...new Set([...ids, ...visiblePassportIds])])}
          onClear={() => setSelectedPassports([])}/>

        {reviewOnly && <div className="flex items-center gap-3 text-sm">
          <span>{overallStats.awaitingReview ? "Показаны документы, ожидающие проверки" : "Нет документов, ожидающих проверки"}</span>
          <Button size="sm" variant="ghost" onClick={() => setReviewOnly(false)}>Показать все документы</Button>
        </div>}

        {isLoading ? (
          <Card>
            <CardContent className="pt-6">
              <div className="flex justify-center items-center h-32">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
              </div>
            </CardContent>
          </Card>
        ) : filteredDocuments && filteredDocuments.length > 0 ? (
          <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
            <TabsList className="flex flex-wrap h-auto justify-start">
              {tabItems.map((t) => (
                <TabsTrigger key={t.value} value={t.value} className="gap-2">
                  <span>{t.label}</span>
                  <Badge variant="secondary" className="h-5 px-2 text-[11px]">
                    {t.count}
                  </Badge>
                  {t.errors > 0 && <Badge variant="destructive" className="h-5 px-2 text-[11px]">Ошибок: {t.errors}</Badge>}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="all" className="space-y-8">
              {groupedDocuments
                .filter((g) => g.docs.length > 0)
                .map((group) => {
                  const Icon = group.meta.icon;
                  return (
                    <div key={group.key} className="space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex items-center gap-3">
                          <div className="rounded-md bg-primary/10 p-2">
                            <Icon className="h-5 w-5 text-primary" />
                          </div>
                          <div>
                            <div className="text-base font-semibold">{group.meta.title}</div>
                            <div className="text-xs text-muted-foreground">{group.meta.hint}</div>
                          </div>
                        </div>
                        <Badge variant="outline" className="text-[11px]">
                          Документов: {group.docs.length}
                          {group.errors > 0 && <span className="ml-2 text-destructive">Ошибок: {group.errors}</span>}
                        </Badge>
                      </div>

                      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,340px),1fr))] gap-4">
                        {group.docs.map(renderDocumentCard)}
                      </div>
                    </div>
                  );
                })}
            </TabsContent>

            {groupedDocuments
              .filter((g) => g.docs.length > 0)
              .map((group) => (
                <TabsContent key={group.key} value={group.key} className="space-y-3">
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,340px),1fr))] gap-4">
                    {group.docs.map(renderDocumentCard)}
                  </div>
                </TabsContent>
              ))}
          </Tabs>
        ) : documents && documents.length > 0 ? (
          <Card className="border-dashed">
            <CardContent className="pt-6">
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="p-4 bg-muted rounded-full mb-4">
                  <Upload className="w-8 h-8 text-muted-foreground" />
                </div>
                <h3 className="text-lg font-semibold mb-2">Ничего не найдено</h3>
                <p className="text-sm text-muted-foreground mb-6 max-w-md">
                  Попробуйте изменить строку поиска или очистить фильтр.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setSearch("")}
                  className="gap-2"
                >
                  Очистить поиск
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card className="border-dashed">
            <CardContent className="pt-6">
              <div className="flex flex-col items-center justify-center py-16 text-center">
                <div className="p-4 bg-muted rounded-full mb-4">
                  <Upload className="w-8 h-8 text-muted-foreground" />
                </div>
                <h3 className="text-lg font-semibold mb-2">Документы не загружены</h3>
                <p className="text-sm text-muted-foreground mb-6 max-w-md">
                  Начните работу, загрузив первый документ в базу знаний. Поддерживаются форматы PDF, Excel и Word.
                </p>
                <Button
                  onClick={() => setIsUploadDialogOpen(true)}
                  className="gap-2"
                >
                  <Upload className="w-4 h-4" />
                  Загрузить первый документ
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
