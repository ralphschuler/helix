import type { EventEnvelope } from '@helix/contracts';
import {
  Kafka,
  logLevel,
  type Producer,
  type ProducerRecord,
} from 'kafkajs';

import type {
  RuntimeEventProducer,
  RuntimeOutboxPublishMessage,
} from './outbox-publisher.js';

const defaultClientId = 'helix-runtime-workers';
const defaultRedpandaHost = '127.0.0.1';
const defaultRedpandaPort = 9_092;
const defaultFailureBackoffMs = 5_000;

export type KafkaProducerClient = Pick<Producer, 'connect' | 'disconnect' | 'send'>;

export interface KafkaRuntimeEventProducerOptions {
  readonly brokers?: readonly string[];
  readonly clientId?: string;
  readonly ssl?: boolean;
  readonly allowAutoTopicCreation?: boolean;
  readonly connectionTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly failureBackoffMs?: number;
  readonly producer?: KafkaProducerClient;
  readonly now?: () => number;
}

export interface KafkaRuntimeEnvironment {
  readonly HELIX_KAFKA_BROKERS?: string | undefined;
  readonly HELIX_KAFKA_CLIENT_ID?: string | undefined;
  readonly HELIX_KAFKA_SSL?: string | undefined;
  readonly HELIX_KAFKA_AUTO_CREATE_TOPICS?: string | undefined;
  readonly HELIX_KAFKA_CONNECTION_TIMEOUT_MS?: string | undefined;
  readonly HELIX_KAFKA_REQUEST_TIMEOUT_MS?: string | undefined;
  readonly HELIX_KAFKA_FAILURE_BACKOFF_MS?: string | undefined;
  readonly HELIX_REDPANDA_HOST?: string | undefined;
  readonly HELIX_REDPANDA_KAFKA_PORT?: string | undefined;
}

/**
 * KafkaJS adapter for the durable runtime outbox.
 *
 * The public payload follows @helix/contracts' EventEnvelope. Delivery remains
 * at-least-once: event consumers must deduplicate by the stable envelope id.
 */
export class KafkaRuntimeEventProducer implements RuntimeEventProducer {
  private readonly producer: KafkaProducerClient;
  private readonly failureBackoffMs: number;
  private readonly now: () => number;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private disconnectPromise: Promise<void> | null = null;
  private retryAt = 0;
  private lastFailure: unknown = null;

  constructor(options: KafkaRuntimeEventProducerOptions) {
    this.failureBackoffMs = normalizePositiveInteger(
      options.failureBackoffMs,
      defaultFailureBackoffMs,
      'failureBackoffMs',
    );
    this.now = options.now ?? Date.now;

    if (options.producer !== undefined) {
      this.producer = options.producer;
      return;
    }

    const brokers = normalizeBrokers(options.brokers);
    const clientId = normalizeNonBlank(options.clientId ?? defaultClientId, 'clientId');
    const kafka = new Kafka({
      brokers,
      clientId,
      connectionTimeout: normalizePositiveInteger(
        options.connectionTimeoutMs,
        1_000,
        'connectionTimeoutMs',
      ),
      logLevel: logLevel.ERROR,
      requestTimeout: normalizePositiveInteger(
        options.requestTimeoutMs,
        30_000,
        'requestTimeoutMs',
      ),
      ssl: options.ssl ?? false,
    });

    this.producer = kafka.producer({
      allowAutoTopicCreation: options.allowAutoTopicCreation ?? true,
      idempotent: true,
      maxInFlightRequests: 1,
    });
  }

  async connect(): Promise<void> {
    this.throwIfBackingOff();

    if (this.disconnectPromise !== null) {
      await this.disconnectPromise;
    }

    if (this.connected) {
      return;
    }

    if (this.connectPromise === null) {
      const pending = this.producer.connect();
      this.connectPromise = pending;

      try {
        await pending;
        this.connected = true;
        this.clearFailure();
      } catch (error) {
        this.recordFailure(error);
        throw error;
      } finally {
        if (this.connectPromise === pending) {
          this.connectPromise = null;
        }
      }

      return;
    }

    await this.connectPromise;
  }

  async disconnect(): Promise<void> {
    if (this.connectPromise !== null) {
      try {
        await this.connectPromise;
      } catch {
        this.clearFailure();
        return;
      }
    }

    if (!this.connected) {
      this.clearFailure();
      return;
    }

    if (this.disconnectPromise === null) {
      const pending = this.producer.disconnect();
      this.disconnectPromise = pending;

      try {
        await pending;
        this.connected = false;
        this.clearFailure();
      } finally {
        if (this.disconnectPromise === pending) {
          this.disconnectPromise = null;
        }
      }

      return;
    }

    await this.disconnectPromise;
  }

