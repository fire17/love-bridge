import type { Client, Receipt } from './client.mjs';

export type ActiveGuide = {
  continue: true;
  map?: string;
  action: 'plan' | 'work' | 'verify';
  turn: number;
  entry: number;
  stop: number | null;
  axis: 'Implementation' | 'Discoverability' | 'UI/UX';
  count: number;
  fingerprint: string;
};
export type Guide =
  | ActiveGuide
  | {
      continue: false;
      map?: string;
      action: 'ready' | 'paused' | 'stopped' | 'review' | 'held' | 'unreviewed';
    };
export type GuideEvent = Omit<ActiveGuide, 'continue' | 'map'> & {
  type: 'wayz.guide';
  map: string;
  v: 1;
};
export function readGuide(map: string): Promise<Guide & { map: string }>;
export function projectGuide(map: string, guide: Guide): GuideEvent | null;
export function deliveryKey(from: string, to: string, event: GuideEvent): string;
export function publishGuide(
  client: Pick<Client, 'id' | 'find' | 'send'>,
  options: { map: string; targets: string[]; guide: Guide }
): Promise<{
  map: string;
  action: Guide['action'];
  event: GuideEvent | null;
  deliveries: (Receipt | { to: string; status: 'not-subscribed' })[];
}>;
export function runWayz(args: string[]): Promise<void>;
