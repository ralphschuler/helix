import type { ProducerRecord, RecordMetadata } from 'kafkajs';
import { describe, expect, it } from 'vitest';

import type { RuntimeOutboxPublishMessage } from './outbox-publisher.js';
import {
  createKafkaRuntimeEventProducerFromEnvironment,
  KafkaRuntimeEventProducer,
  toKafkaRuntimeEventEnvelope,
  type KafkaProducerClient,
} from './kafka-event-producer.js';

const message: RuntimeOutboxPublishMessage = {
  topic: 'helix.runtime.events',
  partitionKey: 'project:project-1:job:job-1',
  event: {
    id: 'event-1',
    tenantId: 'tenant-1',
    projectId: 'project-1',
    eventType: 'job.completed',
    eventVersion: 2,
    orderingKey: 'project:project-1:job:job-1',
    payload: { jobId: 'job-1', result: 'ok' },
    occurredAt: new Date('2026-08-03T08:00:00.000Z'),
    recordedAt: new Date('2026-08-03T08:00:01.000Z'),
  },
};

class RecordingKafkaProducer implements KafkaProducerClient {
  connectCalls = 0;
  disconnectCalls = 0;
  sendFailure: Error | null = null;
  readonly records: ProducerRecord[] = [];

  async connect(): Promise<void> {
    this.connectCalls += 1;
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
  }

  async send(record: ProducerRecord): Promise<RecordMetadata[]> {
    this.records.push(record);

    if (this.sendFailure !== null) {
      throw this.sendFailure;
    }

    return [];
  }
}

describe('Kafka runtime event producer', () => {
  it('publishes the public event envelope with stable id, partition key, and metadata headers', async () => {
    const kafka = new RecordingKafkaProducer();
    const producer = new KafkaRuntimeEventProducer({ producer: kafka });

    await Promise.all([producer.connect(), producer.connect()]);
    await producer.publish(message);
    await producer.publish(message);
    await Promise.all([producer.disconnect(), producer.disconnect()]);

    expect(kafka.connectCalls).toBe(1);
    expect(kafka.disconnectCalls).toBe(1);
    expect(kafka.records).toHaveLength(2);
    expect(kafka.records[0]).toMatchObject({
      topic: 'helix.runtime.events',
      acks: -1,
      messages: [
        {
          key: 'project:project-1:job:job-1',
          timestamp: String(Date.parse('2026-08-03T08:00:00.000Z')),
          headers: {
            'helix-event-id': 'event-1',
            'helix-event-type': 'job.completed',
            'helix-event-version': '2',
            'helix-project-id': 'project-1',
            'helix-tenant-id': 'tenant-1',
          },
        },
      ],
    });
    expect(JSON.parse(String(kafka.records[0]?.messages[0]?.value))).toEqual({
      id: 'event-1',
      type: 'job.completed',
      version: 2,
      occurredAt: '2026-08-03T08:00:00.000Z',
      orderingKey: 'project:project-1:job:job-1',
      partitionKey: 'project:project-1:job:job-1',
      scope: { tenantId: 'tenant-1', projectId: 'project-1' },
      payload: { jobId: 'job-1', result: 'ok' },
    });
  });

  it('maps database records to the versioned public event contract', () => {
    expect(toKafkaRuntimeEventEnvelope(message)).toEqual({
      id: 'event-1',
      type: 'job.completed',
      version: 2,
      occurredAt: '2026-08-03T08:00:00.000Z',
      orderingKey: 'project:project-1:job:job-1',
      partitionKey: 'project:project-1:job:job-1',
      scope: { tenantId: 'tenant-1', projectId: 'project-1' },
      payload: { jobId: 'job-1', result: 'ok' },
    });
  });

  it('applies a circuit-breaker delay after a terminal Kafka error', async () => {
    const kafka = new RecordingKafkaProducer();
    kafka.sendFailure = new Error('redpanda offline');
    let now = 1_000;
    const producer = new KafkaRuntimeEventProducer({
      producer: kafka,
      failureBackoffMs: 5_000,
      now: () => now,
    });

    await expect(producer.publish(message)).rejects.toThrow('redpanda offline');
    await expect(producer.publish(message)).rejects.toThrow('redpanda offline');
    expect(kafka.records).toHaveLength(1);

    now += 5_000;
    kafka.sendFailure = null;
    await expect(producer.publish(message)).resolves.toBeUndefined();
    expect(kafka.records).toHaveLength(2);
  });

  it('rejects malformed production broker configuration at startup', () => {
    expect(() =>
      createKafkaRuntimeEventProducerFromEnvironment({
        HELIX_KAFKA_BROKERS: 'redpanda:9092,   ',
      }),
    ).toThrow('brokers[1] must not be empty');

    expect(() =>
      createKafkaRuntimeEventProducerFromEnvironment({
        HELIX_KAFKA_BROKERS: 'redpanda:9092',
        HELIX_KAFKA_SSL: 'yes',
      }),
    ).toThrow('HELIX_KAFKA_SSL must be either "true" or "false"');
  });
});
