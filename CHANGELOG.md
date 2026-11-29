# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0] - 2026-11-29

### Added

- The retry and dead letter policy declared for a subscription that already exists is applied to it. On `start()`, when `retryPolicy` or `deadLetterPolicy` is declared (in the `subscriptionOptions` of the bus or in `subscribeWithOptions`), the stored policy is compared with the declared one and updated if it differs. Only what is declared is compared. If the update fails, a warning with the declared and the stored policy is logged and the bus goes on. Before, the policy was applied only when the subscription was created, so a service that added it later kept the policy of the old subscription (a deployed service redelivered a failing message at once: 465 error records in 3 minutes).
- `getOrCreateSubscription` takes an optional logger as its sixth argument.
- `getMetadata` and `setMetadata` on the in-memory subscription of `/testing`, and the retry policy kept by `create`.

## [0.8.0] - 2026-11-09

### Added

- `publishTimeoutMs` config: the time limit of each Pub/Sub client call of a publication (the check of the topic, its creation and the publish), retries included. Without it the client defaults apply, under which a publish that keeps failing is retried for 60 seconds plus the wait for the last attempt (about 80 seconds measured against an address where nothing answers). A publication inside a request with a deadline of its own, such as one behind a gateway, needs a shorter limit. An integration test with the real client checks that a publication fails within the limit.
- `getMetadata` and `delete` on the in-memory topic of `/testing`; publishing to a deleted topic fails with NOT_FOUND.
- Unit tests of the tracing context with an OpenTelemetry SDK registered (`@opentelemetry/sdk-trace-base` and `@opentelemetry/context-async-hooks` as development dependencies).

### Changed

- Topic objects are kept by the bus, as the client documentation recommends, and a topic is checked, and created with `autoCreateResources`, on its first publication only, instead of on every publication. A publish that fails with NOT_FOUND because the topic was deleted after the check checks it again and publishes once more. The check uses `topic.getMetadata()` instead of `topic.exists()`, so it can take the publish timeout; a Pub/Sub double passed as `pubsub` needs `getMetadata` on its topics (the `InMemoryPubSub` of `/testing` has it).
- The `shopping-cart` example uses the `InMemoryPubSub` of `/testing` instead of a fake of its own.

### Fixed

- Handlers run with the handling span (`emmett.pubsub.handle_event`, `emmett.pubsub.handle_command`) active. Before, what a handler did was traced outside the trace of the message: the spans of an event store append made by a subscriber, for example, joined the trace of `emmett.pubsub.start`, active when the listener was attached.
- A message without a valid `traceparent` starts a trace of its own instead of joining the context active when the listener was attached.
- The publication span is active while the message is published, so the spans of the Pub/Sub client (`enableOpenTelemetryTracing`) are its children.

## [0.7.0] - 2026-11-08

### Changed

- A handler failure is acknowledged (dropped) only when the error is an `EmmettError`, and the message text no longer decides anything. Any other error is retried, whatever its message says. Before, a plain `Error` whose message contained "validation", "invalid", "not found" or "already exists" was acknowledged, so a failure such as an authentication error about an invalid credential was lost without reaching the dead letter topic. Handlers that relied on throwing a plain `Error` with one of those texts to discard a message must throw an `EmmettError` instead. In the other direction, an `EmmettError` whose message contained "network", "timeout", "econnrefused", "enotfound" or "unavailable" was retried; it is now acknowledged like any other `EmmettError`.
- ESLint 9 with a flat config (`eslint.config.mjs`) replaces the unused `.eslintrc.json`. `npm run lint` and `npm run format:check` pass and run in the build and test workflow, and the sources and tests were reformatted with Prettier.

## [0.6.0] - 2026-11-04

### Added

- `subscriptionId` config on the bus, normally the service name. With it, `subscribe` names the Pub/Sub subscription `<topicPrefix>-evt-<EventType>-<subscriptionId>`: it survives restarts (events published while the service was down are delivered), replicas of the service share it (an event normally goes to one replica, but can be delivered again, so handlers must be idempotent), and all handlers of the service for one event type run on the one subscription. Without it the previous behavior is kept (random id per subscriber, nothing survives a restart) and a warning is logged outside the emulator.
- `subscribeWithOptions(handler, eventTypes, options)` for the uncommon cases: a `subscriptionId` other than the bus one, `fanOut` (every replica receives every event, for example to keep an in-memory cache current), a per-subscriber `topicPrefix` and per-subscriber `deadLetterPolicy` and `retryPolicy`.
- Handlers receive `metadata.messageId`. A `metadata.messageId` already present on the published event (for example the event store one) is used as the envelope id, so it is stable across publications.
- `messageId`, `schemaVersion` and `traceparent` are published as message attributes and read back into the handler metadata (`deserializeWithMetadata`). The handling span uses the received `traceparent` as remote parent.
- The dead letter topic is created when a subscription declares one, and referenced by its fully qualified name.
- `subscriptionOptions.subscriber` passes the Pub/Sub client subscriber options through (flow control, client-side acknowledgement deadline). They apply to the process and are not stored on the subscription.
- `@emmett-community/emmett-google-pubsub/testing` entry exporting `InMemoryPubSub` and `createInMemoryMessageBus`. The fake models competing consumers on one subscription and redelivery to a dead letter topic.

