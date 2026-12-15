import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024; // 32 MiB cap for hi-DPI screenshots / large DOMs

export class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('end', () => this._handleClose());
    socket.on('close', () => this._handleClose());
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._handleClose();
    });
  }

  sendText(text) {
    if (this.closed) return false;
    const payload = Buffer.from(text, 'utf8');
    return this._sendFrame(0x1, payload);
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed) return false;
    return this._sendFrame(0x9, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this._writeRawFrame(0x8, payload);
    } catch {
      // Ignore write error on closing socket
    }
    try {
      this.socket.end();
      setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 250).unref();
    } catch {
      // Ignore
    }
    this.emit('close');
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _sendFrame(opcode, payload) {
    if (this.closed) return false;
    return this._writeRawFrame(opcode, payload);
  }

  _writeRawFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      return false;
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2 && !this.closed) {
      const firstByte = this._buffer[0];
      const secondByte = this._buffer[1];
      const fin = (firstByte & 0x80) !== 0;
      const rsv = firstByte & 0x70;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'RSV bits not supported');
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Payload too large');
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this._buffer.length < totalFrameLen) {
        return;
      }

      let payload = this._buffer.subarray(offset + maskBytes, totalFrameLen);
      if (masked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this._buffer = this._buffer.subarray(totalFrameLen);

      // Control frames (0x8 close, 0x9 ping, 0xA pong) may be interleaved between fragments
      if ((opcode & 0x08) !== 0) {
        if (!fin || payloadLen > 125) {
          this.close(1002, 'Invalid control frame');
          return;
        }
        if (opcode === 0x8) {
          this.close(1000, 'Normal closure');
          return;
        }
        if (opcode === 0x9) {
          this._writeRawFrame(0xA, payload);
          this.emit('ping', payload);
          continue;
        }
        if (opcode === 0xA) {
          this.emit('pong', payload);
          continue;
        }
        this.close(1002, 'Unknown control opcode');
        return;
      }

      // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
      if (opcode === 0x0) {
        if (this._fragmentOpcode === 0) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this._fragmentBytes += payload.length;
        if (this._fragmentBytes > MAX_PAYLOAD_BYTES) {
          this.close(1009, 'Fragmented message too large');
          return;
        }
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments, this._fragmentBytes);
          const doneOpcode = this._fragmentOpcode;
          this._fragments = [];
          this._fragmentOpcode = 0;
          this._fragmentBytes = 0;
          this._deliverMessage(doneOpcode, full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this._fragmentOpcode !== 0) {
          this.close(1002, 'New data frame before continuation finished');
          return;
        }
        if (fin) {
          this._deliverMessage(opcode, payload);
        } else {
          this._fragmentOpcode = opcode;
          this._fragments = [payload];
          this._fragmentBytes = payload.length;
        }
      } else {
        this.close(1002, 'Unsupported opcode');
        return;
      }
    }
  }

  _deliverMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'));
    } else {
      this.emit('binary', payload);
    }
  }
}

export function upgradeToWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (!key || typeof key !== 'string' || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key.trim() + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.write(responseHeaders.join('\r\n'));

  const ws = new WebSocketConnection(socket);
  if (head && head.length > 0) {
    ws._onData(head);
  }
  return ws;
}
