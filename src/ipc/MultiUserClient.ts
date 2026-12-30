import { execSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { connect } from 'node:net';
import { platform } from 'node:os';
import { z } from 'zod';
import type { IPCMessage, IPCResponse, ProcessInfo } from '../types/index.js';
import { IPCMessageType } from '../constants.js';
import { createMessageParser, createRequest, serialize } from './protocol.js';

export interface UserProcessList {
  user: string;
  processes: ProcessInfo[];
  error?: string;
}

export interface ListAllUsersResult {
  users: UserProcessList[];
  /** Informational messages (e.g., no sockets found) */
  warnings: string[];
  /** Users whose sockets couldn't be accessed (permission denied) */
  inaccessibleUsers: string[];
}

/** Time for a daemon to accept the connection and to send its complete list. */
const QUERY_TIMEOUT = 5000;

// The answer comes from a program of another user. It must have the fields that are
// shown; everything else is passed on.
const processListSchema = z.array(
  z.looseObject({
    id: z.number(),
    name: z.string(),
    execMode: z.string(),
    status: z.string(),
    pid: z.number().optional(),
    port: z.number().optional(),
    workers: z.array(
      z.looseObject({
        id: z.number(),
        pid: z.number().optional(),
        status: z.string(),
        restarts: z.number(),
        crashes: z.number(),
        uptime: z.number(),
        memory: z.number(),
        cpu: z.number(),
      })
    ),
  })
);

/**
 * Check if running with elevated privileges
 */
function isElevated(): boolean {
  if (platform() === 'win32') {
    // On Windows, check if we can access a protected location
    try {
      execSync('net session', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  // Unix: check if running as root
  return process.getuid?.() === 0;
}

/**
 * Extract username from socket path
 */
function extractUserFromSocketPath(socketPath: string): string {
  // Unix: /home/username/.orkify/orkify.sock or /Users/username/.orkify/orkify.sock
  // Also handles /root/.orkify/orkify.sock
  const match = socketPath.match(/^\/(?:home|Users|root)\/([^/]+)\/\.orkify\/orkify\.sock$/);
  if (match) {
    return match[1];
  }
  // Handle /root specifically
  if (socketPath === '/root/.orkify/orkify.sock') {
    return 'root';
  }
  // Fallback: use directory name
  const parts = socketPath.split('/');
  const orkifyIndex = parts.indexOf('.orkify');
  if (orkifyIndex > 0) {
    return parts[orkifyIndex - 1];
  }
  return 'unknown';
}

/**
 * Discover orkify sockets on Unix using lsof
 * Requires elevated privileges to see other users' sockets
 */
function discoverUnixSockets(): Array<{ user: string; socketPath: string }> {
  try {
    // lsof -U lists all Unix domain sockets
    // We filter for orkify.sock
    const output = execSync('lsof -U 2>/dev/null', {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const sockets: Array<{ user: string; socketPath: string }> = [];
    const seen = new Set<string>();

    for (const line of output.split('\n')) {
      // Look for lines containing orkify.sock
      if (line.includes('orkify.sock')) {
        // lsof output format varies, but socket path is typically at the end
        const match = line.match(/(\/\S+orkify\.sock)/);
        if (match && !seen.has(match[1])) {
          seen.add(match[1]);
          sockets.push({
            user: extractUserFromSocketPath(match[1]),
            socketPath: match[1],
          });
        }
      }
    }

    return sockets;
  } catch {
    return [];
  }
}

/**
 * Discover orkify named pipes on Windows
 */
function discoverWindowsPipes(): Array<{ user: string; socketPath: string }> {
  try {
    // Named pipes are enumerable in \\.\pipe\
    const pipes = readdirSync('\\\\.\\pipe');
    return pipes
      .filter((name) => name.startsWith('orkify-'))
      .map((name) => ({
        user: name.replace('orkify-', ''),
        socketPath: `\\\\.\\pipe\\${name}`,
      }));
  } catch {
    return [];
  }
}

/**
 * Connect to a socket and get the process list
 */
async function getProcessListFromSocket(
  socketPath: string
): Promise<{ error: string } | { processes: ProcessInfo[] }> {
  return new Promise((resolve) => {
    const finish = (result: { error: string } | { processes: ProcessInfo[] }) => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    const timeout = setTimeout(
      () => finish({ error: `No answer within ${QUERY_TIMEOUT / 1000} seconds` }),
      QUERY_TIMEOUT
    );

    const socket = connect(socketPath);
    const messageParser = createMessageParser();

    socket.on('connect', () => {
      socket.write(serialize(createRequest(IPCMessageType.LIST)));
    });

    socket.on('data', (chunk) => {
      let messages: IPCMessage[];
      try {
        messages = messageParser(chunk);
      } catch (err) {
        finish({ error: (err as Error).message });
        return;
      }
      if (messages.length > 0) finish(readProcessList(messages[0] as IPCResponse));
    });

    socket.on('close', () => finish({ error: 'Connection closed without an answer' }));

    socket.on('error', (err) => {
      const errorCode = (err as NodeJS.ErrnoException).code;
      if (errorCode === 'EACCES' || errorCode === 'EPERM') {
        finish({ error: 'Permission denied' });
      } else if (errorCode === 'ECONNREFUSED') {
        finish({ error: 'Daemon not running' });
      } else if (errorCode === 'ENOENT') {
        finish({ error: 'Socket not found' });
      } else {
        finish({ error: err.message });
      }
    });
  });
}

function readProcessList(response: IPCResponse): { error: string } | { processes: ProcessInfo[] } {
  if (!response.success) {
    const { error } = response;
    return { error: typeof error === 'string' && error ? error : 'Unknown error' };
  }
  if (!processListSchema.safeParse(response.data).success) {
    return { error: 'The answer is not a list of processes' };
  }
  return { processes: response.data as ProcessInfo[] };
}

/**
 * List processes from all users on the system
 * On Unix, requires elevated privileges (sudo) to see other users' processes
 */
export async function listAllUsers(): Promise<ListAllUsersResult> {
  const os = platform();
  const users: UserProcessList[] = [];
  const warnings: string[] = [];
  const inaccessibleUsers: string[] = [];

  // Check elevation on Unix
  if (os !== 'win32' && !isElevated()) {
    return {
      users: [],
      warnings: [],
      inaccessibleUsers: [],
    };
  }

  // Discover sockets
  const sockets = os === 'win32' ? discoverWindowsPipes() : discoverUnixSockets();

  if (sockets.length === 0) {
    warnings.push('No orkify processes found on this system');
    return { users, warnings, inaccessibleUsers };
  }

  // All at the same time, so that nobody can make the others wait
  const results = await Promise.all(
    sockets.map(async ({ user, socketPath }) => {
      return { user, result: await getProcessListFromSocket(socketPath) };
    })
  );
  for (const { user, result } of results) {
    if ('error' in result) {
      if (result.error === 'Permission denied') {
        inaccessibleUsers.push(user);
      } else if (result.error !== 'Socket not found' && result.error !== 'Daemon not running') {
        warnings.push(`Cannot access ${user}'s processes: ${result.error}`);
      }
      // Skip users with no running daemon (not an error)
    } else {
      users.push({
        user,
        processes: result.processes,
      });
    }
  }

  if (users.length === 0 && warnings.length === 0 && inaccessibleUsers.length === 0) {
    warnings.push('No orkify daemons running on this system');
  }

  return { users, warnings, inaccessibleUsers };
}

/**
 * Check if the current user has elevated privileges
 */
export { isElevated };
