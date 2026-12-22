import React, {createContext, useContext, useMemo} from 'react';
import {interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import qrcode from 'qrcode-generator';
import {C, MONO, REPO_URL, SANS} from './theme';

/** The area a scene's mockup may draw in. `v` is true in the 9:16 video. */
export type Box = {w: number; h: number; v: boolean};
export const BoxContext = createContext<Box>({w: 900, h: 860, v: false});
export const useBox = () => useContext(BoxContext);

type SpringOpts = {damping?: number; stiffness?: number};

/** Returns s(delay): a spring from 0 to 1 that starts `delay` frames in. */
export const useSprings = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  return (delay: number, {damping = 17, stiffness = 130}: SpringOpts = {}) =>
    spring({frame: frame - delay, fps, config: {damping, stiffness, mass: 0.8}});
};

export const ramp = (frame: number, a: number, b: number, from = 0, to = 1) =>
  interpolate(frame, [a, b], [from, to], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});

export const typed = (text: string, frame: number, start: number, perFrame = 1.2) =>
  text.slice(0, Math.max(0, Math.floor((frame - start) * perFrame)));

export const Abs: React.FC<{
  x: number;
  y: number;
  w?: number;
  h?: number;
  center?: boolean;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}> = ({x, y, w, h, center, style, children}) => (
  <div
    style={{
      position: 'absolute',
      left: x,
      top: y,
      width: w,
      height: h,
      ...(center ? {translate: '-50% -50%'} : null),
      ...style,
    }}
  >
    {children}
  </div>
);

/* ── Icons ─────────────────────────────────────────────── */

const paths = {
  laptop: 'M5 5h14a1 1 0 0 1 1 1v9H4V6a1 1 0 0 1 1-1zM2 19h20',
  phone: 'M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5zM11 18.6h2',
  file: 'M14 2.5H7A1.5 1.5 0 0 0 5.5 4v16A1.5 1.5 0 0 0 7 21.5h10a1.5 1.5 0 0 0 1.5-1.5V7zM14 2.5V7h4.5',
  check: 'M5 12.5l4.5 4.5L19 7',
  cross: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
  key: 'M14.5 9.5a4 4 0 1 0-3.4 3.95L13 15.5h2v2h2v2h3v-3l-5.7-5.7a4 4 0 0 0 .2-1.3zM9.4 8.6h.01',
  lock: 'M6.5 11h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM8 11V8a4 4 0 0 1 8 0v3',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 14.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6z',
  server: 'M4.5 4h15v6.5h-15zM4.5 13.5h15V20h-15zM8 7.2h.01M8 16.7h.01M12 7.2h4M12 16.7h4',
  router: 'M4 14h16v5.5H4zM8 16.8h.01M12 16.8h4M12 14V10M8.5 7.6a5 5 0 0 1 7 0M6 5a8.6 8.6 0 0 1 12 0',
  drive: 'M4 14.5h16V20H4zM4 14.5L6.8 5h10.4L20 14.5M16.5 17.3h.01M7.5 17.3h4',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4',
  chip: 'M7 7h10v10H7zM10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5',
} as const;
export type IconName = keyof typeof paths;

