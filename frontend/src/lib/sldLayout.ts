/**
 * Geometry for the Live SLD / Process Mimic (components/sld/SldCanvas.tsx). PURE: topology in,
 * positions out (SVG user units). One header bus per plant, a site node under the bus per site,
 * and the site's controller and well cards side by side in PARALLEL: a trunk drops from the site
 * node to a horizontal distribution bus, and every card has its own feeder from that bus. A site
 * with more than MAX_PER_ROW cards wraps onto further distribution-bus rows, joined by a rail in
 * the margin left of the cards. No connector ever runs from one card into another.
 */
import type { ChannelBadge, ControllerView, GroundView, SldTopology } from '@/lib/assetOverview';

export const SLD = {
  MARGIN: 24,
  COL_W: 252,
  CARD_W: 224,
  /** Horizontal space between two sites on a plant bus. */
  SITE_GAP: 28,
  BUS_Y: 44,
  SITE_Y: 76,
  SITE_H: 30,
  /** Distribution bus of the first card row, below the site node. */
  ROW_BUS_Y: 128,
  /** Distribution bus → top of the cards (the feeders). */
  FEEDER_H: 24,
  /** Bottom of a card row → the next row's distribution bus. */
  ROW_GAP: 28,
  /** Cards per distribution-bus row; more wrap onto another row. */
  MAX_PER_ROW: 4,
  CTRL_HEAD_H: 58,
  CH_ROW_H: 17,
  CH_PER_ROW: 2,
  /** Channels drawn per card; the rest are summarised as "+N more". */
  MAX_CHANNELS: 24,
  WELL_H: 118,
  BUS_BOTTOM_PAD: 36,
} as const;

export interface SldCardLayout {
  kind: 'controller' | 'well';
  key: string;
  x: number; y: number; w: number; h: number;
  /** Row on the site's distribution bus (0 = first). */
  row: number;
  controller?: ControllerView;
  well?: GroundView;
  channels?: ChannelBadge[];
  hiddenChannels?: number;
}
export interface SldLine { x1: number; y1: number; x2: number; y2: number }
export interface SldSiteLayout {
  key: string; label: string; health: SldTopology['buses'][number]['health'];
  /** The site node. */
  x: number; y: number; w: number; h: number;
  /** The site's horizontal extent (all its card columns). */
  blockX: number; blockW: number;
  /** Site node → first distribution bus (null when the site has no cards). */
  trunk: SldLine | null;
  /** Rail joining the distribution-bus rows, in the margin left of the cards (null for one row). */
  rail: SldLine | null;
  /** One horizontal distribution bus per card row. */
  rowBuses: SldLine[];
  /** One vertical feeder per card: its row's distribution bus → the card's top edge. */
  feeders: SldLine[];
  cards: SldCardLayout[];
}
export interface SldBusLayout {
  key: string; label: string; health: SldTopology['buses'][number]['health'];
  y: number; x1: number; x2: number; top: number; bottom: number;
  sites: SldSiteLayout[];
}
export interface SldLayout { width: number; height: number; buses: SldBusLayout[] }

export function controllerCardHeight(channelCount: number): number {
  const shown = Math.min(channelCount, SLD.MAX_CHANNELS);
  const rows = Math.ceil(shown / SLD.CH_PER_ROW);
  const more = channelCount > SLD.MAX_CHANNELS ? SLD.CH_ROW_H : 0;
  return SLD.CTRL_HEAD_H + (rows ? rows * SLD.CH_ROW_H : SLD.CH_ROW_H) + more + 8;
}

type PendingCard = Omit<SldCardLayout, 'x' | 'y' | 'row'>;

