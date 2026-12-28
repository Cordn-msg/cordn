import {
  LIVE_SIGNAL_KIND_CALL,
  LIVE_SIGNAL_KIND_PRESENCE,
  LIVE_SIGNAL_KIND_TYPING,
  type LiveSignal,
} from "./liveSignal.ts";

export const LIVE_SIGNAL_PRESENCE_LEASE_MS = 90_000;
export const LIVE_SIGNAL_TYPING_LEASE_MS = 30_000;

export interface LiveSignalTimings {
  presenceLeaseMs?: number;
  typingLeaseMs?: number;
}

interface SessionState {
  member: string;
  session: string;
  presenceExpiresAt?: number;
  typingExpiresAt?: number;
  calls: Map<string, number>;
}

export interface LiveSignalMemberSnapshot {
  online: boolean;
  typing: boolean;
  calls: string[];
}

export interface LiveSignalSnapshot {
  members: Record<string, LiveSignalMemberSnapshot>;
  callParticipants: Record<string, string[]>;
}

const MAX_SEEN_IDS = 4096;
const MAX_SESSIONS_PER_MEMBER = 64;

export class LiveSignalState {
  private readonly localPubkey: string;
  private readonly presenceLeaseMs: number;
  private readonly typingLeaseMs: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly seenIds = new Set<string>();

  constructor(params: LiveSignalTimings & { localPubkey: string }) {
    this.localPubkey = params.localPubkey;
    this.presenceLeaseMs =
      params.presenceLeaseMs ?? LIVE_SIGNAL_PRESENCE_LEASE_MS;
    this.typingLeaseMs = params.typingLeaseMs ?? LIVE_SIGNAL_TYPING_LEASE_MS;
  }

  /** Applies one authenticated signal. Returns whether visible state changed. */
  apply(signal: LiveSignal, receivedAt: number): boolean {
    if (signal.envelope.pubkey === this.localPubkey) return false;
    if (this.seenIds.has(signal.envelope.id)) return false;
    this.seenIds.add(signal.envelope.id);
    if (this.seenIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }

    const key = `${signal.envelope.pubkey}:${signal.session}`;
    let session = this.sessions.get(key);
    const before = this.snapshot(receivedAt);

    if (signal.kind === LIVE_SIGNAL_KIND_PRESENCE) {
      if (signal.state === "offline") {
        if (session) {
          session.presenceExpiresAt = undefined;
          this.removeIfEmpty(key, session);
        }
      } else {
        session = session ?? this.getOrCreateSession(key, signal);
        if (!session) return false;
        session.presenceExpiresAt = receivedAt + this.presenceLeaseMs;
      }
    } else if (signal.kind === LIVE_SIGNAL_KIND_TYPING) {
      if (signal.state === "stop") {
        if (session) {
          session.typingExpiresAt = undefined;
          this.removeIfEmpty(key, session);
        }
      } else {
        session = session ?? this.getOrCreateSession(key, signal);
        if (!session) return false;
        session.typingExpiresAt = receivedAt + this.typingLeaseMs;
      }
    } else if (signal.kind === LIVE_SIGNAL_KIND_CALL) {
      if (signal.state === "leave") {
        if (session) {
          session.calls.delete(signal.call);
          this.removeIfEmpty(key, session);
        }
      } else {
        session = session ?? this.getOrCreateSession(key, signal);
        if (!session) return false;
        session.calls.set(signal.call, receivedAt + this.presenceLeaseMs);
      }
    }

    return JSON.stringify(before) !== JSON.stringify(this.snapshot(receivedAt));
  }

  expire(now: number): boolean {
    const before = this.snapshot(now);
    for (const [key, session] of this.sessions) {
      if (
        session.presenceExpiresAt !== undefined &&
        session.presenceExpiresAt <= now
      )
        session.presenceExpiresAt = undefined;
      if (
        session.typingExpiresAt !== undefined &&
        session.typingExpiresAt <= now
      )
        session.typingExpiresAt = undefined;
      for (const [callId, expiresAt] of session.calls) {
        if (expiresAt <= now) session.calls.delete(callId);
      }
      this.removeIfEmpty(key, session);
    }
    return JSON.stringify(before) !== JSON.stringify(this.snapshot(now));
  }

  nextExpiryAt(): number | undefined {
    let next: number | undefined;
    for (const session of this.sessions.values()) {
      for (const at of [
        session.presenceExpiresAt,
        session.typingExpiresAt,
        ...session.calls.values(),
      ]) {
        if (at !== undefined && (next === undefined || at < next)) next = at;
      }
    }
    return next;
  }

  snapshot(now: number): LiveSignalSnapshot {
    const members: Record<string, LiveSignalMemberSnapshot> = {};
    const calls = new Map<string, Set<string>>();

    for (const session of this.sessions.values()) {
      const online =
        session.presenceExpiresAt !== undefined &&
        session.presenceExpiresAt > now;
      const typing =
        session.typingExpiresAt !== undefined && session.typingExpiresAt > now;
      const activeCalls: string[] = [];
      for (const [callId, expiresAt] of session.calls) {
        if (expiresAt > now) activeCalls.push(callId);
      }
      if (!online && !typing && activeCalls.length === 0) continue;

      const member = members[session.member] ?? {
        online: false,
        typing: false,
        calls: [],
      };
      member.online ||= online;
      member.typing ||= typing;
      for (const callId of activeCalls) {
        if (!member.calls.includes(callId)) member.calls.push(callId);
        let participants = calls.get(callId);
        if (!participants) {
          participants = new Set();
          calls.set(callId, participants);
        }
        participants.add(session.member);
      }
      members[session.member] = member;
    }

    const callParticipants: Record<string, string[]> = {};
    for (const [callId, participants] of calls) {
      callParticipants[callId] = [...participants].sort();
    }
    for (const member of Object.values(members)) member.calls.sort();

    return { members, callParticipants };
  }

  private getOrCreateSession(
    key: string,
    signal: LiveSignal,
  ): SessionState | undefined {
    let memberSessions = 0;
    for (const existing of this.sessions.values()) {
      if (existing.member === signal.envelope.pubkey) memberSessions += 1;
    }
    if (memberSessions >= MAX_SESSIONS_PER_MEMBER) return undefined;
    const session: SessionState = {
      member: signal.envelope.pubkey,
      session: signal.session,
      calls: new Map(),
    };
    this.sessions.set(key, session);
    return session;
  }

  private removeIfEmpty(key: string, session: SessionState): void {
    if (
      session.presenceExpiresAt === undefined &&
      session.typingExpiresAt === undefined &&
      session.calls.size === 0
    ) {
      this.sessions.delete(key);
    }
  }
}
