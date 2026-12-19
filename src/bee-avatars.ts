/**
 * Zero-dependency pixel-art bee avatar generator for the Relay Swarm dashboard.
 *
 * All icons are rendered as crisp inline SVGs (`shape-rendering="crispEdges"`)
 * using horizontally run-length-encoded pixel matrices for compact DOM output
 * and deterministic worker-to-palette assignment via FNV-1a hashing.
 */

export type BeePalette =
  | 'coordinator'
  | 'cyan'
  | 'magenta'
  | 'coral'
  | 'emerald'
  | 'indigo'
  | 'judge';

export type BeeStatus = 'idle' | 'running' | 'done' | 'needs_you' | 'wiped';

export interface BeeColorway {
  readonly id: BeePalette;
  readonly label: string;
  readonly outline: string;
  readonly bodyHighlight: string;
  readonly bodyPrimary: string;
  readonly bodyShade: string;
  readonly bodyDeep: string;
  readonly stripe: string;
  readonly blush: string;
  readonly wingLight: string;
  readonly wingTint: string;
  readonly eyeDark: string;
  readonly eyeGlint: string;
  readonly crownLight: string;
  readonly crownMid: string;
  readonly crownDeep: string;
  readonly jewel: string;
  readonly visorLens: string;
  readonly visorGlint: string;
  readonly tileBgTop: string;
  readonly tileBgBottom: string;
  readonly tileBorder: string;
  readonly tileGlow: string;
}

export interface RenderBeeOptions {
  /** Pixel width/height of the returned square SVG. Defaults to `48`. */
  readonly size?: number;
  /** When true, wraps the bee inside a dark honeycomb flat-top hexagon tile. */
  readonly withHexTile?: boolean;
  /** Optional status indicator dot rendered in the corner of the SVG. */
  readonly status?: BeeStatus;
}

const DEFAULT_BEE_SIZE = 48;
const MIN_SVG_SIZE = 12;
const MAX_SVG_SIZE = 1024;
const SPRITE_GRID_SIZE = 16;

export const WORKER_PALETTES: readonly BeePalette[] = [
  'cyan',
  'magenta',
  'coral',
  'emerald',
  'indigo',
] as const;

