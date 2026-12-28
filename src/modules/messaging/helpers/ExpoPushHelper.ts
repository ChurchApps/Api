import { ExpoPushClient, ExpoPushMessage, ExpoPushTicket } from "./ExpoPushClient.js";
import { Environment } from "../../../shared/helpers/Environment.js";

export class ExpoPushHelper {
  static async sendBulkMessages(tokens: string[], title: string, body: string) {
    const messages: ExpoPushMessage[] = [];

    for (const pushToken of tokens) {
      if (!ExpoPushClient.isPushToken(pushToken)) {
        console.error("Skipping invalid Expo push token");
        continue;
      }

      messages.push({
        to: pushToken,
        sound: "default",
        title,
        body,
        data: { title, body }
      });
    }

    if (messages.length === 0) return;

    try {
      const chunks = ExpoPushClient.chunk(messages);
      const tickets: ExpoPushTicket[] = [];

      for (const chunk of chunks) {
        try {
          const ticketChunk = await ExpoPushClient.send(chunk);
          tickets.push(...ticketChunk);
        } catch {
          console.error("Error sending push notification chunk");
        }
      }

      return tickets;
    } catch {
      console.error("Error in sendBulkMessages");
    }
  }

  // Tickets come back aligned with the input tokens (ticket[i] belongs to tokens[i]).
  static async sendBulkTypedMessages(tokens: string[], title: string, body: string, type: string, contentId: string, extra?: Record<string, unknown>): Promise<ExpoPushTicket[]> {
    const messages: ExpoPushMessage[] = [];

    for (const pushToken of tokens) {
      if (!ExpoPushClient.isPushToken(pushToken)) {
        console.error("Skipping invalid Expo push token");
        continue;
      }

      messages.push({
        to: pushToken,
        sound: "default",
        title,
        body,
        data: {
          title,
          body,
          type,
          contentId,
          url: `${Environment.membershipApi}/${type}/${contentId}`,
          ...(extra || {})
        }
      });
    }

    const ticketByToken = new Map<string, ExpoPushTicket>();
    for (const chunk of ExpoPushClient.chunk(messages)) {
      let ticketChunk: ExpoPushTicket[] = [];
      try {
        ticketChunk = await ExpoPushClient.send(chunk);
      } catch {
        console.error("Error sending typed push notification chunk");
      }
      chunk.forEach((m, i) => ticketByToken.set(m.to, ticketChunk[i] || ({ status: "error", message: "Chunk send failed" } as ExpoPushTicket)));
    }

    return tokens.map((token) => ticketByToken.get(token) || ({ status: "error", message: "Invalid Expo push token" } as ExpoPushTicket));
  }
}
