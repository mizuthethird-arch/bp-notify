import { createServer } from 'node:net';

export interface FakeSmtp {
  port: number;
  received: string[];
  close: () => Promise<void>;
}

/** Starts a local SMTP server that stores each message and refuses recipients that start with "reject@". */
export function startFakeSmtp(): Promise<FakeSmtp> {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    let body = '';
    let inData = false;
    socket.write('220 fake.test ESMTP\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (inData) {
        body += text;
        if (body.endsWith('\r\n.\r\n')) {
          inData = false;
          received.push(body);
          body = '';
          socket.write('250 Ok: queued as fake-1\r\n');
        }
        return;
      }
      const command = text.trim().toUpperCase();
      if (command.startsWith('RCPT TO:<REJECT@')) {
        socket.write('550 no such user\r\n');
      } else if (command === 'DATA') {
        inData = true;
        socket.write('354 go ahead\r\n');
      } else if (command === 'QUIT') {
        socket.end('221 Bye\r\n');
      } else {
        socket.write('250 Ok\r\n');
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ port, received, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}
