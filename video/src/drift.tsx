import React from 'react';
import {AbsoluteFill, interpolate} from 'remotion';
import type {TransitionPresentation, TransitionPresentationComponentProps} from '@remotion/transitions';

type DriftProps = {axis: 'x' | 'y'};

/** The old scene leaves before the new one is visible, so text never overlaps. */
const DriftPresentation: React.FC<TransitionPresentationComponentProps<DriftProps>> = ({
  children,
  presentationDirection,
  presentationProgress: p,
  passedProps: {axis},
}) => {
  const entering = presentationDirection === 'entering';
  const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;
  const opacity = entering ? interpolate(p, [0.45, 0.9], [0, 1], clamp) : interpolate(p, [0, 0.45], [1, 0], clamp);
  const move = entering ? (1 - p) * 140 : p * -140;
  return <AbsoluteFill style={{opacity, translate: axis === 'x' ? `${move}px 0` : `0 ${move}px`}}>{children}</AbsoluteFill>;
};

export const drift = (axis: 'x' | 'y'): TransitionPresentation<DriftProps> => ({component: DriftPresentation, props: {axis}});