export const Icon: React.FC<{name: IconName; size: number; color?: string; stroke?: number; draw?: number}> = ({
  name,
  size,
  color = 'currentColor',
  stroke = 1.7,
  draw = 1,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={{display: 'block', flex: 'none'}}>
    <path
      d={paths[name]}
      stroke={color}
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      pathLength={draw < 1 ? 1 : undefined}
      strokeDasharray={draw < 1 ? `${draw} 1` : undefined}
      opacity={draw <= 0 ? 0 : 1}
    />
  </svg>
);

/* ── Brand ─────────────────────────────────────────────── */

export const Logo: React.FC<{size: number; draw?: number; word?: boolean}> = ({size, draw = 1, word = true}) => (
  <div style={{display: 'flex', alignItems: 'center', gap: size * 0.45}}>
    <svg width={size * 2.1} height={size} viewBox="0 0 30 14" style={{overflow: 'visible'}}>
      <circle cx="5" cy="7" r={4.5 * Math.min(1, draw * 2.5)} fill="#fff" />
      <rect x="10" y="6" width={10 * ramp(draw, 0.3, 0.75)} height="2" rx="1" fill={C.accent} />
      <circle
        cx="25"
        cy="7"
        r="4.5"
        fill="none"
        stroke="#fff"
        strokeWidth="1.6"
        pathLength={1}
        strokeDasharray={draw < 1 ? `${ramp(draw, 0.6, 1)} 1` : undefined}
        opacity={draw > 0.6 ? 1 : 0}
      />
    </svg>
    {word ? (
      <span style={{fontFamily: SANS, fontWeight: 700, fontSize: size, letterSpacing: '-0.02em', color: C.hi, opacity: ramp(draw, 0.3, 0.8)}}>
        BeamShare
      </span>
    ) : null}
  </div>
);

/* ── Small parts ───────────────────────────────────────── */

export const Node: React.FC<{
  icon: IconName;
  size?: number;
  tone?: 'solid' | 'ring' | 'accent' | 'bad';
  label?: string;
  pop?: number;
}> = ({icon, size = 120, tone = 'ring', label, pop = 1}) => {
  const solid = tone === 'solid' || tone === 'accent';
  const color = tone === 'bad' ? C.bad : C.accent;
  return (
    <div style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, scale: String(pop)}}>
      <div
        style={{
          width: size,
          height: size,
          borderRadius: size,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: tone === 'solid' ? '#fff' : tone === 'accent' ? C.accent : C.surface,
          border: solid ? 'none' : `3px solid ${color}`,
          color: solid ? C.bg : color,
          boxShadow: tone === 'accent' ? `0 0 60px rgba(159,232,255,.45)` : undefined,
        }}
      >
        <Icon name={icon} size={size * 0.5} />
      </div>
      {label ? (
        <span style={{fontFamily: MONO, fontSize: 28, color: C.soft, whiteSpace: 'nowrap'}}>{label}</span>
      ) : null}
    </div>
  );
};

/** The beam from the receiver page. Horizontal, or vertical with `vertical`. */
export const Beam: React.FC<{
  length: number;
  p?: number;
  thick?: number;
  color?: string;
  packets?: number;
  reverse?: boolean;
  vertical?: boolean;
  speed?: number;
}> = ({length, p = 1, thick = 6, color = C.accent, packets = 0, reverse, vertical, speed = 1}) => {
  const frame = useCurrentFrame();
  const dot = 90;
  return (
    <div style={{width: vertical ? thick : length, height: vertical ? length : thick, position: 'relative'}}>
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: length,
          height: thick,
          borderRadius: thick,
          background: C.line,
          transformOrigin: '0 0',
          transform: vertical ? `translateX(${thick}px) rotate(90deg)` : undefined,
        }}
      >
        <div
          style={{
            position: 'absolute',
            [reverse ? 'right' : 'left']: 0,
            width: length * Math.max(0, Math.min(1, p)),
            height: thick,
            borderRadius: thick,
            background: color,
            boxShadow: p > 0 ? `0 0 34px ${color}99` : undefined,
          }}
        />
        {Array.from({length: packets}).map((_, i) => {
          const t = ((frame * 0.022 * speed + i / packets) % 1 + 1) % 1;
          const at = (reverse ? 1 - t : t) * (length - dot);
          return (
            <div
              key={i}
              style={{
                position: 'absolute',
                left: at,
                top: 0,
                width: dot,
                height: thick,
                borderRadius: thick,
                background: '#fff',
                opacity: Math.sin(t * Math.PI),
              }}
            />
          );
        })}
      </div>
    </div>
  );
};

export const Badge: React.FC<{color?: string; children: React.ReactNode; size?: number; pop?: number}> = ({
  color = C.accent,
  children,
  size = 32,
  pop = 1,
}) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: size * 0.5,
      padding: `${size * 0.5}px ${size * 0.85}px`,
      borderRadius: 999,
      border: `2px solid ${color}77`,
      background: C.surface,
      color: C.text,
      fontFamily: MONO,
      fontWeight: 500,
      fontSize: size,
      whiteSpace: 'nowrap',
      scale: String(pop),
    }}
  >
    <span style={{width: size * 0.42, height: size * 0.42, borderRadius: 99, background: color, boxShadow: `0 0 14px ${color}`}} />
    {children}
  </div>
);