  async publish(message: RuntimeOutboxPublishMessage): Promise<void> {
    this.throwIfBackingOff();

    try {
      await this.connect();
      await this.producer.send(toProducerRecord(message));
      this.clearFailure();
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  private throwIfBackingOff(): void {
    if (this.lastFailure !== null && this.now() < this.retryAt) {
      throw this.lastFailure;
    }
  }

  private recordFailure(error: unknown): void {
    if (this.lastFailure === error && this.now() < this.retryAt) {
      return;
    }

    this.lastFailure = error;
    this.retryAt = this.now() + this.failureBackoffMs;
  }

  private clearFailure(): void {
    this.lastFailure = null;
    this.retryAt = 0;
  }
}

export function createKafkaRuntimeEventProducerFromEnvironment(
  environment: KafkaRuntimeEnvironment = process.env,
): KafkaRuntimeEventProducer {
  const brokers = environment.HELIX_KAFKA_BROKERS === undefined
    ? [
        `${normalizeNonBlank(
          environment.HELIX_REDPANDA_HOST ?? defaultRedpandaHost,
          'HELIX_REDPANDA_HOST',
        )}:${String(
          parseEnvironmentInteger(
            environment.HELIX_REDPANDA_KAFKA_PORT,
            defaultRedpandaPort,
            'HELIX_REDPANDA_KAFKA_PORT',
            65_535,
          ),
        )}`,
      ]
    : parseBrokerList(environment.HELIX_KAFKA_BROKERS);

  return new KafkaRuntimeEventProducer({
    allowAutoTopicCreation: parseEnvironmentBoolean(
      environment.HELIX_KAFKA_AUTO_CREATE_TOPICS,
      true,
      'HELIX_KAFKA_AUTO_CREATE_TOPICS',
    ),
    brokers,
    clientId: normalizeNonBlank(
      environment.HELIX_KAFKA_CLIENT_ID ?? defaultClientId,
      'HELIX_KAFKA_CLIENT_ID',
    ),
    connectionTimeoutMs: parseEnvironmentInteger(
      environment.HELIX_KAFKA_CONNECTION_TIMEOUT_MS,
      1_000,
      'HELIX_KAFKA_CONNECTION_TIMEOUT_MS',
    ),
    failureBackoffMs: parseEnvironmentInteger(
      environment.HELIX_KAFKA_FAILURE_BACKOFF_MS,
      defaultFailureBackoffMs,
      'HELIX_KAFKA_FAILURE_BACKOFF_MS',
    ),
    requestTimeoutMs: parseEnvironmentInteger(
      environment.HELIX_KAFKA_REQUEST_TIMEOUT_MS,
      30_000,
      'HELIX_KAFKA_REQUEST_TIMEOUT_MS',
    ),
    ssl: parseEnvironmentBoolean(environment.HELIX_KAFKA_SSL, false, 'HELIX_KAFKA_SSL'),
  });
}

export function toKafkaRuntimeEventEnvelope(
  message: RuntimeOutboxPublishMessage,
): EventEnvelope {
  return {
    id: message.event.id,
    type: message.event.eventType,
    version: message.event.eventVersion,
    occurredAt: message.event.occurredAt.toISOString(),
    orderingKey: message.event.orderingKey,
    partitionKey: message.partitionKey,
    scope: {
      tenantId: message.event.tenantId,
      projectId: message.event.projectId,
    },
    payload: message.event.payload,
  };
}

function toProducerRecord(message: RuntimeOutboxPublishMessage): ProducerRecord {
  const envelope = toKafkaRuntimeEventEnvelope(message);

  return {
    topic: normalizeNonBlank(message.topic, 'topic'),
    acks: -1,
    messages: [
      {
        key: normalizeNonBlank(message.partitionKey, 'partitionKey'),
        value: JSON.stringify(envelope),
        timestamp: String(message.event.occurredAt.getTime()),
        headers: {
          'helix-event-id': message.event.id,
          'helix-event-type': message.event.eventType,
          'helix-event-version': String(message.event.eventVersion),
          'helix-project-id': message.event.projectId,
          'helix-tenant-id': message.event.tenantId,
        },
      },
    ],
  };
}

function normalizeBrokers(brokers: readonly string[] | undefined): string[] {
  if (brokers === undefined || brokers.length === 0) {
    throw new Error('At least one Kafka broker is required.');
  }

  return brokers.map((broker, index) => normalizeNonBlank(broker, `brokers[${String(index)}]`));
}

function parseBrokerList(value: string): string[] {
  const brokers = value.split(',').map((broker) => broker.trim());
  return normalizeBrokers(brokers);
}

function normalizeNonBlank(value: string, name: string): string {
  const normalized = value.trim();

  if (normalized.length === 0) {
    throw new Error(`${name} must not be empty.`);
  }

  return normalized;
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const normalized = value ?? fallback;

  if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${String(maximum)}.`);
  }

  return normalized;
}

function parseEnvironmentInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) {
    return fallback;
  }

  const normalized = Number(value);
  return normalizePositiveInteger(normalized, fallback, name, maximum);
}

function parseEnvironmentBoolean(
  value: string | undefined,
  fallback: boolean,
  name: string,
): boolean {
  if (value === undefined) {
    return fallback;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  throw new Error(`${name} must be either "true" or "false".`);
}
