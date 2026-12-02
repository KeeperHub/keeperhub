// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import { init } from "@sentry/nextjs";
import { scrubSentryEvent } from "@/lib/rpc/scrub-sentry-event";

const { SENTRY_DSN, SENTRY_ENVIRONMENT } = process.env;

// Performance-trace sampling is env-driven (SENTRY_TRACES_SAMPLE_RATE) and
// defaults to 0.1 to cap cost/volume in production. This only samples
// performance traces - error events are always captured. Set the env var per
// environment (e.g. 1 in staging) to override.
const tracesEnv = process.env.SENTRY_TRACES_SAMPLE_RATE;
const tracesSampleRate =
  tracesEnv && Number.isFinite(Number(tracesEnv)) ? Number(tracesEnv) : 0.1;

if (SENTRY_DSN) {
  init({
    dsn: SENTRY_DSN,
    environment: SENTRY_ENVIRONMENT,

    tracesSampleRate,

    // Enable logs to be sent to Sentry
    enableLogs: true,

    // Replaces sendDefaultPii: no cookies or request bodies (the SDK still
    // reads incoming bodies, so scrubSentryEvent drops request.data). The SDK
    // filters query strings, and headers only on span attributes; headers on
    // error events are redacted by the field-name rule in scrubSentryEvent.
    // User IP stays on.
    dataCollection: {
      cookies: false,
      httpBodies: [],
    },

    // captureException receives the raw SDK error, so a provider URL inlined
    // into its message (viem's HttpRequestError does this) would otherwise
    // reach Sentry with the API key intact. The Loki path already scrubs via
    // buildErrPayload; this is the equivalent for the Sentry path.
    beforeSend(event) {
      return scrubSentryEvent(event) ? event : null;
    },
    // Transactions carry request headers and RPC span URLs too.
    beforeSendTransaction(event) {
      return scrubSentryEvent(event) ? event : null;
    },
  });
}