export const Chip: React.FC<{children: React.ReactNode; size?: number; pop?: number; tone?: string; icon?: IconName}> = ({
  children,
  size = 32,
  pop = 1,
  tone,
  icon,
}) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: size * 0.4,
      padding: `${size * 0.45}px ${size * 0.7}px`,
      borderRadius: 14,
      border: `2px solid ${tone ?? C.lineHi}`,
      background: C.surface2,
      color: tone ?? C.text,
      fontFamily: MONO,
      fontWeight: 500,
      fontSize: size,
      whiteSpace: 'nowrap',
      scale: String(pop),
      opacity: Math.min(1, pop * 1.5),
    }}
  >
    {icon ? <Icon name={icon} size={size * 1.1} stroke={2.2} /> : null}
    {children}
  </div>
);

export const Experimental: React.FC<{size?: number}> = ({size = 26}) => (
  <span
    style={{
      fontFamily: MONO,
      fontWeight: 600,
      fontSize: size,
      letterSpacing: '0.05em',
      color: C.warn,
      border: `2px solid ${C.warn}88`,
      background: '#fbbf2418',
      borderRadius: 10,
      padding: `${size * 0.22}px ${size * 0.5}px`,
      whiteSpace: 'nowrap',
    }}
  >
    EXPERIMENTAL
  </span>
);

export const Button: React.FC<{children: React.ReactNode; primary?: boolean; size?: number; press?: number; full?: boolean; glow?: number}> = ({
  children,
  primary,
  size = 34,
  press = 0,
  full,
  glow = 0,
}) => (
  <div
    style={{
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      width: full ? '100%' : undefined,
      padding: `${size * 0.72}px ${size * 1.1}px`,
      borderRadius: 20,
      boxSizing: 'border-box',
      background: primary ? '#fff' : C.surface,
      color: primary ? C.bg : C.hi,
      border: `2px solid ${primary ? '#fff' : glow > 0.3 ? C.accent : C.lineHi}`,
      boxShadow: glow > 0 ? `0 0 ${50 * glow}px rgba(159,232,255,${0.45 * glow})` : undefined,
      fontFamily: SANS,
      fontWeight: 600,
      fontSize: size,
      whiteSpace: 'nowrap',
      scale: String(1 - press * 0.06),
    }}
  >
    {children}
  </div>
);

/** A tap on a touch screen: ring that grows out of (x, y). */
export const Tap: React.FC<{x: number; y: number; at: number}> = ({x, y, at}) => {
  const frame = useCurrentFrame();
  const t = ramp(frame, at, at + 16);
  if (frame < at - 8 || t >= 1) return null;
  return (
    <>
      <Abs x={x} y={y} center w={64} h={64} style={{borderRadius: 99, background: '#ffffffaa', opacity: ramp(frame, at - 8, at) * (1 - t)}} />
      <Abs x={x} y={y} center w={64 + t * 160} h={64 + t * 160} style={{borderRadius: 999, border: `5px solid ${C.accent}`, opacity: t > 0 ? 1 - t : 0}} />
    </>
  );
};

export const Cursor: React.FC<{x: number; y: number; press?: number}> = ({x, y, press = 0}) => (
  <svg width={62} height={62} viewBox="0 0 24 24" style={{position: 'absolute', left: x, top: y, scale: String(1 - press * 0.15)}}>
    <path d="M4 2.5l15 9-6.6 1.5L9 19.5z" fill="#fff" stroke={C.bg} strokeWidth="1.4" strokeLinejoin="round" />
  </svg>
);

/* ── QR code ───────────────────────────────────────────── */

