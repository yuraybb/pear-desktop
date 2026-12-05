import { t } from '@/i18n';

import { sayInChat, withMention } from './chat';
import { state } from './state';
import { errorMessage, key, warn } from './utils';

import type { EnqueueOutcome } from './request-queue';
import type { ChannelPointRedemption } from './twitch/eventsub';
import type { AddRequestResult, RequestSource } from './types';

/** EventSub is at-least-once, so redemptions must be handled once. */
const HANDLED_REDEMPTION_TTL_MS = 10 * 60_000;
const handledRedemptions = new Map<string, number>();

const isDuplicateRedemption = (id: string): boolean => {
  const now = Date.now();

  for (const [redemptionId, at] of handledRedemptions) {
    if (now - at >= HANDLED_REDEMPTION_TTL_MS) {
      handledRedemptions.delete(redemptionId);
    }
  }

  if (handledRedemptions.has(id)) return true;

  handledRedemptions.set(id, now);
  return false;
};

export type EnqueueRequest = (
  userLogin: string,
  displayName: string,
  query: string,
  source: RequestSource,
  options?: { key?: string; priority?: boolean },
) => EnqueueOutcome<AddRequestResult>;

const fulfillRedemption = async (
  redemption: ChannelPointRedemption,
): Promise<void> => {
  if (!state.config.channelPointsFulfill || !state.api) return;

  const scopes = state.api.getIdentity()?.scopes ?? [];
  if (!scopes.includes('channel:manage:redemptions')) return;

  try {
    await state.api.updateRedemptionStatus(
      redemption.broadcasterUserId,
      redemption.rewardId,
      redemption.id,
      'FULFILLED',
    );
  } catch (error) {
    warn('Failed to fulfill channel point redemption:', errorMessage(error));
  }
};

const cancelRedemption = async (
  redemption: ChannelPointRedemption,
): Promise<void> => {
  if (!state.config.channelPointsCancelOnFailure || !state.api) return;

  const scopes = state.api.getIdentity()?.scopes ?? [];
  if (!scopes.includes('channel:manage:redemptions')) return;

  try {
    await state.api.updateRedemptionStatus(
      redemption.broadcasterUserId,
      redemption.rewardId,
      redemption.id,
      'CANCELED',
    );
  } catch (error) {
    warn('Failed to cancel channel point redemption:', errorMessage(error));
  }
};

export const createRedemptionHandler =
  (enqueue: EnqueueRequest) =>
  async (redemption: ChannelPointRedemption): Promise<void> => {
    if (!state.config.channelPointsEnabled) return;

    const expectedTitle = state.config.channelPointsRewardTitle
      .trim()
      .toLowerCase();
    if (!expectedTitle) return;

    if (redemption.rewardTitle.trim().toLowerCase() !== expectedTitle) {
      return;
    }

    if (isDuplicateRedemption(redemption.id)) return;

    const query = redemption.userInput.trim();
    if (!query) {
      if (state.config.announceInChat) {
        sayInChat(
          withMention(
            redemption.userName,
            t(key('chat.reward-needs-song'), { user: redemption.userName }),
          ),
        );
      }
      await cancelRedemption(redemption);
      return;
    }

    const outcome = enqueue(
      redemption.userLogin,
      redemption.userName,
      query,
      'channel_points',
      { key: `redemption:${redemption.id}` },
    );

    if (!outcome.queued) {
      if (state.config.announceInChat) {
        sayInChat(withMention(redemption.userName, t(key('chat.busy'))));
      }
      await cancelRedemption(redemption);
      return;
    }

    const result = await outcome.done;

    // Dropped by a queue reset, so the viewer gets their points back.
    if (!result) {
      await cancelRedemption(redemption);
      return;
    }

    if (state.config.announceInChat) {
      sayInChat(withMention(redemption.userName, result.message));
    }

    if (result.ok) {
      await fulfillRedemption(redemption);
    } else {
      await cancelRedemption(redemption);
    }
  };