export const BEE_PALETTES: Readonly<Record<BeePalette, BeeColorway>> = {
  coordinator: {
    id: 'coordinator',
    label: 'Coordinator Queen Bee',
    outline: '#1C1410',
    bodyHighlight: '#FDE68A',
    bodyPrimary: '#FBBF24',
    bodyShade: '#D97706',
    bodyDeep: '#92400E',
    stripe: '#2D1B10',
    blush: '#FB923C',
    wingLight: '#F8FAFC',
    wingTint: '#BAE6FD',
    eyeDark: '#0F172A',
    eyeGlint: '#FFFFFF',
    crownLight: '#FEF08A',
    crownMid: '#F59E0B',
    crownDeep: '#D97706',
    jewel: '#EF4444',
    visorLens: '#38BDF8',
    visorGlint: '#E0F2FE',
    tileBgTop: '#24201C',
    tileBgBottom: '#111013',
    tileBorder: '#D97706',
    tileGlow: '#F59E0B',
  },
  cyan: {
    id: 'cyan',
    label: 'Cyan Worker Bee',
    outline: '#0F1922',
    bodyHighlight: '#A5F3FC',
    bodyPrimary: '#22D3EE',
    bodyShade: '#0891B2',
    bodyDeep: '#155E75',
    stripe: '#162A36',
    blush: '#67E8F9',
    wingLight: '#F0FDFF',
    wingTint: '#99F6E4',
    eyeDark: '#0B1220',
    eyeGlint: '#FFFFFF',
    crownLight: '#CCFBF1',
    crownMid: '#14B8A6',
    crownDeep: '#0F766E',
    jewel: '#38BDF8',
    visorLens: '#2DD4BF',
    visorGlint: '#CCFBF1',
    tileBgTop: '#13222A',
    tileBgBottom: '#0B1218',
    tileBorder: '#0891B2',
    tileGlow: '#22D3EE',
  },
  magenta: {
    id: 'magenta',
    label: 'Magenta Worker Bee',
    outline: '#1F111E',
    bodyHighlight: '#FBCFE8',
    bodyPrimary: '#F472B6',
    bodyShade: '#DB2777',
    bodyDeep: '#9D174D',
    stripe: '#2E162B',
    blush: '#FDA4AF',
    wingLight: '#FFF1F7',
    wingTint: '#F5D0FE',
    eyeDark: '#170B1A',
    eyeGlint: '#FFFFFF',
    crownLight: '#FAE8FF',
    crownMid: '#E879F9',
    crownDeep: '#A21CAF',
    jewel: '#FB7185',
    visorLens: '#F472B6',
    visorGlint: '#FCE7F3',
    tileBgTop: '#261626',
    tileBgBottom: '#120C14',
    tileBorder: '#DB2777',
    tileGlow: '#F472B6',
  },
  coral: {
    id: 'coral',
    label: 'Coral Worker Bee',
    outline: '#221410',
    bodyHighlight: '#FED7AA',
    bodyPrimary: '#FB923C',
    bodyShade: '#EA580C',
    bodyDeep: '#9A3412',
    stripe: '#311B14',
    blush: '#FDBA74',
    wingLight: '#FFF7ED',
    wingTint: '#FECACA',
    eyeDark: '#1A0F0B',
    eyeGlint: '#FFFFFF',
    crownLight: '#FFEDD5',
    crownMid: '#F97316',
    crownDeep: '#C2410C',
    jewel: '#FACC15',
    visorLens: '#FB923C',
    visorGlint: '#FFEDD5',
    tileBgTop: '#281B15',
    tileBgBottom: '#140E0C',
    tileBorder: '#EA580C',
    tileGlow: '#FB923C',
  },
  emerald: {
    id: 'emerald',
    label: 'Emerald Worker Bee',
    outline: '#0F1F18',
    bodyHighlight: '#A7F3D0',
    bodyPrimary: '#34D399',
    bodyShade: '#059669',
    bodyDeep: '#065F46',
    stripe: '#142921',
    blush: '#6EE7B7',
    wingLight: '#ECFDF5',
    wingTint: '#BAE6FD',
    eyeDark: '#0B1A13',
    eyeGlint: '#FFFFFF',
    crownLight: '#D1FAE5',
    crownMid: '#10B981',
    crownDeep: '#047857',
    jewel: '#FDE047',
    visorLens: '#34D399',
    visorGlint: '#D1FAE5',
    tileBgTop: '#13261F',
    tileBgBottom: '#0B1512',
    tileBorder: '#059669',
    tileGlow: '#34D399',
  },
  indigo: {
    id: 'indigo',
    label: 'Indigo Worker Bee',
    outline: '#141526',
    bodyHighlight: '#C7D2FE',
    bodyPrimary: '#818CF8',
    bodyShade: '#4F46E5',
    bodyDeep: '#3730A3',
    stripe: '#1E1F3A',
    blush: '#A5B4FC',
    wingLight: '#EEF2FF',
    wingTint: '#C4B5FD',
    eyeDark: '#0F1020',
    eyeGlint: '#FFFFFF',
    crownLight: '#E0E7FF',
    crownMid: '#6366F1',
    crownDeep: '#4338CA',
    jewel: '#38BDF8',
    visorLens: '#818CF8',
    visorGlint: '#E0E7FF',
    tileBgTop: '#1A1B2E',
    tileBgBottom: '#0E0F1A',
    tileBorder: '#4F46E5',
    tileGlow: '#818CF8',
  },
  judge: {
    id: 'judge',
    label: 'Stall-Judge Owl Bee',
    outline: '#141820',
    bodyHighlight: '#E2E8F0',
    bodyPrimary: '#94A3B8',
    bodyShade: '#64748B',
    bodyDeep: '#334155',
    stripe: '#1E293B',
    blush: '#CBD5E1',
    wingLight: '#F8FAFC',
    wingTint: '#CBD5E1',
    eyeDark: '#0F172A',
    eyeGlint: '#FFFFFF',
    crownLight: '#FDE68A',
    crownMid: '#F59E0B',
    crownDeep: '#B45309',
    jewel: '#F59E0B',
    visorLens: '#FBBF24',
    visorGlint: '#FEF9C3',
    tileBgTop: '#1E222B',
    tileBgBottom: '#0F1218',
    tileBorder: '#94A3B8',
    tileGlow: '#F59E0B',
  },
};

