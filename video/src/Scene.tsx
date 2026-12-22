import React from 'react';
import {AbsoluteFill, Interactive, InteractivitySchema, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {Box, BoxContext, Logo, ramp, useSprings} from './kit';
import {C, SANS} from './theme';

type Props = {
  readonly headline: string;
  readonly subtext: string;
  /** Where the text goes in 16:9. In 9:16 it is always above the mockup. */
  readonly layout: 'left' | 'right' | 'top';
  readonly brand?: boolean;
  readonly children: React.ReactNode;
};

const SceneInner: React.FC<Props> = ({headline, subtext, layout, brand, children}) => {
  const {width, height} = useVideoConfig();
  const s = useSprings();
  const frame = useCurrentFrame();
  const v = height > width;
  const top = v || layout === 'top';
  const box: Box = v ? {w: 920, h: 960, v} : layout === 'top' ? {w: 1680, h: 600, v} : {w: 900, h: 860, v};
  const text: React.CSSProperties = v
    ? {left: 80, top: 170, width: 920, height: 500, justifyContent: 'flex-start'}
    : layout === 'top'
      ? {left: 120, top: 100, width: 1740, height: 300, justifyContent: 'flex-start'}
      : {left: layout === 'left' ? 110 : 1080, top: 110, width: 760, height: 860, justifyContent: 'center'};
  const visual = v ? {left: 80, top: 760} : layout === 'top' ? {left: 120, top: 420} : {left: layout === 'left' ? 920 : 100, top: 110};
  const size = v ? 112 : top ? 108 : 116;
  return (
    <AbsoluteFill>
      <div style={{position: 'absolute', display: 'flex', flexDirection: 'column', gap: v ? 34 : 36, fontFamily: SANS, ...text}}>
        {brand ? <div style={{marginBottom: v ? 10 : 0}}><Logo size={v ? 58 : 50} draw={ramp(frame, 0, 24)} /></div> : null}
        <div style={{fontWeight: 720, fontSize: size, lineHeight: 1.02, letterSpacing: '-0.04em', color: C.hi, textWrap: 'balance'}}>
          {headline.split(' ').map((word, i) => {
            const k = s(4 + i * 2, {damping: 20, stiffness: 150});
            return (
              <React.Fragment key={i}>
                <span style={{display: 'inline-block', opacity: Math.min(1, k * 1.4), translate: `0 ${(1 - k) * 60}px`}}>{word}</span>{' '}
              </React.Fragment>
            );
          })}
        </div>
        <div
          style={{
            fontWeight: 480,
            fontSize: v ? 54 : 50,
            lineHeight: 1.28,
            color: C.soft,
            textWrap: 'balance',
            opacity: interpolate(frame, [12, 22], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'}),
          }}
        >
          {subtext}
        </div>
      </div>
      <div style={{position: 'absolute', width: box.w, height: box.h, ...visual}}>
        <BoxContext.Provider value={box}>{children}</BoxContext.Provider>
      </div>
    </AbsoluteFill>
  );
};

/** One scene. Headline and subtext can be edited in Remotion Studio. */
export const Scene = Interactive.create({
  Component: SceneInner,
  layout: 'absolute-fill',
  schema: {
    headline: {type: 'string', default: '', description: 'Headline (under 6 words)'},
    subtext: {type: 'string', default: '', description: 'Subtext (under 10 words)'},
  } as const satisfies InteractivitySchema,
});
