import type { PubSub, Subscription, Topic } from '@google-cloud/pubsub';
import type { Logger, SubscriptionOptions } from './types';
import { safeLog } from './observability';

const DEFAULT_SETUP_TIMEOUT_MS = 10000;

/**
 * Bounds a PubSub client call that would otherwise have no timeout of its
 * own. A gRPC call issued on a connection that went silently dead (e.g.
 * after a network interruption) can hang indefinitely rather than
 * rejecting - without this, resource setup during `start()` could block
 * the entire message bus (and anything awaiting it) forever.
 */
const withSetupTimeout = <T>(
  promise: Promise<T>,
  operation: string,
  timeoutMs: number,
): Promise<T> => {
  let timeoutHandle: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`${operation} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timeoutHandle.unref?.();
    }),
  ]).finally(() => clearTimeout(timeoutHandle));
};

/**
 * Get command topic name
 */
export function getCommandTopicName(
  commandType: string,
  prefix = 'emmett',
): string {
  return `${prefix}-cmd-${commandType}`;
}

/**
 * Get event topic name
 */
export function getEventTopicName(
  eventType: string,
  prefix = 'emmett',
): string {
  return `${prefix}-evt-${eventType}`;
}

/**
 * Get command subscription name
 */
export function getCommandSubscriptionName(
  commandType: string,
  instanceId: string,
  prefix = 'emmett',
): string {
  return `${prefix}-cmd-${commandType}-${instanceId}`;
}

/**
 * Get event subscription name
 */
export function getEventSubscriptionName(
  eventType: string,
  subscriptionId: string,
  prefix = 'emmett',
): string {
  return `${prefix}-evt-${eventType}-${subscriptionId}`;
}

/**
 * Get or create a topic
 *
 * @param pubsub - PubSub client
 * @param topicName - Name of the topic
 * @param timeoutMs - Maximum time to wait for each underlying call
 * @returns The topic instance
 */
export async function getOrCreateTopic(
  pubsub: PubSub,
  topicName: string,
  timeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
): Promise<Topic> {
  const topic = pubsub.topic(topicName);

  try {
    const [exists] = await withSetupTimeout(
      topic.exists(),
      `Checking topic ${topicName} exists`,
      timeoutMs,
    );

    if (!exists) {
      try {
        await withSetupTimeout(
          topic.create(),
          `Creating topic ${topicName}`,
          timeoutMs,
        );
      } catch (createError) {
        // Ignore ALREADY_EXISTS errors (race condition)
        if ((createError as { code?: number }).code !== 6) {
          throw createError;
        }
      }
    }

    return topic;
  } catch (error) {
    throw new Error(
      `Failed to get or create topic ${topicName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// The API returns the seconds of a duration as a number, a string or a Long
type Seconds = number | string | { toNumber(): number };
type DurationLike = { seconds?: Seconds | null } | null | undefined;

const secondsOf = (duration: DurationLike): number | undefined => {
  const seconds = duration?.seconds;

  if (seconds === undefined || seconds === null) return undefined;
  if (typeof seconds === 'number') return seconds;
  if (typeof seconds === 'string') return Number(seconds);

  return seconds.toNumber();
};

/**
 * Brings the retry and dead letter policy of a subscription that already exists to the declared
 * one. Only what the caller declares is compared and changed. A failure (for example, an identity
 * that cannot update subscriptions) is logged with the declared and the current values and does
 * not stop the bus, since the subscription still works with the policy it has.
 */
async function applyPolicyToExistingSubscription(
  subscription: Subscription,
  subscriptionName: string,
  options: SubscriptionOptions,
  timeoutMs: number,
  pubsub: PubSub | undefined,
  logger: Logger | undefined,
): Promise<void> {
  const declaredRetry = options.retryPolicy;
  const declaredDeadLetter = options.deadLetterPolicy;

  if (!declaredRetry && !declaredDeadLetter) {
    return;
  }

  let current: Record<string, unknown> | undefined;

  try {
    const [metadata] = await withSetupTimeout(
      subscription.getMetadata(),
      `Reading subscription ${subscriptionName}`,
      timeoutMs,
    );
    current = metadata as unknown as Record<string, unknown>;

    const currentRetry = current.retryPolicy as
      | { minimumBackoff?: DurationLike; maximumBackoff?: DurationLike }
      | null
      | undefined;
    const currentDeadLetter = current.deadLetterPolicy as
      | { deadLetterTopic?: string | null; maxDeliveryAttempts?: number | null }
      | null
      | undefined;

    const changes: Record<string, unknown> = {};

    if (declaredRetry) {
      const currentMin = secondsOf(currentRetry?.minimumBackoff);
      const currentMax = secondsOf(currentRetry?.maximumBackoff);
      const min = declaredRetry.minimumBackoff?.seconds ?? currentMin;
      const max = declaredRetry.maximumBackoff?.seconds ?? currentMax;

      if (min !== currentMin || max !== currentMax) {
        changes.retryPolicy = {
          ...(min !== undefined && { minimumBackoff: { seconds: min } }),
          ...(max !== undefined && { maximumBackoff: { seconds: max } }),
        };
      }
    }

    if (declaredDeadLetter) {
      let deadLetterTopic = declaredDeadLetter.deadLetterTopic;
      if (deadLetterTopic && pubsub) {
        const shortName = deadLetterTopic.split('/').pop() as string;
        deadLetterTopic = (await getOrCreateTopic(pubsub, shortName, timeoutMs))
          .name;
      }

      const currentTopic = currentDeadLetter?.deadLetterTopic ?? undefined;
      const currentAttempts =
        currentDeadLetter?.maxDeliveryAttempts ?? undefined;
      const topicWanted = deadLetterTopic ?? currentTopic;
      const attemptsWanted =
        declaredDeadLetter.maxDeliveryAttempts ?? currentAttempts;

      if (topicWanted !== currentTopic || attemptsWanted !== currentAttempts) {
        changes.deadLetterPolicy = {
          ...(topicWanted && { deadLetterTopic: topicWanted }),
          ...(attemptsWanted !== undefined && {
            maxDeliveryAttempts: attemptsWanted,
          }),
        };
      }
    }

    if (Object.keys(changes).length === 0) {
      return;
    }

    await withSetupTimeout(
      subscription.setMetadata(
        changes as Parameters<Subscription['setMetadata']>[0],
      ),
      `Updating subscription ${subscriptionName}`,
      timeoutMs,
    );

    safeLog.info(logger, 'Subscription policy updated to the declared one', {
      subscription: subscriptionName,
      changes,
    });
  } catch (error) {
    safeLog.warn(
      logger,
      'Subscription exists with a policy different from the declared one and it was not updated',
      {
        subscription: subscriptionName,
        declared: {
          retryPolicy: declaredRetry,
          deadLetterPolicy: declaredDeadLetter,
        },
        current: {
          retryPolicy: current?.retryPolicy,
          deadLetterPolicy: current?.deadLetterPolicy,
        },
        err: error,
      },
    );
  }
}

/**
 * Get or create a subscription
 *
 * A subscription that already exists keeps what it has, except for the retry and dead letter
 * policy: when the options declare one, it is compared with the stored policy and updated if it
 * differs (see {@link applyPolicyToExistingSubscription}). The acknowledgement deadline is not
 * changed on an existing subscription.
 *
 * @param topic - The topic to subscribe to
 * @param subscriptionName - Name of the subscription
 * @param options - Subscription options
 * @param timeoutMs - Maximum time to wait for each underlying call
 * @param pubsub - PubSub client. When given and a dead letter topic is configured, that topic
 *   is created if missing and referenced by its fully qualified name, as the API requires.
 * @param logger - Optional logger. It receives the update of a policy, or the warning when the
 *   update failed.
 * @returns The subscription instance
 */
export async function getOrCreateSubscription(
  topic: Topic,
  subscriptionName: string,
  options?: SubscriptionOptions,
  timeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
  pubsub?: PubSub,
  logger?: Logger,
): Promise<Subscription> {
  // The client options (flow control, client-side ack deadline) belong to this process, not to
  // the stored subscription, so they are passed on every call, whether it exists or not
  const subscription = options?.subscriber
    ? topic.subscription(subscriptionName, options.subscriber)
    : topic.subscription(subscriptionName);

  try {
    const [exists] = await withSetupTimeout(
      subscription.exists(),
      `Checking subscription ${subscriptionName} exists`,
      timeoutMs,
    );

    if (!exists) {
      let deadLetterTopic = options?.deadLetterPolicy?.deadLetterTopic;
      if (deadLetterTopic && pubsub) {
        // Accept both a plain topic name and a fully qualified one (projects/<p>/topics/<t>)
        const shortName = deadLetterTopic.split('/').pop() as string;
        deadLetterTopic = (await getOrCreateTopic(pubsub, shortName, timeoutMs))
          .name;
      }

      const config = {
        ...(options?.ackDeadlineSeconds && {
          ackDeadlineSeconds: options.ackDeadlineSeconds,
        }),
        ...(options?.retryPolicy && {
          retryPolicy: {
            ...(options.retryPolicy.minimumBackoff && {
              minimumBackoff: options.retryPolicy.minimumBackoff,
            }),
            ...(options.retryPolicy.maximumBackoff && {
              maximumBackoff: options.retryPolicy.maximumBackoff,
            }),
          },
        }),
        ...(options?.deadLetterPolicy && {
          deadLetterPolicy: {
            ...(deadLetterTopic && { deadLetterTopic }),
            ...(options.deadLetterPolicy.maxDeliveryAttempts && {
              maxDeliveryAttempts: options.deadLetterPolicy.maxDeliveryAttempts,
            }),
          },
        }),
      };

      try {
        await withSetupTimeout(
          subscription.create(config),
          `Creating subscription ${subscriptionName}`,
          timeoutMs,
        );
      } catch (createError) {
        // Ignore ALREADY_EXISTS errors (race condition)
        if ((createError as { code?: number }).code !== 6) {
          throw createError;
        }
      }
    } else if (options) {
      await applyPolicyToExistingSubscription(
        subscription,
        subscriptionName,
        options,
        timeoutMs,
        pubsub,
        logger,
      );
    }

    return subscription;
  } catch (error) {
    throw new Error(
      `Failed to get or create subscription ${subscriptionName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Delete a subscription
 *
 * @param subscription - The subscription to delete
 * @param logger - Optional logger for observability
 */
export async function deleteSubscription(
  subscription: Subscription,
  logger?: Logger,
): Promise<void> {
  try {
    const [exists] = await subscription.exists();

    if (exists) {
      await subscription.delete();
    }
  } catch (error) {
    // Log but don't throw - cleanup is best effort
    safeLog.warn(logger, 'Failed to delete subscription', error);
  }
}

/**
 * Delete multiple subscriptions
 *
 * @param subscriptions - Array of subscriptions to delete
 * @param logger - Optional logger for observability
 */
export async function deleteSubscriptions(
  subscriptions: Subscription[],
  logger?: Logger,
): Promise<void> {
  await Promise.all(
    subscriptions.map((sub) => deleteSubscription(sub, logger)),
  );
}