### Fixed

- `schedule` no longer turns a publish failure into an unhandled promise rejection: it is logged.
- Publishing no longer fails when another publisher creates the topic between the existence check and `topic.create()` (ALREADY_EXISTS).

### Deprecated

- `schedule` and `dequeue`: in emulator mode they keep messages in memory, and against real Pub/Sub `schedule` publishes at once to a `<topicPrefix>-scheduled-messages` topic that nothing consumes, because Pub/Sub has no delayed delivery. Messages are never delivered at the requested time. Use a scheduling service such as Cloud Scheduler or Cloud Tasks instead.

## [0.5.0] - 2026-09-27

### Added

- Subscription liveness watchdog that periodically checks each subscription is still reachable and transparently recreates it (and its topic, if that was also lost) if a check fails. New `watchdog` option in `SubscriptionOptions`, enabled by default.
- `setupTimeoutMs` option in `SubscriptionOptions` bounding how long topic/subscription existence checks and creation may take during `start()`.

### Fixed

- The underlying streaming-pull connection could go silently dead after a network interruption (e.g. an idle NAT/firewall timeout) without ever emitting the subscription's `error` event, leaving message delivery stopped permanently until the process was restarted. The watchdog now detects and recovers from this.
- Topic/subscription setup calls (`exists`, `create`) had no timeout of their own: a dead connection at `start()` time could block the entire message bus - and anything awaiting it - from ever starting.

## [0.4.0] - 2026-01-15

### Changed

- Shopping cart example now pins the Firebase emulator service to `linux/amd64`, enables `LOG_HTTP_ENABLED`, and keeps the emulated stack healthy for modern development machines.
- Example dependencies were updated to the latest `@emmett-community` bundles (Express/OpenAPI, Firestore, Realtime DB, Observability) along with `firebase-admin`/`pino-http`, matching the node 18+ runtime in this release.
- Example wiring of the Firestore event store now wraps `getFirestoreEventStore` with `asEventStore` before passing it to `wireRealtimeDBProjections`, keeping TypeScript satisfied while reusing the shared projections.

## [0.3.0] - 2025-12-31

### Added

- OpenTelemetry tracing spans for key operations (`start`, `close`, `send_command`, `publish_event`, `handle_command`, `handle_event`)
- Optional `Logger` interface compatible with Pino, Winston, and console
- New `observability` option in `PubSubMessageBusConfig` for opt-in logging
- New dependency `@opentelemetry/api`

### Changed

- Replaced `console.*` logging with optional structured logging via `safeLog` helper
- Package now operates silently by default (opt-in logging model)
- Functions `handleCommandMessage`, `handleEventMessage`, `createMessageListener`, `deleteSubscription`, and `deleteSubscriptions` now accept optional `logger` parameter

## [0.2.0] - 2025-12-27

### Added

- In-memory PubSub test helper for integration tests
- Testcontainers-based E2E coverage for PubSub message bus
- Firebase emulator configs under `test/support/firebase`
- GitHub Actions workflows for build/test and publish
- In-memory Firestore/Realtime DB/PubSub helpers for shopping-cart integration tests
- Example Firebase configs under `examples/shopping-cart/test/support/firebase`

### Changed

- Integration tests now use in-memory PubSub
- Example E2E tests run against Firebase emulators via Testcontainers
- Example docker-compose uses `myfstartup/firebase-emulator-suite:15` image
- Example OpenAPI spec moved under `examples/shopping-cart/src`
- Example Firebase configs moved under `examples/shopping-cart/test/support/firebase`
- Example dependencies updated to Emmett 0.2.0 packages

### Removed

- `examples/shopping-cart/Dockerfile.firebase`
- `examples/shopping-cart/.env.example`

## [0.1.0] - 2024-12-18

### Added

- Initial package setup and configuration
- Type definitions for PubSub message bus (`PubSubMessageBusConfig`, `SubscriptionOptions`, `PubSubMessageEnvelope`)
- Message serialization/deserialization with Date handling
- Topic and subscription management utilities
- Full MessageBus implementation with command/event routing
- Dual-mode scheduler (production Cloud Scheduler + emulator in-memory)
- Lifecycle management (`start()`, `close()`, `isStarted()`)
- Producer-only mode (send/publish without start)
- 91 unit tests (95%+ coverage)
- 46 integration tests (100% passing)
- Shopping cart example demonstrating drop-in replacement for in-memory message bus
- PubSub emulator UI integration in docker-compose
- Complete documentation (API, Architecture, Examples)

### Fixed

- Message kind classification bug where events with "command" in name were misclassified
- Race conditions in topic/subscription creation (ALREADY_EXISTS errors)
- Event subscriber isolation (each subscriber gets own subscription)