const STATUS_DOT_COLORS: Readonly<Record<BeeStatus, string>> = {
  idle: '#64748B',
  running: '#38BDF8',
  done: '#4ADE80',
  needs_you: '#FACC15',
  wiped: '#F87171',
};

/**
 * 16x16 Queen Bee sprite matrix for the `coordinator` palette.
 */
const QUEEN_BEE_SPRITE: readonly string[] = [
  '................',
  '....c.c.c.......',
  '....cjCCc.......',
  '....ocCco.www...',
  '...oohhhowWWww..',
  '..ohbbbbowwWWwo.',
  '..obegbso.owwo..',
  '.ohbeebsbbooo...',
  '.obbkbdsbbsdo...',
  '.obdbdsdbdsddo..',
  '..odddsdddsdooo.',
  '...oodsoodso....',
  '....o.o..o.o....',
  '................',
  '................',
  '................',
];

/**
 * 16x16 Worker Bee sprite matrix for worker colorways.
 */
const WORKER_BEE_SPRITE: readonly string[] = [
  '................',
  '...o...o........',
  '....o.o...www...',
  '....ooo..wWWww..',
  '...ohhhowwWWwo..',
  '..ohbbbboowwo...',
  '..obegbsbboo....',
  '.ohbeebsbbso....',
  '.obbkbdsbbsdo...',
  '.obdbdsdbdsddo..',
  '..odddsdddsdo...',
  '...oodsoodso....',
  '....o.o..o......',
  '................',
  '................',
  '................',
];

/**
 * 16x16 Owl-Bee with glowing amber visor for the `judge` palette.
 */
const JUDGE_BEE_SPRITE: readonly string[] = [
  '................',
  '..o....o........',
  '..oo..oo..www...',
  '..ohooho.wWWww..',
  '..ohhhhowwWWwo..',
  '.ooccccooowwo...',
  '.ocVvvvcbsboo...',
  '.ocvvVvcbsbso...',
  '.ooccccdsbbsdo..',
  '.obdbdsdbdsddo..',
  '..odddsdddsdo...',
  '...oodsoodso....',
  '....o.o..o......',
  '................',
  '................',
  '................',
];

/**
 * Escapes text for safe inclusion inside XML/SVG quoted attributes.
 */
export function escapeSvgAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isBeePalette(value: string): value is BeePalette {
  return Object.prototype.hasOwnProperty.call(BEE_PALETTES, value);
}

function normalizeSize(size: number | undefined, fallback: number): number {
  if (typeof size !== 'number' || !Number.isFinite(size)) {
    return fallback;
  }
  return Math.max(MIN_SVG_SIZE, Math.min(MAX_SVG_SIZE, Math.round(size)));
}

/**
 * Computes a deterministic 32-bit FNV-1a hash for any input string.
 */
function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministically selects a bee palette for a worker identifier.
 * Reserves `coordinator` for coordinator/store and `judge` for stall-judge.
 */
export function pickPaletteForWorker(id: string): BeePalette {
  const normalized = id.trim().toLowerCase().replace(/^@+/, '');
  if (normalized === 'coordinator' || normalized === 'store') {
    return 'coordinator';
  }
  if (normalized === 'stall-judge' || normalized === 'judge') {
    return 'judge';
  }
  const index = fnv1aHash(normalized) % WORKER_PALETTES.length;
  return WORKER_PALETTES[index] ?? 'cyan';
}