function layoutSite(s: SldTopology['buses'][number]['sites'][number], blockX: number, top: number): { site: SldSiteLayout; bottom: number } {
  const pending: PendingCard[] = [];
  for (const c of s.controllers) {
    pending.push({
      kind: 'controller', key: `c:${c.id}`, w: SLD.CARD_W, h: controllerCardHeight(c.channels.length), controller: c,
      channels: c.channels.slice(0, SLD.MAX_CHANNELS), hiddenChannels: Math.max(0, c.channels.length - SLD.MAX_CHANNELS),
    });
  }
  for (const w of s.wells) pending.push({ kind: 'well', key: `w:${w.key}`, w: SLD.CARD_W, h: SLD.WELL_H, well: w });

  const cols = Math.max(1, Math.min(SLD.MAX_PER_ROW, pending.length));
  const blockW = cols * SLD.COL_W;
  const inset = (SLD.COL_W - SLD.CARD_W) / 2;
  const node = { x: blockX + (blockW - SLD.CARD_W) / 2, y: top + SLD.SITE_Y, w: SLD.CARD_W, h: SLD.SITE_H };
  const nodeCx = node.x + node.w / 2;
  const railX = blockX + inset / 2;
  const rows = Math.ceil(pending.length / SLD.MAX_PER_ROW);

  const cards: SldCardLayout[] = [];
  const rowBuses: SldLine[] = [];
  const feeders: SldLine[] = [];
  let busY = top + SLD.ROW_BUS_Y;
  let bottom = node.y + node.h;
  for (let r = 0; r < rows; r++) {
    const rowCards = pending.slice(r * SLD.MAX_PER_ROW, (r + 1) * SLD.MAX_PER_ROW);
    const cardY = busY + SLD.FEEDER_H;
    let rowH = 0;
    const centres: number[] = [];
    rowCards.forEach((p, i) => {
      const x = blockX + i * SLD.COL_W + inset;
      cards.push({ ...p, x, y: cardY, row: r });
      const cx = x + SLD.CARD_W / 2;
      centres.push(cx);
      feeders.push({ x1: cx, y1: busY, x2: cx, y2: cardY });
      rowH = Math.max(rowH, p.h);
    });
    const ends = [...centres, ...(r === 0 ? [nodeCx] : []), ...(rows > 1 ? [railX] : [])];
    rowBuses.push({ x1: Math.min(...ends), y1: busY, x2: Math.max(...ends), y2: busY });
    bottom = cardY + rowH;
    busY = bottom + SLD.ROW_GAP;
  }
  const site: SldSiteLayout = {
    key: s.key, label: s.label, health: s.health, ...node, blockX, blockW,
    trunk: rows ? { x1: nodeCx, y1: node.y + node.h, x2: nodeCx, y2: rowBuses[0].y1 } : null,
    rail: rows > 1 ? { x1: railX, y1: rowBuses[0].y1, x2: railX, y2: rowBuses[rows - 1].y1 } : null,
    rowBuses, feeders, cards,
  };
  return { site, bottom };
}

export function layoutSld(t: SldTopology): SldLayout {
  let top: number = SLD.MARGIN;
  let width = SLD.MARGIN * 2 + SLD.COL_W;
  const buses: SldBusLayout[] = [];
  for (const bus of t.buses) {
    let x: number = SLD.MARGIN;
    let columnBottom = top + SLD.SITE_Y + SLD.SITE_H;
    const sites: SldSiteLayout[] = [];
    for (const s of bus.sites) {
      const { site, bottom } = layoutSite(s, x, top);
      sites.push(site);
      columnBottom = Math.max(columnBottom, bottom);
      x += site.blockW + SLD.SITE_GAP;
    }
    const x2 = sites.length ? x - SLD.SITE_GAP : SLD.MARGIN + SLD.COL_W;
    const bottom = columnBottom + SLD.BUS_BOTTOM_PAD;
    buses.push({ key: bus.key, label: bus.label, health: bus.health, y: top + SLD.BUS_Y, x1: SLD.MARGIN, x2, top, bottom, sites });
    width = Math.max(width, x2 + SLD.MARGIN);
    top = bottom;
  }
  return { width, height: Math.max(top + SLD.MARGIN, 200), buses };
}

/** Text clipped to `max` characters with an ellipsis (SVG text does not wrap). */
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text);
