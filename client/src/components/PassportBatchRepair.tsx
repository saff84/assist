import { useEffect, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";

const jobStorageKey = "assist.passportBatchJob";

export function PassportBatchRepair({selected, visibleIds, onSelectVisible, onClear, showSelection}: {
  selected: number[];
  visibleIds: number[];
  onSelectVisible: () => void;
  onClear: () => void;
  showSelection: boolean;
}) {
  const [jobId, setJobId] = useState<string | undefined>(() => sessionStorage.getItem(jobStorageKey) ?? undefined);
  const utils = trpc.useUtils();
  const status = trpc.document.getPassportRepairStatus.useQuery({jobId:jobId ?? ""}, {
    enabled:Boolean(jobId),
    refetchInterval:query => query.state.data && query.state.data.state !== "running" ? false : 1500,
  });
  const start = trpc.document.repairPassportBatch.useMutation({
    onSuccess:result => {
      sessionStorage.setItem(jobStorageKey, result.jobId);
      setJobId(result.jobId);
    },
    onError:error => toast.error(error.message),
  });
  const job = status.data;
  const finished = job && job.state !== "running";
  useEffect(() => {
    if (!finished) return;
    void utils.document.listDocuments.invalidate();
    void utils.document.getKnowledgeSyncSourceDocuments.invalidate();
  }, [finished, utils]);
  if (!showSelection && !jobId) return null;
  const busy = start.isPending || (Boolean(jobId) && !finished);
  return <section className="space-y-3 rounded-md border p-4" aria-label="Обновление паспортов">
    {showSelection && <div className="flex flex-wrap items-center gap-3">
      <span className="text-sm">Выбрано паспортов: {selected.length}</span>
      <Button size="sm" variant="outline" disabled={!visibleIds.length || busy} onClick={onSelectVisible}>Выбрать видимые</Button>
      <Button size="sm" variant="outline" disabled={!selected.length || busy} onClick={onClear}>Снять выбор</Button>
      <Button size="sm" disabled={busy || !selected.length || selected.length > 500} onClick={() => start.mutate({ids:selected})}>
        Обновить MD и чанки выбранных
      </Button>
      {selected.length > 500 && <span className="text-sm text-destructive">За один запуск можно обработать до 500 паспортов.</span>}
    </div>}
    {jobId && <div className="space-y-2" aria-live="polite">
      {job?.total ? <>
        <p className="text-sm font-medium">Завершено {job.processed ?? 0} из {job.total} · Успешно {job.succeeded ?? 0} · Ошибок {job.errors?.length ?? 0}</p>
        <Progress aria-label="Общий прогресс обновления паспортов" value={100 * (job.processed ?? 0) / job.total}/>
        {job.current ? <p className="text-sm break-words">Сейчас обрабатывается «{job.current.title}» · {job.message}</p> :
          <p className="text-sm">{job.message}</p>}
      </> : <p className="text-sm">{job?.message ?? "Загрузка статуса очереди…"}</p>}
      {status.isError && <p className="text-sm text-destructive">Не удалось получить статус. Повторяем проверку.</p>}
      {Boolean(job?.errors?.length) && <ul className="space-y-1 text-sm text-destructive">
        {job?.errors?.map(error => <li key={error.id} className="break-words">{error.title} — {error.message}</li>)}
      </ul>}
      {finished && <Button size="sm" variant="ghost" onClick={() => {
        sessionStorage.removeItem(jobStorageKey);
        setJobId(undefined);
      }}>Скрыть результат</Button>}
    </div>}
  </section>;
}
