import { chatGreetingSchema, type ChatGreetingSettings } from "@shared/chatGreeting";
import { widgetConsentConfigSchema, type WidgetConsentConfig } from "@shared/widgetConsent";
export class WidgetConsentRequiredError extends Error {
  constructor(public readonly consent: WidgetConsentConfig) { super("CONSENT_REQUIRED"); }
}
export type WidgetDocumentType =
  | "catalog"
  | "instruction"
  | "general"
  | "certificate"
  | "passport"
  | "warranty_faq"
  | "installation"
  | "company";

export type WidgetAttachment = {
  type: "document";
  documentId: number;
  filename: string;
  title?: string | null;
  fileType: string;
  docType: WidgetDocumentType;
  previewUrl: string;
  downloadUrl: string;
};

export type WidgetTopics = {
  hasInstructions: boolean;
  hasCertificates: boolean;
  hasPassports: boolean;
  hasWarrantyFaq: boolean;
  hasInstallation: boolean;
};

export type WidgetSource = {
  documentId: number;
  filename: string;
  title?: string;
  chunkIndex: number;
  relevance: number;
  pageNumber?: number;
  sectionPath?: string | null;
};

export type WidgetSuggestedTopic =
  | "products"
  | "instructions"
  | "certificates"
  | "passports"
  | "installation"
  | "warranty";

export type WidgetChatResponse = {
  response: string;
  attachments: WidgetAttachment[];
  sources?: WidgetSource[];
  suggestedTopics?: WidgetSuggestedTopic[];
  clarificationOptions?: string[];
  mode?: "company" | "scoped";
  responseTime: number;
};

function normalizeBaseUrl(apiBaseUrl: string): string {
  return apiBaseUrl.replace(/\/+$/, "");
}

function absolutizeUrl(apiBaseUrl: string, pathOrUrl: string): string {
  const raw = (pathOrUrl || "").trim();
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = normalizeBaseUrl(apiBaseUrl);
  if (!base) return raw;
  return raw.startsWith("/") ? `${base}${raw}` : `${base}/${raw}`;
}

function withAbsoluteAttachmentUrls(
  apiBaseUrl: string,
  attachments: WidgetAttachment[] | undefined
): WidgetAttachment[] {
  return (attachments ?? []).map((a) => ({
    ...a,
    previewUrl: absolutizeUrl(apiBaseUrl, a.previewUrl),
    downloadUrl: absolutizeUrl(apiBaseUrl, a.downloadUrl),
  }));
}

export class WidgetApiClient {
  constructor(private readonly apiBaseUrl: string) {}

  private url(path: string): string {
    return `${normalizeBaseUrl(this.apiBaseUrl)}${path}`;
  }

  async getTopics(): Promise<WidgetTopics> {
    const response = await fetch(this.url("/api/widget/topics"));
    if (!response.ok) {
      throw new Error("Failed to load chat topics");
    }
    return response.json() as Promise<WidgetTopics>;
  }

  async getConsent(): Promise<WidgetConsentConfig> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(this.url("/api/widget/consent"), { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("Не удалось загрузить настройки согласия");
      return widgetConsentConfigSchema.parse(await response.json());
    } finally { clearTimeout(timeout); }
  }

  async getGreeting(signal?:AbortSignal):Promise<ChatGreetingSettings> {
    const response=await fetch(this.url("/api/widget/greeting"),{cache:"no-store",signal});
    if(!response.ok)throw new Error("Не удалось загрузить приветствие");
    return chatGreetingSchema.parse(await response.json());
  }

  async acceptConsent(sessionId: string, version: string): Promise<string> {
    const response = await fetch(this.url("/api/widget/consent/accept"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, version }), signal: AbortSignal.timeout(10_000),
    });
    const data = await response.json();
    if (response.status === 409 && data.error === "CONSENT_REQUIRED") throw new WidgetConsentRequiredError(widgetConsentConfigSchema.parse(data.consent));
    if (!response.ok || typeof data.token !== "string") throw new Error("Не удалось сохранить согласие");
    return data.token;
  }

  async askAssistant(input: {
    query: string;
    sessionId: string;
    consentToken?: string;
    forceDocumentType?: WidgetDocumentType;
  }): Promise<WidgetChatResponse> {
    const response = await fetch(this.url("/api/widget/chat"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: input.query,
        sessionId: input.sessionId,
        consentToken: input.consentToken,
        ...(input.forceDocumentType
          ? { forceDocumentType: input.forceDocumentType }
          : {}),
      }),
    });

    if (!response.ok) {
      let detail = "";
      let body: { error?: string; consent?: unknown } | undefined;
      try {
        body = await response.json();
      } catch {
        // ignore non-JSON error bodies
      }
      if (response.status === 409 && body?.error === "CONSENT_REQUIRED") {
        throw new WidgetConsentRequiredError(widgetConsentConfigSchema.parse(body.consent));
      }
      if (body?.error) detail = `: ${body.error}`;
      throw new Error(`Failed to send message (${response.status})${detail}`);
    }

    const data = (await response.json()) as WidgetChatResponse;
    return {
      ...data,
      attachments: withAbsoluteAttachmentUrls(this.apiBaseUrl, data.attachments),
    };
  }
}
