import type { TextingSendResult } from "@churchapps/texting";
import type { Repos } from "../repositories/index.js";

export interface WhatsAppReply { from: string; text: string }
export interface WhatsAppFailure { messageId: string; error: string }

interface WebhookValue {
  messages?: { from?: string; type?: string; text?: { body?: string }; button?: { text?: string }; interactive?: { button_reply?: { title?: string } } }[];
  statuses?: { id?: string; status?: string; errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[] }[];
}

const RETRY_MS = 3000;
const TEXT_OPTED_OUT = "Opted out of text messages";

// Meta's webhook: replies from people, and what became of messages it had accepted.
export class WhatsAppHelper {
  static isWebhook(body: unknown): boolean {
    return (body as { object?: string } | null)?.object === "whatsapp_business_account";
  }

  // One post can carry many events. "from" is missing for someone who hides their number behind a username.
  static parse(body: unknown): { replies: WhatsAppReply[]; failures: WhatsAppFailure[] } {
    const entries = (body as { entry?: { changes?: { value?: WebhookValue }[] }[] })?.entry || [];
    const values = entries.flatMap((e) => e.changes || []).map((c) => c.value || {});
    return {
      replies: values.flatMap((v) => v.messages || []).filter((m) => m.from)
        .map((m) => ({ from: "+" + m.from.replace(/\D/g, ""), text: m.text?.body || m.button?.text || m.interactive?.button_reply?.title || "" })),
      failures: values.flatMap((v) => v.statuses || []).filter((s) => s.id && s.status === "failed").map((s) => {
        const e = s.errors?.[0];
        return { messageId: s.id, error: e ? `${e.code}: ${e.error_data?.details || e.message || e.title || ""}`.trim() : "Not delivered" };
      })
    };
  }

  // What a delivery-log row keeps in errorMessage. An accepted WhatsApp message keeps Meta's id there, so that a later failure finds its row.
  static note(result?: TextingSendResult): string | undefined {
    // Other providers pass on whatever their service returned as the id, which may be a number.
    const id: unknown = result?.providerMessageId;
    return result?.error ?? (typeof id === "string" && id.startsWith("wamid.") ? id : undefined);
  }

  // Turns accepted messages that Meta could not deliver into failures, and corrects the counts staff see.
  static async recordFailures(repos: Pick<Repos, "deliveryLog" | "sentText">, churchId: string, failures: WhatsAppFailure[], retryMs = RETRY_MS): Promise<number> {
    const contentIds = new Set<string>();
    let recorded = 0;
    const record = async (items: WhatsAppFailure[]) => {
      const missed: WhatsAppFailure[] = [];
      for (const f of items) {
        const row = await repos.deliveryLog.failByMessageId(churchId, f.messageId, f.error);
        if (!row) missed.push(f);
        else {
          recorded++;
          if (row.contentType === "sentText" && row.contentId) contentIds.add(row.contentId);
        }
      }
      return missed;
    };
    const missed = await record(failures);
    if (missed.length) {
      // Meta can answer before the sender has written its rows.
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      await record(missed);
    }
    for (const id of contentIds) {
      const { sent, failed, waiting } = await repos.deliveryLog.countOutcomes(churchId, "sentText", id, TEXT_OPTED_OUT);
      await repos.sentText.save({ id, churchId, recipientCount: sent + failed + waiting, successCount: sent, failCount: failed });
    }
    return recorded;
  }
}
