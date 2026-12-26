const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http');
const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');

const resource = resourceFromAttributes({
  [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || 'sitemedic-demo-app',
  [ATTR_SERVICE_VERSION]: process.env.SERVICE_VERSION || '1.0.0',
});

const dtEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const dtHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS
  ? Object.fromEntries(
      process.env.OTEL_EXPORTER_OTLP_HEADERS.split(',').map(h => h.split('='))
    )
  : {};

const traceExporter = new OTLPTraceExporter({
  url: dtEndpoint ? `${dtEndpoint}/v1/traces` : undefined,
  headers: dtHeaders,
});

const metricExporter = new OTLPMetricExporter({
  url: dtEndpoint ? `${dtEndpoint}/v1/metrics` : undefined,
  headers: dtHeaders,
});

const sdk = new NodeSDK({
  resource,
  traceExporter,
  metricReaders: [
    new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 15000,
    }),
  ],
  instrumentations: [getNodeAutoInstrumentations()],
});

sdk.start();

// Flush telemetry, then exit. A SIGTERM handler replaces Node's default exit,
// so without process.exit the container would wait for its kill timeout.
process.once('SIGTERM', () => {
  sdk.shutdown()
    .catch(err => console.error('OpenTelemetry shutdown failed:', err))
    .finally(() => process.exit(0));
});