function resolveColorway(palette: BeePalette | string): BeeColorway {
  const trimmed = palette.trim().toLowerCase();
  if (isBeePalette(trimmed)) {
    return BEE_PALETTES[trimmed];
  }
  return BEE_PALETTES[pickPaletteForWorker(trimmed)];
}

function mapPixelToken(token: string, colorway: BeeColorway): string | null {
  switch (token) {
    case '.':
    case ' ':
      return null;
    case 'o':
      return colorway.outline;
    case 'h':
      return colorway.bodyHighlight;
    case 'b':
      return colorway.bodyPrimary;
    case 'd':
      return colorway.bodyShade;
    case 'p':
      return colorway.bodyDeep;
    case 's':
      return colorway.stripe;
    case 'k':
      return colorway.blush;
    case 'w':
      return colorway.wingLight;
    case 'W':
      return colorway.wingTint;
    case 'e':
      return colorway.eyeDark;
    case 'g':
      return colorway.eyeGlint;
    case 'c':
      return colorway.crownMid;
    case 'C':
      return colorway.crownDeep;
    case 'j':
      return colorway.jewel;
    case 'v':
      return colorway.visorLens;
    case 'V':
      return colorway.visorGlint;
    default:
      return null;
  }
}

function getSpriteMatrix(palette: BeePalette): readonly string[] {
  if (palette === 'coordinator') {
    return QUEEN_BEE_SPRITE;
  }
  if (palette === 'judge') {
    return JUDGE_BEE_SPRITE;
  }
  return WORKER_BEE_SPRITE;
}

/**
 * Converts a sprite matrix into horizontally run-length-encoded SVG `<rect>` elements.
 */
function renderSpriteRects(colorway: BeeColorway): string {
  const matrix = getSpriteMatrix(colorway.id);
  const rects: string[] = [];

  for (let y = 0; y < matrix.length; y += 1) {
    const rawRow = matrix[y];
    if (rawRow === undefined) {
      continue;
    }
    const row = rawRow.replace(/ /g, '');
    let x = 0;
    while (x < SPRITE_GRID_SIZE && x < row.length) {
      const ch = row[x];
      if (ch === undefined) {
        break;
      }
      const fill = mapPixelToken(ch, colorway);
      if (fill === null) {
        x += 1;
        continue;
      }
      let runWidth = 1;
      while (x + runWidth < SPRITE_GRID_SIZE && x + runWidth < row.length) {
        const nextChar = row[x + runWidth];
        if (nextChar === undefined || mapPixelToken(nextChar, colorway) !== fill) {
          break;
        }
        runWidth += 1;
      }
      rects.push(`<rect x="${x}" y="${y}" width="${runWidth}" height="1" fill="${fill}"/>`);
      x += runWidth;
    }
  }

  return rects.join('');
}

/**
 * Precomputed subtle honeycomb segments lying entirely inside the flat-top
 * hexagon (points 45,24 34,5 14,5 3,24 14,43 34,43) so no `<clipPath>` ID is
 * required and multiple inline SVGs never collide in the same document.
 */
const HEX_HONEYCOMB_LINES =
  'M14 5L19 13L11 26L19 39L14 43' +
  'M34 5L29 13L37 26L29 39L34 43' +
  'M19 13L29 13' +
  'M19 39L29 39' +
  'M3 24L11 26' +
  'M37 26L45 24';

