/**
 * Geometry for the Live SLD / Process Mimic (components/sld/SldCanvas.tsx). PURE: topology in,
 * positions out (SVG user units). One header bus per plant, a site node under the bus per site,
 * and the site's controller and well cards stacked on a vertical feeder under it.
 */
import type { ChannelBadge, ControllerView, GroundView, SldTopology } from '@/lib/assetOverview';

export const SLD = {
  MARGIN: 24,
  COL_W: 252,
  CARD_W: 224,
  GAP: 18,
  BUS_Y: 44,
  SITE_Y: 76,
  SITE_H: 30,
  CARD_TOP: 132,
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
  controller?: ControllerView;
  well?: GroundView;
  channels?: ChannelBadge[];
  hiddenChannels?: number;
}
export interface SldSiteLayout {
  key: string; label: string; health: SldTopology['buses'][number]['health'];
  x: number; y: number; w: number; h: number;
  /** Vertical feeder from the site node to the last card (null when the site has no cards). */
  spine: { x: number; y1: number; y2: number } | null;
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

export function layoutSld(t: SldTopology): SldLayout {
  let top: number = SLD.MARGIN;
  let maxSites = 1;
  const buses: SldBusLayout[] = [];
  for (const bus of t.buses) {
    const n = Math.max(1, bus.sites.length);
    maxSites = Math.max(maxSites, n);
    let columnBottom = top + SLD.SITE_Y + SLD.SITE_H;
    const sites: SldSiteLayout[] = bus.sites.map((s, i) => {
      const x = SLD.MARGIN + i * SLD.COL_W + (SLD.COL_W - SLD.CARD_W) / 2;
      let y = top + SLD.CARD_TOP;
      const cards: SldCardLayout[] = [];
      for (const c of s.controllers) {
        const h = controllerCardHeight(c.channels.length);
        cards.push({
          kind: 'controller', key: `c:${c.id}`, x, y, w: SLD.CARD_W, h, controller: c,
          channels: c.channels.slice(0, SLD.MAX_CHANNELS), hiddenChannels: Math.max(0, c.channels.length - SLD.MAX_CHANNELS),
        });
        y += h + SLD.GAP;
      }
      for (const w of s.wells) {
        cards.push({ kind: 'well', key: `w:${w.key}`, x, y, w: SLD.CARD_W, h: SLD.WELL_H, well: w });
        y += SLD.WELL_H + SLD.GAP;
      }
      const last = cards[cards.length - 1];
      const siteNode = { x, y: top + SLD.SITE_Y, w: SLD.CARD_W, h: SLD.SITE_H };
      columnBottom = Math.max(columnBottom, last ? last.y + last.h : siteNode.y + siteNode.h);
      return {
        key: s.key, label: s.label, health: s.health, ...siteNode,
        spine: last ? { x: x + SLD.CARD_W / 2, y1: siteNode.y + siteNode.h, y2: last.y } : null,
        cards,
      };
    });
    const bottom = columnBottom + SLD.BUS_BOTTOM_PAD;
    buses.push({
      key: bus.key, label: bus.label, health: bus.health,
      y: top + SLD.BUS_Y, x1: SLD.MARGIN, x2: SLD.MARGIN + n * SLD.COL_W, top, bottom, sites,
    });
    top = bottom;
  }
  return { width: SLD.MARGIN * 2 + maxSites * SLD.COL_W, height: Math.max(top + SLD.MARGIN, 200), buses };
}

/** Text clipped to `max` characters with an ellipsis (SVG text does not wrap). */
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text);
