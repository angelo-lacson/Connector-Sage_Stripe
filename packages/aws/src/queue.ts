/**
 * SQS publisher — the ingress Lambda's only outbound dependency.
 *
 * Mirrors `queue_client.py` from the reference project: construct once, one
 * `enqueue` method, and a missing queue URL is a startup error rather than a
 * runtime surprise on the first webhook.
 */

import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

import { ConfigError } from './config.js';

export interface QueuePublisherOptions {
  readonly queueUrl?: string | undefined;
  readonly client?: Pick<SQSClient, 'send'>;
}

export class QueuePublisher {
  private readonly queueUrl: string;
  private readonly client: Pick<SQSClient, 'send'>;

  constructor(opts: QueuePublisherOptions = {}) {
    const url = opts.queueUrl ?? process.env['SQS_QUEUE_URL'];
    if (url === undefined || url === '') {
      throw new ConfigError('SQS_QUEUE_URL is not configured');
    }
    this.queueUrl = url;
    this.client = opts.client ?? new SQSClient({});
  }

  /** Returns SQS's message id, which we log so a message can be traced. */
  async enqueue(message: unknown): Promise<string> {
    const result = await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
      }),
    );
    if (result.MessageId === undefined) {
      throw new Error('SQS did not return a MessageId');
    }
    return result.MessageId;
  }
}
