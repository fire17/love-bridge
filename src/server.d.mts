import type { Session, Delivery } from './client.mjs';
export interface Adapter {
  start?(): Promise<void> | void;
  discover(): Promise<Session[] | null> | Session[] | null;
  send(message: {
    id: string;
    from: string;
    to: string;
    text: string;
  }): Promise<Exclude<Delivery, 'queued' | 'acked' | 'cancelled' | 'sending'>>;
  close?(): Promise<void> | void;
}
export function serve(options?: {
  dir?: string;
  native?: boolean;
  codexHome?: string;
  codexSocket?: string;
  claudeHome?: string;
  refreshMs?: number;
  extra?: Record<string, Adapter>;
}): Promise<{ path: string; close(): Promise<void>; closed: Promise<void>; refresh(): Promise<void> }>;