/** A real, scannable QR code. `reveal` builds it up from one corner. */
export const QR: React.FC<{size: number; reveal?: number; value?: string}> = ({size, reveal = 1, value = REPO_URL}) => {
  const qr = useMemo(() => {
    const q = qrcode(0, 'L');
    q.addData(value);
    q.make();
    return q;
  }, [value]);
  const n = qr.getModuleCount();
  const quiet = 3;
  const total = n + quiet * 2;
  const cells: React.ReactNode[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      const order = (r + c) / (2 * n) + ((r * 7 + c * 13) % 10) / 60;
      const k = ramp(reveal * 1.3, order, order + 0.12);
      if (k <= 0) continue;
      const s = 1.02 * k;
      cells.push(<rect key={`${r}-${c}`} x={c + quiet + (1 - s) / 2} y={r + quiet + (1 - s) / 2} width={s} height={s} fill={C.bg} />);
    }
  }
  return (
    <svg width={size} height={size} viewBox={`0 0 ${total} ${total}`} style={{background: '#fff', borderRadius: size * 0.05, display: 'block'}}>
      {cells}
    </svg>
  );
};

/* ── Windows ───────────────────────────────────────────── */

export const Terminal: React.FC<{
  w: number;
  h: number;
  title?: string;
  size?: number;
  children: React.ReactNode;
}> = ({w, h, title = 'laptop', size = 32, children}) => (
  <div
    style={{
      width: w,
      height: h,
      borderRadius: 26,
      background: '#0a0f15',
      border: `2px solid ${C.lineHi}`,
      boxShadow: '0 40px 120px rgba(0,0,0,.55)',
      overflow: 'hidden',
      fontFamily: MONO,
      fontSize: size,
      lineHeight: 1.5,
      color: C.text,
      boxSizing: 'border-box',
    }}
  >
    <div style={{height: 60, display: 'flex', alignItems: 'center', gap: 12, padding: '0 26px', background: C.surface2, borderBottom: `2px solid ${C.line}`}}>
      {[0, 1, 2].map((i) => (
        <span key={i} style={{width: 18, height: 18, borderRadius: 18, background: C.lineHi}} />
      ))}
      <span style={{marginLeft: 14, fontSize: 26, color: C.muted}}>{title}</span>
    </div>
    <div style={{padding: '24px 32px', position: 'relative'}}>{children}</div>
  </div>
);

export const Command: React.FC<{text: string; at?: number; speed?: number; wrap?: boolean}> = ({text, at = 0, speed = 1.2, wrap}) => {
  const frame = useCurrentFrame();
  const out = typed(text, frame, at, speed);
  const done = out.length >= text.length;
  return (
    <div style={{whiteSpace: wrap ? 'pre-wrap' : 'pre', overflowWrap: 'anywhere', color: C.hi, fontWeight: 500}}>
      <span style={{color: C.accent}}>$ </span>
      {out}
      {!done || Math.floor(frame / 12) % 2 === 0 ? <span style={{background: C.accent, color: C.accent}}>{done ? '' : '_'}</span> : null}
    </div>
  );
};

export const Line: React.FC<{at: number; color?: string; style?: React.CSSProperties; children: React.ReactNode}> = ({at, color = C.soft, style, children}) => {
  const frame = useCurrentFrame();
  const t = ramp(frame, at, at + 6);
  return <div style={{opacity: t, translate: `0 ${(1 - t) * 10}px`, color, whiteSpace: 'pre', ...style}}>{children}</div>;
};

export const Phone: React.FC<{w: number; h: number; children: React.ReactNode}> = ({w, h, children}) => (
  <div
    style={{
      width: w,
      height: h,
      boxSizing: 'border-box',
      borderRadius: 68,
      padding: 14,
      background: '#1a242f',
      border: `2px solid ${C.lineHi}`,
      boxShadow: '0 50px 130px rgba(0,0,0,.6)',
    }}
  >
    <div
      style={{
        width: '100%',
        height: '100%',
        borderRadius: 54,
        overflow: 'hidden',
        position: 'relative',
        background: `radial-gradient(120% 70% at 50% 70%, #12212d 0%, ${C.bg} 65%)`,
        fontFamily: SANS,
        color: C.text,
      }}
    >
      <div style={{position: 'absolute', top: 16, left: '50%', width: 130, height: 32, marginLeft: -65, borderRadius: 20, background: '#000', zIndex: 5}} />
      {children}
    </div>
  </div>
);

