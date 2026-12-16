import fs from "fs";
import { randomUUID } from "crypto";
import * as documentDb from "./documentDb";
import {
  installationPath,
  preparePassportKnowledge,
  indexInstallationMarkdown,
  hasSamePassportSource,
} from "./installationKnowledge";
import { pdfToMarkdown } from "./pdfMarkdown";
import { canRecoverInstallationReview } from "../shared/documentReview";
import { readInstallationReview } from "./installationReviewStore";

type RepairStatus = {
  state: "running" | "done" | "failed";
  message: string;
  documentId?: number;
  chunks?: number;
  total?: number;
  processed?: number;
  restored?: number;
  succeeded?: number;
  current?: {id: number; title: string};
  errors?: Array<{ id: number; title: string; message: string }>;
};
const jobs = new Map<string, RepairStatus>();
const active = new Map<string, string>();

export function getPassportRepairStatus(jobId: string): RepairStatus {
  return (
    jobs.get(jobId) ?? {
      state: "failed",
      message:
        "Задача не найдена. Возможно, сервер перезапустился; повторите обновление.",
    }
  );
}

/** Restore only previously indexed documents, without regenerating or overwriting their MD. */
export async function startInstallationReviewRecovery(ids: number[]) {
  const selected = new Set(ids);
  const documents = (await documentDb.getAllDocuments()).filter(
    doc => selected.has(doc.id) && canRecoverInstallationReview(doc)
  );
  if (!documents.length)
    throw new Error("Нет ранее индексированных документов для восстановления");
  const keyFor = (doc: (typeof documents)[number]) =>
    /^passport-\d+\.md$/.test(doc.filename)
      ? doc.filename.replace(/\.md$/, "")
      : `installation-${doc.id}`;
  if (documents.some(doc => active.has(keyFor(doc))))
    throw new Error(
      "Один из документов уже обновляется. Дождитесь завершения."
    );
  const jobId = `review-recovery:${randomUUID()}`;
  documents.forEach(doc => active.set(keyFor(doc), jobId));
  jobs.set(jobId, {
    state: "running",
    message: "Восстановление индекса ранее проверенных документов",
    total: documents.length,
    processed: 0,
    restored: 0,
  });
  void (async () => {
    let processed = 0,
      restored = 0;
    const errors: Array<{ id: number; title: string; message: string }> = [];
    try {
      for (const original of documents) {
        try {
          const doc = await documentDb.getDocumentById(original.id);
          if (!doc || !canRecoverInstallationReview(doc)) {
            processed++;
            continue;
          }
          jobs.set(jobId, {
            state: "running",
            message: `Восстановление: ${doc.title || doc.filename}`,
            total: documents.length,
            processed,
            restored,
            errors: [...errors],
          });
          const saved = readInstallationReview(doc.id, doc.documentMetadata);
          const passportId = Number(
            /^passport-(\d+)\.md$/.exec(doc.filename)?.[1]
          );
          if (passportId) {
            const source = await documentDb.getDocumentById(passportId);
            if (
              !source ||
              !hasSamePassportSource(doc, source.contentHash) ||
              (saved?.review.sourcePdfHash &&
                saved.review.sourcePdfHash !== source.contentHash)
            ) {
              throw new Error(
                "Исходный PDF изменился после проверки. Этот документ нужно проверить повторно."
              );
            }
          }
          await indexInstallationMarkdown(doc.id, saved?.markdown, {
            reviewKind: "recovered",
          });
          restored++;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          errors.push({
            id: original.id,
            title: original.title || original.filename,
            message,
          });
          try {
            await documentDb.updateDocumentStatus(
              original.id,
              "failed",
              message
            );
          } catch (dbError) {
            console.error("[ReviewRecovery]", dbError);
          }
        }
        processed++;
      }
      jobs.set(jobId, {
        state: restored ? "done" : errors.length ? "failed" : "done",
        message: `Восстановлено: ${restored}. Ошибок: ${errors.length}.`,
        total: documents.length,
        processed,
        restored,
        errors,
      });
    } finally {
      documents.forEach(doc => {
        if (active.get(keyFor(doc)) === jobId) active.delete(keyFor(doc));
      });
    }
  })();
  return { jobId };
}

/** Explicit repair of selected documents, including replacement of published chunks. */
async function loadRepair(documentId: number) {
  const doc = await documentDb.getDocumentById(documentId);
  if (!doc) throw new Error("Документ не найден");
  const passportId =
    doc.docType === "passport" && doc.fileType === "pdf"
      ? doc.id
      : doc.docType === "installation"
        ? Number(/^passport-(\d+)\.md$/.exec(doc.filename)?.[1]) || null
        : null;
  if (
    !passportId &&
    !(
      doc.docType === "installation" &&
      doc.fileType === "md" &&
      doc.downloadFilename
    )
  ) {
    throw new Error(
      "Для обновления нужен исходный PDF паспорта или приложенный PDF документа монтажа."
    );
  }
  const source = passportId
    ? await documentDb.getDocumentById(passportId)
    : null;
  if (
    passportId &&
    (!source || source.docType !== "passport" || source.status !== "indexed")
  ) {
    throw new Error(
      "Исходный паспорт недоступен. Сначала синхронизируйте источник."
    );
  }
  const sourcePath = source
    ? installationPath(source.id, source.filename)
    : installationPath(doc.id, `download_${doc.downloadFilename}`);
  if (!fs.existsSync(sourcePath))
    throw new Error(
      "Исходный PDF отсутствует на сервере. Повторите загрузку или синхронизацию."
    );
  const documentKey = passportId
    ? `passport-${passportId}`
    : `installation-${documentId}`;
  return {doc, passportId, sourcePath, documentKey};
}