function renderStatusDot(status: BeeStatus, withHexTile: boolean): string {
  const fill = STATUS_DOT_COLORS[status];
  const cx = withHexTile ? 39 : 41;
  const cy = withHexTile ? 9 : 7;
  const ring = withHexTile ? '#0E1218' : '#0B0E14';
  const r = 4.2;
  return `<circle cx="${cx}" cy="${cy}" r="${r + 1.4}" fill="${ring}"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
}

/**
 * Renders a crisp inline pixel-art bee SVG for the given palette or worker ID.
 */
export function renderBeeSvg(
  palette: BeePalette | string,
  options: RenderBeeOptions = {},
): string {
  const size = normalizeSize(options.size, DEFAULT_BEE_SIZE);
  const withHexTile = options.withHexTile === true;
  const status = options.status;
  const colorway = resolveColorway(palette);
  const isWiped = status === 'wiped';
  const opacityAttr = isWiped ? ' opacity="0.52"' : '';

  const ariaParts: string[] = [colorway.label];
  if (status !== undefined) {
    ariaParts.push(status.replace(/_/g, ' '));
  }
  const ariaLabel = escapeSvgAttr(ariaParts.join(' - '));

  const spriteRects = renderSpriteRects(colorway);
  const statusMarkup = status !== undefined ? renderStatusDot(status, withHexTile) : '';

  if (withHexTile) {
    const borderColor = status === 'needs_you'
      ? STATUS_DOT_COLORS.needs_you
      : status === 'done'
        ? STATUS_DOT_COLORS.done
        : status === 'running'
          ? STATUS_DOT_COLORS.running
          : colorway.tileBorder;

    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" role="img" aria-label="${ariaLabel}">`,
      `<polygon points="45,24 34,5 14,5 3,24 14,43 34,43" fill="${colorway.tileBgBottom}" stroke="${borderColor}" stroke-width="1.8" stroke-linejoin="round"/>`,
      `<polygon points="42,24 32.5,7.5 15.5,7.5 6,24 15.5,40.5 32.5,40.5" fill="${colorway.tileBgTop}" fill-opacity="0.65"/>`,
      `<path d="${HEX_HONEYCOMB_LINES}" stroke="#94A3B8" stroke-opacity="0.16" stroke-width="0.9" stroke-linejoin="round"/>`,
      `<ellipse cx="24" cy="25" rx="11" ry="8" fill="${colorway.tileGlow}" fill-opacity="0.15"/>`,
      `<g shape-rendering="crispEdges" transform="translate(11.2, 12.6) scale(1.6)"${opacityAttr}>${spriteRects}</g>`,
      statusMarkup,
      `</svg>`,
    ].join('');
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" role="img" aria-label="${ariaLabel}">`,
    `<g shape-rendering="crispEdges" transform="translate(4, 6) scale(2.5)"${opacityAttr}>${spriteRects}</g>`,
    statusMarkup,
    `</svg>`,
  ].join('');
}

/**
 * Renders a compact 4-mini-bee cluster icon for the "All" filter tile in the
 * Overview team bar.
 */
export function renderAllBeesClusterSvg(size: number = DEFAULT_BEE_SIZE): string {
  const safeSize = normalizeSize(size, DEFAULT_BEE_SIZE);
  const clusterPlacements: readonly { palette: BeePalette; x: number; y: number }[] = [
    { palette: 'cyan', x: 5, y: 6 },
    { palette: 'magenta', x: 25, y: 6 },
    { palette: 'emerald', x: 5, y: 25 },
    { palette: 'coral', x: 25, y: 25 },
  ];

  const miniBees = clusterPlacements
    .map(({ palette, x, y }) => {
      const colorway = BEE_PALETTES[palette];
      return `<g shape-rendering="crispEdges" transform="translate(${x}, ${y}) scale(1.12)">${renderSpriteRects(colorway)}</g>`;
    })
    .join('');

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeSize}" height="${safeSize}" viewBox="0 0 48 48" fill="none" role="img" aria-label="All swarm bees">`,
    `<rect x="1.5" y="1.5" width="45" height="45" rx="10" fill="#11141B" stroke="#E2E8F0" stroke-opacity="0.88" stroke-width="1.8"/>`,
    `<path d="M12 10L17 13L17 20L12 23L7 20L7 13Z M36 10L41 13L41 20L36 23L31 20L31 13Z M12 26L17 29L17 36L12 39L7 36L7 29Z M36 26L41 29L41 36L36 39L31 36L31 29Z" stroke="#94A3B8" stroke-opacity="0.14" stroke-width="0.8" fill="none"/>`,
    miniBees,
    `</svg>`,
  ].join('');
}