export const Browser: React.FC<{w: number; h: number; children: React.ReactNode; url?: string}> = ({w, h, children, url = 'beamshare.onrender.com'}) => (
  <div
    style={{
      width: w,
      height: h,
      boxSizing: 'border-box',
      borderRadius: 26,
      overflow: 'hidden',
      border: `2px solid ${C.lineHi}`,
      background: `radial-gradient(120% 70% at 50% 62%, #0f1a24 0%, ${C.bg} 62%)`,
      boxShadow: '0 40px 120px rgba(0,0,0,.55)',
      fontFamily: SANS,
      color: C.text,
      position: 'relative',
    }}
  >
    <div style={{height: 66, display: 'flex', alignItems: 'center', gap: 12, padding: '0 24px', background: C.surface2, borderBottom: `2px solid ${C.line}`}}>
      {[0, 1, 2].map((i) => (
        <span key={i} style={{width: 18, height: 18, borderRadius: 18, background: C.lineHi}} />
      ))}
      <span style={{marginLeft: 14, flex: 1, fontFamily: MONO, fontSize: 25, color: C.muted, background: C.bg, borderRadius: 12, padding: '6px 20px'}}>{url}</span>
    </div>
    <div style={{position: 'absolute', left: 0, right: 0, top: 68, bottom: 0}}>{children}</div>
  </div>
);

export const FileCard: React.FC<{name: string; meta?: string; size?: number; icon?: IconName}> = ({name, meta, size = 34, icon = 'file'}) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: size * 0.55,
      padding: `${size * 0.6}px ${size * 0.8}px`,
      background: C.surface2,
      border: `2px solid ${C.accent2}`,
      borderRadius: 20,
      boxShadow: '0 0 60px rgba(159,232,255,.25)',
      whiteSpace: 'nowrap',
    }}
  >
    <Icon name={icon} size={size * 1.5} color={C.accent} />
    <div>
      <div style={{fontFamily: SANS, fontWeight: 600, fontSize: size, color: C.hi}}>{name}</div>
      {meta ? <div style={{fontFamily: MONO, fontSize: size * 0.76, color: C.muted}}>{meta}</div> : null}
    </div>
  </div>
);

/* ── Drawn photos ──────────────────────────────────────── */

const skies = [
  ['#ffb37a', '#ff6f91', '#5a3d6b', '#fff1c9'],
  ['#8fd3f4', '#4a90d9', '#1e4c6b', '#ffffff'],
  ['#f6d365', '#fda085', '#7a4a3a', '#fffbe6'],
  ['#a8e6cf', '#56b39a', '#1f5a4d', '#fdfcdc'],
  ['#c3a6ff', '#6f7bf7', '#2c2f6b', '#ffe9f3'],
  ['#ffd1dc', '#c98bb9', '#5d3a66', '#ffffff'],
  ['#9be7ff', '#3fb0c9', '#12505f', '#fff6d5'],
  ['#ffe29a', '#f39c6b', '#8a3f3f', '#fff7e0'],
  ['#b5d8ff', '#7298d8', '#293f6e', '#ffffff'],
];

export const Photo: React.FC<{i: number; w: number; h: number; style?: React.CSSProperties}> = ({i, w, h, style}) => {
  const [a, b, land, sun] = skies[i % skies.length];
  const s = (i * 37) % 50;
  return (
    <svg width={w} height={h} viewBox="0 0 120 90" preserveAspectRatio="xMidYMid slice" style={{display: 'block', borderRadius: 16, ...style}}>
      <defs>
        <linearGradient id={`sky${i}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={b} />
          <stop offset="1" stopColor={a} />
        </linearGradient>
      </defs>
      <rect width="120" height="90" fill={`url(#sky${i})`} />
      <circle cx={30 + s} cy={20 + (s % 9)} r="9" fill={sun} />
      <path d={`M0 ${64 - (s % 9)} L${22 + (s % 14)} 40 L${46 + (s % 8)} 62 L${72 + (s % 12)} 36 L120 68 V90 H0z`} fill={land} opacity=".72" />
      <path d={`M0 76 C 30 ${64 + (s % 8)}, 70 ${84 - (s % 10)}, 120 70 V90 H0z`} fill={land} />
    </svg>
  );
};
