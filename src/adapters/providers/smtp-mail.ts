import { randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import type { MailMessage, MailSender, MailSendResult } from '../../ports/mail.js';

export interface SmtpMailConfig {
  host: string;
  port: number;
  from: string;
}

function readReply(socket: Socket): Promise<{ code: number; text: string }> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter((l) => l.length > 0);
      const last = lines.at(-1);
      if (last && /^\d{3} /.test(last)) {
        cleanup();
        resolve({ code: Number(last.slice(0, 3)), text: last });
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

async function sendCommand(socket: Socket, command: string, expectedCode: number): Promise<string> {
  socket.write(`${command}\r\n`);
  const reply = await readReply(socket);
  if (reply.code !== expectedCode) {
    const cmdName = String(command.split(' ')[0]).toLowerCase();
    throw new Error(`smtp_${cmdName}_${String(reply.code)}`);
  }
  return reply.text;
}

function sanitizeAddress(address: string): string {
  return address.replace(/[\r\n<>]/g, '').trim();
}

function dotStuff(body: string): string {
  return body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

/** Creates an SMTP mail sender targeting Mailpit in mock mode or an SMTP relay in real mode. */
export function createSmtpMailSender(config: SmtpMailConfig): MailSender {
  return {
    async send(message: MailMessage): Promise<MailSendResult> {
      const socket = createConnection({ host: config.host, port: config.port });
      try {
        const greeting = await readReply(socket);
        if (greeting.code !== 220) {
          throw new Error(`smtp_greeting_${String(greeting.code)}`);
        }
        await sendCommand(socket, 'EHLO bp-notify', 250);
        await sendCommand(socket, `MAIL FROM:<${sanitizeAddress(config.from)}>`, 250);
        await sendCommand(socket, `RCPT TO:<${sanitizeAddress(message.to)}>`, 250);
        await sendCommand(socket, 'DATA', 354);

        const boundary = `bp-${randomBytes(16).toString('hex')}`;
        const raw = [
          `From: ${sanitizeAddress(config.from)}`,
          `To: ${sanitizeAddress(message.to)}`,
          `Subject: ${message.subject.replace(/[\r\n]+/g, ' ')}`,
          'MIME-Version: 1.0',
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          message.text,
          `--${boundary}`,
          'Content-Type: text/html; charset=utf-8',
          '',
          message.html,
          `--${boundary}--`,
        ].join('\r\n');

        const dataReply = await sendCommand(socket, `${dotStuff(raw)}\r\n.`, 250);
        socket.write('QUIT\r\n');
        const idMatch = dataReply.match(/queued as (\S+)/i);
        return { providerId: idMatch?.[1] ?? dataReply };
      } finally {
        socket.destroy();
      }
    },
  };
}