function registerRepairJob(jobId: string, status: RepairStatus) {
  // Keep a bounded history; active jobs are never evicted.
  if (jobs.size >= 100) {
    const old = Array.from(jobs).find(([, job]) => job.state !== "running");
    if (old) jobs.delete(old[0]);
  }
  jobs.set(jobId, status);
}

async function runRepair(
  {doc, passportId, sourcePath}: Awaited<ReturnType<typeof loadRepair>>,
  report: (message: string, documentId?: number) => void
) {
    let targetId: number | undefined =
      doc.docType === "installation" ? doc.id : undefined;
    let reusedMarkdown = false;
    try {
      if (passportId) {
        const prepared = await preparePassportKnowledge(passportId, { force: true });
        targetId = prepared.id;
        reusedMarkdown = prepared.reusedMarkdown ?? false;
      } else {
        await documentDb.updateDocumentStatus(doc.id, "processing");
        await documentDb.updateDocumentProgress(
          doc.id,
          "parsing",
          20,
          "Пересоздание Markdown из PDF"
        );
        const markdown = await pdfToMarkdown(
          sourcePath,
          doc.title || doc.filename
        );
        fs.writeFileSync(
          installationPath(doc.id, doc.filename),
          markdown,
          "utf8"
        );
        await documentDb.deleteDocumentChunks(doc.id);
        await documentDb.updateDocumentChunksCount(doc.id, 0);
      }
      if (!targetId) throw new Error("Не удалось определить документ Markdown");
      report("Замена чанков и поискового индекса", targetId);
      const result = await indexInstallationMarkdown(targetId, undefined, {
        onEmbeddingProgress(current, total) {
          report(`Индексация фрагмента ${current} из ${total}`, targetId);
        },
      });
      return {
        state: "done" as const,
        message: reusedMarkdown ? "Существующий Markdown переиндексирован" : "Markdown и чанки обновлены",
        documentId: targetId,
        chunks: result.chunks,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (targetId) {
        try {
          await documentDb.updateDocumentStatus(targetId, "failed", message);
        } catch (dbError) {
          console.error("[PassportRepair] Failed to save error", dbError);
        }
      }
      console.error("[PassportRepair]", doc.id, message);
      return {state: "failed" as const, message, documentId:targetId};
    }
}

export async function startPassportRepair(documentId: number) {
  const repair = await loadRepair(documentId);
  const {documentKey} = repair;
  if (active.has(documentKey)) throw new Error("Этот документ уже обновляется");
  const jobId = `${documentKey}:${randomUUID()}`;
  active.set(documentKey, jobId);
  registerRepairJob(jobId, {state:"running", message:"Пересоздание Markdown из исходного PDF"});
  void (async () => {
    try {
      jobs.set(jobId, await runRepair(repair, (message, documentId) =>
        jobs.set(jobId, {state:"running", message, documentId})));
    } finally {
      active.delete(documentKey);
    }
  })();
  return { jobId };
}

export async function startPassportBatchRepair(ids: number[]) {
  const queue = [...new Set(ids)];
  const keys = queue.map(id => `passport-${id}`);
  if (keys.some(key => active.has(key))) throw new Error("Один из выбранных паспортов уже обновляется");
  const jobId = `passport-batch:${randomUUID()}`;
  keys.forEach(key => active.set(key, jobId));
  const total = queue.length;
  registerRepairJob(jobId, {state:"running", message:"Подготовка очереди", total, processed:0, succeeded:0});
  void (async () => {
    let processed = 0;
    let succeeded = 0;
    const errors: NonNullable<RepairStatus["errors"]> = [];
    try {
      for (const id of queue) {
        const current = {id, title:`Паспорт №${id}`};
        const report = (message: string) => jobs.set(jobId, {
          state:"running", message, current:{...current}, total, processed, succeeded, errors:[...errors],
        });
        report("Подготовка паспорта");
        try {
          const repair = await loadRepair(id);
          if (repair.passportId !== id || repair.doc.docType !== "passport" || repair.doc.fileType !== "pdf")
            throw new Error("Выберите исходный PDF паспорта");
          current.title = repair.doc.title || repair.doc.filename;
          report("Подготовка Markdown");
          const result = await runRepair(repair, report);
          if (result.state === "failed") throw new Error(result.message);
          succeeded++;
        } catch (error) {
          errors.push({...current, message:error instanceof Error ? error.message : String(error)});
        }
        processed++;
      }
      jobs.set(jobId, {
        state:succeeded ? "done" : "failed", message:"Обновление завершено",
        total, processed, succeeded, errors,
      });
    } finally {
      keys.forEach(key => active.delete(key));
    }
  })();
  return { jobId };
}
