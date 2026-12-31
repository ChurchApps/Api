// publish() never throws — subscriber failures must never break the originating write.
export type InternalEventHandler = (churchId: string, event: string, payload: unknown) => Promise<void>;

// Published on the bus only; no webhook carries it. A gift that could not start a Donation trigger when it was
// saved, because it had no donor or was not paid yet, now has a donor and is complete.
export const DONATION_READY = "donation.ready";

// Published on the bus only; no webhook carries it. A recurring gift was paused in B1.
export const SUBSCRIPTION_PAUSED = "subscription.paused";

export class InternalEventBus {
  private static handlers: InternalEventHandler[] = [];

  public static subscribe(handler: InternalEventHandler): void {
    InternalEventBus.handlers.push(handler);
  }

  public static async publish(churchId: string, event: string, payload: unknown): Promise<void> {
    for (const handler of InternalEventBus.handlers) {
      try {
        await handler(churchId, event, payload);
      } catch (e) {
        console.error("InternalEventBus handler failed:", e);
      }
    }
  }
}
