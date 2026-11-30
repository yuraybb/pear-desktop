import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { backend } from './backend';
import { onMenu } from './menu';
import { renderer } from './renderer';
import { defaultConfig, type TwitchSongRequestsConfig } from './types';

export type { TwitchSongRequestsConfig } from './types';

export default createPlugin<
  unknown,
  unknown,
  unknown,
  TwitchSongRequestsConfig
>({
  name: () => t('plugins.twitch-song-requests.name'),
  description: () => t('plugins.twitch-song-requests.description'),
  restartNeeded: false,
  config: defaultConfig,
  menu: onMenu,
  backend,
  renderer,
});
