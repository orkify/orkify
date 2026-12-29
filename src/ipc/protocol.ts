import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { IPCMessage, IPCRequest, IPCResponse } from '../types/index.js';
import { IPCMessageType } from '../constants.js';

const DELIMITER = '\n';

export function createRequest(
  type: (typeof IPCMessageType)[keyof typeof IPCMessageType],
  payload?: IPCRequest['payload']
): IPCRequest {
  return {
    type,
    id: randomUUID(),
    payload,
  };
}

export function createResponse(
  requestId: string,
  success: boolean,
  data?: unknown,
  error?: string
): IPCResponse {
  return {
    type: success ? IPCMessageType.SUCCESS : IPCMessageType.ERROR,
    id: requestId,
    success,
    data,
    error,
  };
}

export function serialize(message: IPCMessage): string {
  return JSON.stringify(message) + DELIMITER;
}

/** Longest message in either direction. Limits what a sender can make us buffer. */
export const MAX_MESSAGE_LENGTH = 10 * 1024 * 1024;
export const MESSAGE_TOO_LONG = 'IPC message is too long (limit: 10 MB)';

function isMessage(value: unknown): value is IPCMessage {
  const message = value as IPCMessage | null;
  return typeof message?.type === 'string' && typeof message.id === 'string';
}

/**
 * Returns a function that turns received chunks into messages. Lines that are not
 * a message are logged and skipped. It throws if a line is too long: the rest of
 * the stream cannot be used then, so the caller has to close the connection.
 */
export function createMessageParser(): (chunk: Buffer) => IPCMessage[] {
  const decoder = new StringDecoder('utf8');
  let incomplete = '';

  return (chunk: Buffer): IPCMessage[] => {
    const lines = decoder.write(chunk).split(DELIMITER);
    lines[0] = incomplete + lines[0];

    if (lines.some((line) => line.length >= MAX_MESSAGE_LENGTH)) {
      incomplete = '';
      throw new Error(MESSAGE_TOO_LONG);
    }
    incomplete = lines.pop() as string;

    const messages: IPCMessage[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        // Handled below. The content is not logged, it can contain secrets.
      }
      if (isMessage(message)) {
        messages.push(message);
      } else {
        console.error(`Ignored an invalid IPC message (${line.length} characters)`);
      }
    }
    return messages;
  };
}
