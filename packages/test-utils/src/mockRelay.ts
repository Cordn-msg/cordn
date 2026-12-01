import { matchFilters, type Filter, type NostrEvent } from "nostr-tools";
import type { RelayHandler } from "@contextvm/sdk";

type SubscriptionEntry = {
  id: number;
  filters: Filter[];
  onEvent: (event: NostrEvent) => void;
  onEose?: () => void;
  ownerId: number;
};

export class MockRelayHub {
  private readonly relayUrls: string[];
  private events: NostrEvent[] = [];
  private subscriptions = new Map<number, SubscriptionEntry>();
  private nextSubscriptionId = 1;
  private nextOwnerId = 1;
  private readonly maxPublishedEventBytes?: number;

  public constructor(
    relayUrls: string[] = ["memory://relay"],
    maxPublishedEventBytes?: number,
  ) {
    this.relayUrls = [...relayUrls];
    this.maxPublishedEventBytes = maxPublishedEventBytes;
  }

  public createRelayHandler(): MockRelayHandler {
    return new MockRelayHandler(this, this.nextOwnerId++, this.relayUrls);
  }

  public clear(): void {
    this.events = [];
    this.subscriptions.clear();
  }

  public getEvents(): NostrEvent[] {
    return [...this.events];
  }

  public publish(event: NostrEvent): void {
    const frameBytes = new TextEncoder().encode(
      JSON.stringify(["EVENT", event]),
    ).byteLength;
    if (
      this.maxPublishedEventBytes !== undefined &&
      frameBytes > this.maxPublishedEventBytes
    ) {
      throw new Error(
        `EVENT frame size ${frameBytes} exceeds relay limit ${this.maxPublishedEventBytes}`,
      );
    }

    this.events.push(event);

    for (const subscription of this.subscriptions.values()) {
      if (matchFilters(subscription.filters, event)) {
        subscription.onEvent(event);
      }
    }
  }

  public subscribe(params: {
    filters: Filter[];
    onEvent: (event: NostrEvent) => void;
    onEose?: () => void;
    ownerId: number;
  }): () => void {
    const id = this.nextSubscriptionId++;
    const entry: SubscriptionEntry = {
      id,
      filters: params.filters,
      onEvent: params.onEvent,
      onEose: params.onEose,
      ownerId: params.ownerId,
    };
    this.subscriptions.set(id, entry);

    for (const event of this.events) {
      if (matchFilters(entry.filters, event)) {
        entry.onEvent(event);
      }
    }

    entry.onEose?.();

    return (): void => {
      this.subscriptions.delete(id);
    };
  }

  public unsubscribeOwner(ownerId: number): void {
    for (const [id, subscription] of this.subscriptions.entries()) {
      if (subscription.ownerId === ownerId) {
        this.subscriptions.delete(id);
      }
    }
  }
}

export class MockRelayHandler implements RelayHandler {
  private readonly hub: MockRelayHub;
  private readonly ownerId: number;
  private readonly relayUrls: string[];

  public constructor(hub: MockRelayHub, ownerId: number, relayUrls: string[]) {
    this.hub = hub;
    this.ownerId = ownerId;
    this.relayUrls = relayUrls;
  }

  public async connect(): Promise<void> {
    // no-op
  }

  public async disconnect(_relayUrls?: string[]): Promise<void> {
    this.hub.unsubscribeOwner(this.ownerId);
  }

  public async publish(event: NostrEvent): Promise<void> {
    this.hub.publish(event);
  }

  public async subscribe(
    filters: Filter[],
    onEvent: (event: NostrEvent) => void,
    onEose?: () => void,
  ): Promise<() => void> {
    return this.hub.subscribe({
      filters,
      onEvent,
      onEose,
      ownerId: this.ownerId,
    });
  }

  public unsubscribe(): void {
    this.hub.unsubscribeOwner(this.ownerId);
  }

  public getRelayUrls(): string[] {
    return [...this.relayUrls];
  }
}
