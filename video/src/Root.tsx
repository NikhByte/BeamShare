import {Composition} from 'remotion';
import {Showcase, SHOWCASE_DURATION} from './Showcase';
import './theme';

export const RemotionRoot = () => (
  <>
    <Composition id="ReadmeDemo" component={Showcase} width={1920} height={1080} fps={30} durationInFrames={SHOWCASE_DURATION} />
    <Composition id="SocialDemo" component={Showcase} width={1080} height={1920} fps={30} durationInFrames={SHOWCASE_DURATION} />
  </>
);
