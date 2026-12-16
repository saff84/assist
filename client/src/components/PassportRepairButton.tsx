import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";

export function PassportRepairButton({ id }: { id: number }) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [resultMessage, setResultMessage] = useState<{text: string; documentId?: number; failed?: boolean} | null>(null);
  const utils = trpc.useUtils();
  const status = trpc.document.getPassportRepairStatus.useQuery(
    { jobId: jobId ?? "" },
    {
      enabled: Boolean(jobId),
      refetchInterval: jobId ? 1500 : false,
    }
  );
  const repair = trpc.document.repairPassportKnowledge.useMutation({
    onMutate: () => setResultMessage(null),
    onSuccess: result => {
      setJobId(result.jobId);
      toast.info("Запущено обновление MD и чанков из исходного PDF");
      void utils.document.listDocuments.invalidate();
    },
    onError: error => {
      toast.error(error.message);
      setResultMessage({text:error.message, failed:true});
    },
  });
  useEffect(() => {
    const result = status.data;
    if (!jobId || !result || result.state === "running") return;
    if (result.state === "done") {
      toast.success(`${result.message}. Фрагментов: ${result.chunks}`);
      setResultMessage({text:`Фрагментов в Markdown: ${result.chunks}`, documentId:result.documentId});
    } else {
      toast.error(result.message);
      setResultMessage({text:result.message, documentId:result.documentId, failed:true});
    }
    setJobId(null);
    void utils.document.listDocuments.invalidate();
    void utils.document.getKnowledgeSyncSourceDocuments.invalidate();
    if (result.documentId)
      void utils.document.getInstallationDraft.invalidate({
        id: result.documentId,
      });
  }, [jobId, status.data, utils]);
  const busy = repair.isPending || Boolean(jobId);
  return <div className="space-y-1">
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={() => repair.mutate({ id })}
      title="Заново извлечь Markdown из PDF и заменить существующие чанки. Оригинал PDF сохраняется."
    >
      <RefreshCw className={`mr-2 h-4 w-4 ${busy ? "animate-spin" : ""}`} />
      {busy
        ? status.data?.state === "running"
          ? status.data.message
          : "Обновление…"
        : "Обновить MD и чанки"}
    </Button>
    <div aria-live="polite">
      {jobId && status.isError && <p className="text-xs text-muted-foreground">Не удалось получить статус. Повторяем проверку.</p>}
      {resultMessage && <p className={`text-xs ${resultMessage.failed ? "text-destructive" : "text-muted-foreground"}`}>
        {resultMessage.text}
        {resultMessage.documentId && <>{". "}<Link className="underline" href={`/documents/${resultMessage.documentId}`}>Открыть Markdown</Link></>}
      </p>}
    </div>
  </div>;
}
