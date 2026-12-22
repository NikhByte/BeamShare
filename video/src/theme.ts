import {loadFont} from '@remotion/fonts';
import {staticFile} from 'remotion';

loadFont({family: 'Geist', url: staticFile('fonts/Geist.woff2'), weight: '100 900'});
loadFont({family: 'Geist Mono', url: staticFile('fonts/GeistMono.woff2'), weight: '100 900'});

// Same values as internal/assets/web/style.css.
export const C = {
  bg: '#07090c',
  surface: '#0c131b',
  surface2: '#121b25',
  line: '#223040',
  lineHi: '#34475b',
  text: '#e8edf2',
  hi: '#ffffff',
  muted: '#8fa1b3',
  soft: '#c3ced8',
  accent: '#9fe8ff',
  accent2: '#5cc8ee',
  ok: '#7ee8b0',
  warn: '#fbbf24',
  bad: '#ff8a8a',
} as const;

export const SANS = 'Geist, system-ui, sans-serif';
export const MONO = '"Geist Mono", ui-monospace, monospace';
export const REPO_URL = 'https://github.com/NikhByte/BeamShare';
