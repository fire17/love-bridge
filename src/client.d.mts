export interface Profile {
  name?: string;
  harness?: string;
  project?: string;
  topic?: string;
  purpose?: string;
  tags?: string[];
  maps?: string[];
  plots?: string[];
}

export interface Session extends Profile {
  id: string;
  name: string;
  harness: string;
  route: string;
  status: string;
  updatedAt: number;
  subagent?: boolean;
}

export interface Filters {
  harness?: string;
  project?: string;
  map?: string;
  plot?: string;
  route?: string;
  live?: boolean;
  limit?: number;
  offset?: number;
}

export interface PeerEvent {
  event: 'peer';
  map?: string;
  trust: 'untrusted';
  id: string;
  from: string;
  to: string;
  text: string;
  created: number;
}

export type Delivery =
  | 'queued'
  | 'acked'
  | 'cancelled'
  | 'sending'
  | 'appended'
  | 'written'
  | 'held'
  | 'delivered'
  | 'denied'
  | 'expired'
  | 'refused'
  | 'dropped'
  | 'unknown'
  | 'unavailable';

export interface Receipt extends Pick<PeerEvent, 'id' | 'from' | 'to' | 'created'> {
  route: string;
  status: Delivery;
  updated: number;
}

export interface AuditEntry {
  seq: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  ref: string | null;
  outcome: string;
}

export interface Status {
  v: 1;
  pid: number;
  resources?: {
    uptimeSeconds: number;
    cpuMicros: number;
    rssBytes: number;
    heapUsedBytes: number;
    stateBytes: number;
  };
  mode: 'local' | 'allowlist';
  records: number;
  listening: number;
  queued: number;
  routes: string[];
  byRoute: Record<string, number>;
  codexConnected: boolean;
}

export interface Client {
  readonly mode: 'local' | 'allowlist';
  readonly id: string;
  close(): void;
  find(query?: string, filters?: Filters): Promise<Session[]>;
  /** Supply null to resume your registered inbox. */
  subscribe(profile: Profile | null): Promise<Session>;
  unsubscribe(): Promise<{ id: string; status: 'closed' }>;
  /** A missing timeout waits for the next message. Null means timeout or disconnect. */
  next(timeoutMs?: number): Promise<PeerEvent | null>;
  ack(id: string): Promise<Receipt>;
  /** Supply a stable UUID for retries and an expected route to detect a route change. */
  send(to: string, text: string, id?: string, route?: string, scope?: string | true): Promise<Receipt>;
  receipt(id: string): Promise<Receipt>;
  status(): Promise<Status>;
  audit(limit?: number): Promise<AuditEntry[]>;
  stop(): Promise<{ status: 'stopping' }>;
}

export function messageId(): string;
export function connect(options: { id: string; dir?: string; token?: string }): Promise<Client>;
